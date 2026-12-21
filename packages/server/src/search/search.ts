/**
 * `pier search`: the messages and the Docs an actor can see that contain every
 * word of a query, the best match first (docs/DESIGN.md §8, item 13). A Doc
 * matches by its title and the body of its latest version only, and comes with
 * up to 3 matching lines, each cut to 200 characters.
 *
 * `GET /api/search?q=&in=&folder=&limit=&sort=` and `pier search <words...>
 * [--in <target>] [--folder <folder>] [--limit n] [--sort newest]` search
 * messages (those in Doc and Task conversations included) and Docs. With `in` a
 * conversation, only Docs of that conversation and Docs whose Home is there are
 * searched. With `folder`, only Docs in that folder or under it (DESIGN §4.3
 * item 4) and messages in their own conversations; with both, what both allow.
 * 20 of each by default and at most 100. Visibility follows the rule for
 * reading messages. Searching is not reading: it moves no read cursor and does
 * not count as "seen" for the Freshness Gate.
 *
 * The query is split on whitespace and each word is matched with `ILIKE` as a
 * substring, case-insensitively (`%`, `_` and `\` literal); every word must
 * occur. That finds Chinese text, which PostgreSQL's full-text search does not
 * cut into words, so nothing here may assume word segmentation; the cost is an
 * index, and at a single owner's scale a scan is fine. When the query contains
 * a pure-Han word of 4 or more characters (`/^[\p{Script=Han}]{4,}$/u`) and that
 * exact pass finds fewer than 3 results in total (`results.length + docs.length
 * < 3`), a second pass falls back to sliding 2-grams for each such Han word (up
 * to 12 distinct 2-grams, keeping the first and last): a text matches the word
 * when both end 2-grams and at least half of its 2-grams occur, or when at
 * least three quarters occur, and BM25 scores both the full word and its
 * 2-grams, keeping intact full-word matches ahead of fallback matches (T-1256).
 * There is no index and nothing is stored for searching: no column, no word
 * list, no backfill.
 *
 * The best match is ranked (T-247) by BM25 over the same substrings: a word's
 * term frequency is the times it occurs, case-insensitively, and its document
 * frequency, the count of texts and their average length are taken over what
 * the actor can see within `in` and `folder`, so nothing hidden sways the order.
 * k1 = 1.2 and b = 0.5. A Doc's text is its title and its latest version, a word
 * in the title counting twice. A score is put into hundredths of the most the
 * query can score (`(k1 + 1) × Σ idf`); within one hundredth the newer message
 * (the later changed Doc) comes first, then the higher id or number.
 * `sort=newest` keeps the plain order: messages newest first, Docs highest
 * number first.
 */

import { and, desc, eq, inArray, or, sql, type SQL } from "drizzle-orm";

import type { SearchQuery } from "@pier/shared/core";
import { MAX_SEARCH_DOC_LINES, MAX_SEARCH_LINE_LENGTH, type ConversationDto, type SearchDocResult, type SearchResponse } from "@pier/shared/protocol";

import type { Actor } from "../auth/tokens.ts";
import { findConversation, isRootOfConversation, parseTarget, root, targetFor, visibleTo } from "../conversations/access.ts";
import type { DbPool } from "../db/client.ts";
import { conversations, docs, docVersions, messages } from "../db/schema.ts";
import { findDocs, inFolder } from "../docs/docView.ts";
import { ConversationNotFoundError } from "../errors.ts";
import { messageForReader, selectMessages } from "../messages/queries.ts";

/** `word` as an `ILIKE` pattern that matches it anywhere, its `%`, `_` and `\` taken literally. */
const containing = (word: string): string => `%${word.replace(/[\\%_]/g, (special) => `\\${special}`)}%`;

/**
 * BM25's saturation of repeated words, and its weight of length. `B` is lower than the usual 0.75: messages
 * run from a few words to pages, and at 0.75 a one-line "deployed" outranks the page that explains the deploy.
 */
const K1 = 1.2;
const B = 0.5;
/** A word in a Doc's title counts as this many in its text. */
const TITLE_WEIGHT = 2;

/** The words to match and score by: each once, whatever its case, as `ILIKE` finds them alike. */
const distinct = (words: readonly string[]): string[] => [...new Map(words.map((word) => [word.toLowerCase(), word])).values()];

const PURE_HAN_LONG_WORD = /^[\p{Script=Han}]{4,}$/u;
const MAX_HAN_BIGRAMS = 12;
const FALLBACK_MIN_EXACT_RESULTS = 3;

/** Sliding 2-gram fallback for a pure-Han query word of 4 or more characters (T-1256). */
export interface HanWordFallback {
  readonly word: string;
  readonly first: string;
  readonly last: string;
  readonly bigrams: readonly string[];
  readonly minWithEnds: number;
  readonly minOverall: number;
}

/** Splits a `>= 4`-character pure-Han word into up to `MAX_HAN_BIGRAMS` distinct sliding 2-grams (keeping both ends). */
export function expandHanWord(word: string): HanWordFallback | undefined {
  if (!PURE_HAN_LONG_WORD.test(word)) return undefined;
  const chars = [...word];
  const sliding: string[] = [];
  for (let i = 0; i < chars.length - 1; i += 1) {
    sliding.push(`${chars[i]}${chars[i + 1]}`);
  }
  const first = `${chars[0]}${chars[1]}`;
  const last = `${chars[chars.length - 2]}${chars[chars.length - 1]}`;
  const unique = [...new Set(sliding)];
  if (unique.length < 2) return undefined;
  let bigrams: readonly string[] = unique;
  if (unique.length > MAX_HAN_BIGRAMS) {
    const sampled = new Set<string>([first, last]);
    for (let i = 1; sampled.size < MAX_HAN_BIGRAMS && i < unique.length; i += 1) {
      const candidate = unique[Math.round((i * (unique.length - 1)) / (MAX_HAN_BIGRAMS - 1))];
      if (candidate !== undefined) sampled.add(candidate);
    }
    for (const bigram of unique) {
      if (sampled.size >= MAX_HAN_BIGRAMS) break;
      sampled.add(bigram);
    }
    bigrams = [...sampled];
  }
  return {
    word,
    first,
    last,
    bigrams,
    minWithEnds: Math.max(2, Math.ceil(bigrams.length * 0.5)),
    minOverall: Math.max(2, Math.ceil(bigrams.length * 0.75)),
  };
}

/** One pass of `search`: the distinct substrings scored by BM25, how they filter a text, and any intact-word priority tier. */
interface SearchPlan {
  readonly terms: readonly string[];
  readonly exact: boolean;
  readonly matches: (holdsTerm: (term: string) => SQL) => SQL;
  readonly exactTier?: (holdsTerm: (term: string) => SQL) => SQL;
}

function exactSearchPlan(words: readonly string[]): SearchPlan {
  const terms = distinct(words);
  return {
    terms,
    exact: true,
    matches: (holdsTerm) => sql.join(terms.map((term) => holdsTerm(term)), sql` AND `),
  };
}

function fallbackSearchPlan(words: readonly string[]): SearchPlan | undefined {
  const uniqueWords = distinct(words);
  const entries = uniqueWords.map((word) => ({ word, fallback: expandHanWord(word) }));
  const expanded = entries.flatMap((entry) => (entry.fallback === undefined ? [] : [entry.fallback]));
  if (expanded.length === 0) return undefined;
  const terms = distinct([...uniqueWords, ...expanded.flatMap((entry) => entry.bigrams)]);
  return {
    terms,
    exact: false,
    matches: (holdsTerm) =>
      sql.join(
        entries.map(({ word, fallback }) => {
          if (fallback === undefined) return holdsTerm(word);
          const hitCount = sql`(${sql.join(
            fallback.bigrams.map((bigram) => sql`(${holdsTerm(bigram)})::int`),
            sql` + `,
          )})`;
          return sql`(${holdsTerm(fallback.word)} OR (${holdsTerm(fallback.first)} AND ${holdsTerm(fallback.last)} AND ${hitCount} >= ${fallback.minWithEnds}) OR ${hitCount} >= ${fallback.minOverall})`;
        }),
        sql` AND `,
      ),
    exactTier: (holdsTerm) =>
      sql`(${sql.join(
        expanded.map((entry) => sql`(${holdsTerm(entry.word)})::int`),
        sql` + `,
      )})`,
  };
}

function mergeRanked<Item>(
  exact: readonly Item[],
  exactTruncated: boolean,
  fallback: readonly Item[],
  fallbackTruncated: boolean,
  limit: number,
  keyOf: (item: Item) => string,
): { readonly items: Item[]; readonly truncated: boolean } {
  const seen = new Set(exact.map(keyOf));
  const combined = [...exact, ...fallback.filter((item) => !seen.has(keyOf(item)))];
  return {
    items: combined.slice(0, limit),
    truncated: exactTruncated || fallbackTruncated || combined.length > limit,
  };
}

/** How many times `word` occurs in `lowered`, a text already in lower case, as `ILIKE` would find it. */
const occurrences = (lowered: SQL, word: string): SQL =>
  sql`((length(${lowered}) - length(replace(${lowered}, lower(${word}::text), ''))) / length(lower(${word}::text))::float8)`;

/** The column of `"weights"` that holds the `index`th word's idf. */
const idf = (index: number): SQL => sql.raw(`"weights"."idf_${index}"`);

/** The name of the column of `scope` that says whether a text holds the `index`th word. */
const holds = (index: number): SQL => sql.raw(`"holds_${index}"`);

/**
 * The keys of the texts in `scope` that hold every word, the best first, at most `limit`.
 *
 * `scope` selects every text the search looks at, each once, with columns `key`, `length`, `newer` (the later
 * comes first among equals) and `holds_<i>` for each word; it is read once, for what BM25 needs to know of all
 * of them (how many, how long on average, how many hold each word) and for the ones that hold every word.
 * `join` adds what a text needs to be scored; `lowered` puts those parts in lower case once, as columns of
 * `"lowered"`, and `tf(word)` counts a word in them.
 *
 * A score is put into hundredths of `(K1 + 1) × Σ idf`, which no text reaches, so that texts that score alike
 * by that measure are told apart by `newer`, then by `key`.
 */
async function rank(
  db: DbPool,
  plan: SearchPlan,
  scope: SQL,
  join: SQL,
  lowered: SQL,
  tf: (word: string) => SQL,
  limit: number,
): Promise<string[]> {
  const words = plan.terms;
  const indexByTerm = new Map(words.map((word, index) => [word.toLowerCase(), index]));
  const holdsTerm = (term: string): SQL => {
    const index = indexByTerm.get(term.toLowerCase());
    if (index === undefined) throw new Error(`Missing search term in scope: ${term}`);
    return sql`"scope".${holds(index)}`;
  };
  const terms = words.map((_, index) => {
    const frequency = sql.raw(`"frequencies"."tf_${index}"`);
    return sql`${idf(index)} * ${frequency} * ${K1 + 1}::float8 / (${frequency} + ${K1}::float8 * (${1 - B}::float8 + ${B}::float8 * "scope"."length" / "weights"."average_length"))`;
  });
  const tierOrder = plan.exactTier === undefined ? sql`` : sql`${plan.exactTier(holdsTerm)} DESC, `;
  const result = (await db.execute(sql`
    WITH "scope" AS MATERIALIZED (${scope}),
    "corpus" AS (
      SELECT count(*)::float8 AS "count", greatest(coalesce(avg("scope"."length"), 0), 1)::float8 AS "average_length",
        ${sql.join(words.map((_, index) => sql`count(*) FILTER (WHERE "scope".${holds(index)})::float8 AS ${sql.raw(`"holding_${index}"`)}`), sql`, `)}
      FROM "scope"
    ),
    "weights" AS (
      SELECT "average_length", ${sql.join(
        words.map((_, index) => sql`ln(1 + ("count" - ${sql.raw(`"holding_${index}"`)} + 0.5) / (${sql.raw(`"holding_${index}"`)} + 0.5)) AS ${sql.raw(`"idf_${index}"`)}`),
        sql`, `,
      )}
      FROM "corpus"
    )
    SELECT "scope"."key" FROM "scope" ${join} CROSS JOIN "weights"
    CROSS JOIN LATERAL (
      SELECT ${sql.join(words.map((word, index) => sql`${tf(word)} AS ${sql.raw(`"tf_${index}"`)}`), sql`, `)}
      FROM (SELECT ${lowered}) AS "lowered"
    ) AS "frequencies"
    WHERE ${plan.matches(holdsTerm)}
    ORDER BY ${tierOrder}floor(100 * (${sql.join(terms, sql` + `)}) / (${K1 + 1}::float8 * (${sql.join(words.map((_, index) => idf(index)), sql` + `)}))) DESC,
      "scope"."newer" DESC, "scope"."key" DESC
    LIMIT ${limit}`)) as { readonly rows: readonly { readonly key: string }[] };
  return result.rows.map((row) => row.key);
}

/** `rows` in the order of `keys`. */
const inOrder = <Row>(keys: readonly string[], rows: readonly Row[], keyOf: (row: Row) => string): Row[] => {
  const byKey = new Map(rows.map((row) => [keyOf(row), row]));
  return keys.flatMap((key) => {
    const row = byKey.get(key);
    return row === undefined ? [] : [row];
  });
};

export async function search(db: DbPool, actor: Actor, query: SearchQuery): Promise<SearchResponse> {
  let within: SQL | undefined;
  let docsWithin: SQL | undefined;
  if (query.in !== undefined) {
    const conversation = await findConversation(db, actor.id, parseTarget(query.in));
    if (conversation === undefined) throw new ConversationNotFoundError(query.in);
    within = eq(messages.conversationId, conversation.id);
    // In a Doc's conversation, that Doc; in a Home, the Docs kept there.
    docsWithin = or(eq(conversations.id, conversation.id), eq(conversations.parentConversationId, conversation.id));
  }
  if (query.folder !== undefined && query.folder !== null) {
    // The Docs in the folder, and what was said in their conversations. A folder that holds no Doc the actor
    // sees finds nothing, as a folder that holds none at all does.
    const folder = inFolder(query.folder);
    within = and(within, inArray(messages.conversationId, db.select({ id: docs.conversationId }).from(docs).where(folder)));
    docsWithin = and(docsWithin, folder);
  }
  const words = query.q.split(/\s+/).filter((word) => word !== "");
  const byRelevance = query.sort === "relevance";
  const exact = exactSearchPlan(words);
  const [found, foundDocs] = await Promise.all([
    findMessages(db, actor, exact, within, query.limit, byRelevance),
    searchDocs(db, actor, exact, docsWithin, query.limit, byRelevance),
  ]);
  const fallback = fallbackSearchPlan(words);
  if (fallback === undefined || found.results.length + foundDocs.docs.length >= FALLBACK_MIN_EXACT_RESULTS) {
    return { ...found, ...foundDocs };
  }
  const [fallbackMessages, fallbackDocs] = await Promise.all([
    findMessages(db, actor, fallback, within, query.limit, byRelevance),
    searchDocs(db, actor, fallback, docsWithin, query.limit, byRelevance),
  ]);
  if (!byRelevance) {
    return { ...fallbackMessages, ...fallbackDocs };
  }
  const mergedMessages = mergeRanked(
    found.results,
    found.truncated,
    fallbackMessages.results,
    fallbackMessages.truncated,
    query.limit,
    (item) => item.message.id,
  );
  const mergedDocs = mergeRanked(
    foundDocs.docs,
    foundDocs.docs_truncated,
    fallbackDocs.docs,
    fallbackDocs.docs_truncated,
    query.limit,
    (item) => item.doc.id,
  );
  return {
    results: mergedMessages.items,
    truncated: mergedMessages.truncated,
    docs: mergedDocs.items,
    docs_truncated: mergedDocs.truncated,
  };
}

/** The columns `holds_<i>` of a `scope` for `rank`: whether `matches(word)` for each word. */
const holdsColumns = (words: readonly string[], matches: (word: string) => SQL) =>
  Object.fromEntries(words.map((word, index) => [`holds_${index}`, sql<boolean>`${matches(word)}`.as(`holds_${index}`)]));

/** The ids of the messages within `where` that match `plan`, the best first. */
function rankMessages(db: DbPool, plan: SearchPlan, where: SQL | undefined, limit: number): Promise<string[]> {
  const scope = db
    .select({
      key: sql<string>`${messages.id}`.as("key"),
      length: sql<number>`length(${messages.content})`.as("length"),
      newer: sql<Date>`${messages.createdAt}`.as("newer"),
      ...holdsColumns(plan.terms, (word) => sql`${messages.content} ILIKE ${containing(word)}`),
    })
    .from(messages)
    .innerJoin(conversations, eq(conversations.id, messages.conversationId))
    .innerJoin(root, isRootOfConversation)
    .where(where);
  return rank(
    db,
    plan,
    sql`${scope}`,
    sql`JOIN ${messages} ON ${messages.id} = "scope"."key"`,
    sql`lower(${messages.content}) AS "text"`,
    (word) => occurrences(sql`"lowered"."text"`, word),
    limit,
  );
}

/** The conversations with these ids as `ConversationDto`s, by id, addressed as `actorId` would; whoever calls checks they may see them. */
export async function conversationsById(db: DbPool, actorId: string, ids: readonly string[]): Promise<Map<string, ConversationDto>> {
  if (ids.length === 0) return new Map();
  const rows = await db
    .select({
      id: conversations.id,
      kind: conversations.kind,
      name: conversations.name,
      target: targetFor(actorId),
      archivedAt: conversations.archivedAt,
      rootArchivedAt: root.archivedAt,
    })
    .from(conversations)
    .innerJoin(root, isRootOfConversation)
    .where(inArray(conversations.id, [...ids]));
  return new Map(
    rows.map(({ archivedAt, rootArchivedAt, ...conversation }) => {
      const effectiveArchivedAt = conversation.kind === "thread" ? (archivedAt ?? rootArchivedAt) : archivedAt;
      return [
        conversation.id,
        { ...conversation, ...(effectiveArchivedAt === null ? {} : { archived_at: effectiveArchivedAt.toISOString() }) },
      ] as const;
    }),
  );
}

async function findMessages(db: DbPool, actor: Actor, plan: SearchPlan, within: SQL | undefined, limit: number, byRelevance: boolean) {
  const scope = and(visibleTo(actor.id), within);
  // One more than asked for says whether there are more.
  let rows;
  if (byRelevance) {
    const keys = await rankMessages(db, plan, scope, limit + 1);
    rows = keys.length === 0 ? [] : inOrder(keys, await selectMessages(db).where(inArray(messages.id, keys)), (row) => row.id);
  } else {
    const matchesContent = plan.exact
      ? and(...plan.terms.map((word) => sql`${messages.content} ILIKE ${containing(word)}`))
      : plan.matches((term) => sql`${messages.content} ILIKE ${containing(term)}`);
    rows = await selectMessages(db)
      .innerJoin(conversations, eq(conversations.id, messages.conversationId))
      .innerJoin(root, isRootOfConversation)
      .where(and(scope, matchesContent))
      .orderBy(desc(messages.createdAt), desc(messages.convSeq))
      .limit(limit + 1);
  }

  const page = rows.slice(0, limit);
  const found = await conversationsById(db, actor.id, [...new Set(page.map((row) => row.conversationId))]);
  return {
    results: page.flatMap((row) => {
      const conversation = found.get(row.conversationId);
      return conversation === undefined ? [] : [{ conversation, message: messageForReader(row, actor) }];
    }),
    truncated: rows.length > limit,
  };
}

/** True when the latest version of the Doc in scope as `docs` matches `pattern`. */
const latestText = (pattern: string): SQL => sql`EXISTS (SELECT 1 FROM ${docVersions}
  WHERE ${docVersions.docId} = ${docs.id} AND ${docVersions.version} = ${docs.currentVersion} AND ${docVersions.content} ILIKE ${pattern})`;

/** The ids of the Docs within `where` that match `plan` in their title or latest text, the best first; a word in the title counts `TITLE_WEIGHT` times. */
function rankDocs(db: DbPool, actor: Actor, plan: SearchPlan, where: SQL | undefined, limit: number): Promise<string[]> {
  const latest = and(eq(docVersions.docId, docs.id), eq(docVersions.version, docs.currentVersion));
  const scope = db
    .select({
      key: sql<string>`${docs.id}`.as("key"),
      length: sql<number>`length(${docs.title}) + length(${docVersions.content})`.as("length"),
      newer: sql<Date>`${docs.updatedAt}`.as("newer"),
      // Either place counts once: a Doc with a word in its title and its text is one Doc that holds it.
      ...holdsColumns(plan.terms, (word) => sql`(${docs.title} ILIKE ${containing(word)} OR ${docVersions.content} ILIKE ${containing(word)})`),
    })
    .from(docs)
    .innerJoin(docVersions, latest)
    .innerJoin(conversations, eq(conversations.id, docs.conversationId))
    .innerJoin(root, isRootOfConversation)
    .where(and(where, visibleTo(actor.id)));
  return rank(
    db,
    plan,
    sql`${scope}`,
    sql`JOIN ${docs} ON ${docs.id} = "scope"."key" JOIN ${docVersions} ON ${latest}`,
    sql`lower(${docs.title}) AS "title", lower(${docVersions.content}) AS "text"`,
    (word) => sql`(${TITLE_WEIGHT}::float8 * ${occurrences(sql`"lowered"."title"`, word)} + ${occurrences(sql`"lowered"."text"`, word)})`,
    limit,
  );
}

async function searchDocs(db: DbPool, actor: Actor, plan: SearchPlan, within: SQL | undefined, limit: number, byRelevance: boolean) {
  let matched;
  if (byRelevance) {
    const keys = await rankDocs(db, actor, plan, within, limit + 1);
    matched = keys.length === 0 ? [] : inOrder(keys, await findDocs(db, actor.id, inArray(docs.id, keys), keys.length), (doc) => doc.id);
  } else {
    const matchesDoc = plan.exact
      ? and(...plan.terms.map((word) => sql`(${docs.title} ILIKE ${containing(word)} OR ${latestText(containing(word))})`))
      : sql`EXISTS (SELECT 1 FROM ${docVersions}
          WHERE ${docVersions.docId} = ${docs.id} AND ${docVersions.version} = ${docs.currentVersion}
          AND ${plan.matches((term) => sql`(${docs.title} ILIKE ${containing(term)} OR ${docVersions.content} ILIKE ${containing(term)})`)})`;
    matched = await findDocs(db, actor.id, and(within, matchesDoc), limit + 1);
  }
  const page = matched.slice(0, limit);
  const texts =
    page.length === 0
      ? []
      : await db
          .select({ docId: docVersions.docId, content: docVersions.content })
          .from(docVersions)
          // The versions that matched: a Doc changed meanwhile still shows the text its version number names.
          .where(or(...page.map((doc) => and(eq(docVersions.docId, doc.id), eq(docVersions.version, doc.version)))));
  const textOf = new Map(texts.map((text) => [text.docId, text.content]));
  const lowered = plan.terms.map((word) => word.toLowerCase());
  const docResults: SearchDocResult[] = page.map((doc) => ({
    doc,
    lines: (textOf.get(doc.id) ?? "")
      .split("\n")
      .filter((line) => lowered.some((word) => line.toLowerCase().includes(word)))
      .slice(0, MAX_SEARCH_DOC_LINES)
      .map((line) => (line.length > MAX_SEARCH_LINE_LENGTH ? `${line.slice(0, MAX_SEARCH_LINE_LENGTH)}…` : line)),
  }));
  return { docs: docResults, docs_truncated: matched.length > limit };
}
