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
 * The query is split on whitespace and each word is matched as a substring,
 * case-insensitively (`%`, `_` and `\` literal); every word must occur. That
 * finds Chinese text, which PostgreSQL's full-text search does not cut into
 * words, so nothing here may assume word segmentation; the cost is an index:
 * every search reads every text the actor can see. So each text is put in lower
 * case once, not once for each word as `ILIKE` would, and by `pg_c_utf8`, whose
 * rules are Unicode's and cost a fraction of the database locale's (T-1718).
 * What keeps a search from holding up other requests is in `searchTurn.ts`.
 *
 * When the query contains a pure-Han word of 4 or more characters
 * (`/^[\p{Script=Han}]{4,}$/u`) and that exact pass finds fewer than 3 results in
 * total (`results.length + docs.length < 3`), a second pass falls back to sliding
 * 2-grams for each such Han word (up to 12 distinct 2-grams, keeping the first and
 * last): a text matches the word when both end 2-grams and at least half of its
 * 2-grams occur, or when at least three quarters occur, and BM25 scores both the
 * full word and its 2-grams, keeping intact full-word matches ahead of fallback
 * matches (T-1256).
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

/** `text` in lower case, by Unicode's rules whatever the database's locale. */
const lowerCase = (text: SQL): SQL => sql`lower(${text} COLLATE "pg_c_utf8")`;

/** True when `lowered`, a text already in lower case, holds `word` anywhere, its `%`, `_` and `\` taken literally. */
const contains = (lowered: SQL, word: string): SQL =>
  sql`${lowered} LIKE ${lowerCase(sql`${`%${word.replace(/[\\%_]/g, (special) => `\\${special}`)}%`}::text`)}`;

/**
 * Something to join that puts these texts of a row in lower case once, as columns of `"searched"`. `OFFSET 0` keeps
 * the planner from copying the expressions to wherever a column is used, which would lower a text once for each word.
 */
const searched = (columns: SQL): SQL => sql`LATERAL (SELECT ${columns} OFFSET 0) AS "searched"`;
const searchedTitle = sql.raw(`"searched"."title"`);
const searchedText = sql.raw(`"searched"."text"`);
const searchedMessage = searched(sql`${lowerCase(sql`${messages.content}`)} AS "text"`);
const searchedDoc = searched(sql`${lowerCase(sql`${docs.title}`)} AS "title", ${lowerCase(sql`${docVersions.content}`)} AS "text"`);
/** True when the Doc in `searchedDoc` holds `word`. Either place counts once: a word in its title and its text is one Doc that holds it. */
const docContains = (word: string): SQL => sql`(${contains(searchedTitle, word)} OR ${contains(searchedText, word)})`;

/**
 * BM25's saturation of repeated words, and its weight of length. `B` is lower than the usual 0.75: messages
 * run from a few words to pages, and at 0.75 a one-line "deployed" outranks the page that explains the deploy.
 */
const K1 = 1.2;
const B = 0.5;
/** A word in a Doc's title counts as this many in its text. */
const TITLE_WEIGHT = 2;

/** The words to match and score by: each once, whatever its case, as a search finds them alike. */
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
  readonly matches: (holdsTerm: (term: string) => SQL) => SQL;
  readonly exactTier?: (holdsTerm: (term: string) => SQL) => SQL;
}

function exactSearchPlan(words: readonly string[]): SearchPlan {
  const terms = distinct(words);
  return {
    terms,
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

/** How many times `word` occurs in `lowered`, a text already in lower case: counted in bytes, which Postgres knows without reading the text. */
const occurrences = (lowered: SQL, word: string): SQL => {
  const loweredWord = lowerCase(sql`${word}::text`);
  return sql`((octet_length(${lowered}) - octet_length(replace(${lowered}, ${loweredWord}, ''))) / octet_length(${loweredWord})::float8)`;
};

/** The column of `"weights"` that holds the `index`th word's idf. */
const idf = (index: number): SQL => sql.raw(`"weights"."idf_${index}"`);

/** The columns of a text that say whether it holds the `index`th word, and how often. */
const holds = (index: number): SQL => sql.raw(`"holds_${index}"`);
const frequency = (index: number): SQL => sql.raw(`"tf_${index}"`);

/**
 * The keys of the `texts` that match `plan`, the best first, at most `limit`.
 *
 * `texts` selects every text the search looks at, each once, with columns `key`, `length`, `newer` (the later comes
 * first among equals), `holds_<i>` for each word, and whatever `tf(word)` counts a word in, as columns of `"texts"`.
 * It is read once: for what BM25 needs to know of all of them (how many, how long on average, how many hold each
 * word), and to count the words in those that match, while each is at hand in lower case.
 *
 * A score is put into hundredths of `(K1 + 1) × Σ idf`, which no text reaches, so that texts that score alike
 * by that measure are told apart by `newer`, then by `key`.
 */
async function rank(db: DbPool, plan: SearchPlan, texts: SQL, tf: (word: string) => SQL, limit: number): Promise<string[]> {
  const words = plan.terms;
  const indexByTerm = new Map(words.map((word, index) => [word.toLowerCase(), index]));
  const holdsTerm = (term: string): SQL => {
    const index = indexByTerm.get(term.toLowerCase());
    if (index === undefined) throw new Error(`Missing search term in scope: ${term}`);
    return holds(index);
  };
  const terms = words.map(
    (_, index) =>
      sql`${idf(index)} * ${frequency(index)} * ${K1 + 1}::float8 / (${frequency(index)} + ${K1}::float8 * (${1 - B}::float8 + ${B}::float8 * "scope"."length" / "weights"."average_length"))`,
  );
  const tierOrder = plan.exactTier === undefined ? sql`` : sql`${plan.exactTier(holdsTerm)} DESC, `;
  const result = (await db.execute(sql`
    WITH "scope" AS MATERIALIZED (
      SELECT "key", "length", "newer", ${sql.join(words.map((_, index) => holds(index)), sql`, `)}, "matches",
        ${sql.join(words.map((word, index) => sql`CASE WHEN "matches" THEN ${tf(word)} END AS ${frequency(index)}`), sql`, `)}
      FROM (SELECT *, ${plan.matches(holdsTerm)} AS "matches" FROM (${texts} OFFSET 0) AS "held" OFFSET 0) AS "texts"
    ),
    "corpus" AS (
      SELECT count(*)::float8 AS "count", greatest(coalesce(avg("scope"."length"), 0), 1)::float8 AS "average_length",
        ${sql.join(words.map((_, index) => sql`count(*) FILTER (WHERE ${holds(index)})::float8 AS ${sql.raw(`"holding_${index}"`)}`), sql`, `)}
      FROM "scope"
    ),
    "weights" AS (
      SELECT "average_length", ${sql.join(
        words.map((_, index) => sql`ln(1 + ("count" - ${sql.raw(`"holding_${index}"`)} + 0.5) / (${sql.raw(`"holding_${index}"`)} + 0.5)) AS ${sql.raw(`"idf_${index}"`)}`),
        sql`, `,
      )}
      FROM "corpus"
    )
    SELECT "scope"."key" FROM "scope" CROSS JOIN "weights"
    WHERE "matches"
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
  // One after the other: a search has one connection (searchTurn.ts).
  const found = await findMessages(db, actor, exact, within, query.limit, byRelevance);
  const foundDocs = await searchDocs(db, actor, exact, docsWithin, query.limit, byRelevance);
  const fallback = fallbackSearchPlan(words);
  if (fallback === undefined || found.results.length + foundDocs.docs.length >= FALLBACK_MIN_EXACT_RESULTS) {
    return { ...found, ...foundDocs };
  }
  const fallbackMessages = await findMessages(db, actor, fallback, within, query.limit, byRelevance);
  const fallbackDocs = await searchDocs(db, actor, fallback, docsWithin, query.limit, byRelevance);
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

/** The columns `holds_<i>` of the texts to `rank`: whether `matches(word)` for each word. */
const holdsColumns = (words: readonly string[], matches: (word: string) => SQL) =>
  Object.fromEntries(words.map((word, index) => [`holds_${index}`, sql<boolean>`${matches(word)}`.as(`holds_${index}`)]));

/** The columns of the texts to `rank` that hold a word's occurrences to count. */
const TITLE = sql.raw(`"texts"."title"`);
const TEXT = sql.raw(`"texts"."text"`);

/** The ids of the messages within `where` that match `plan`, the best first. */
function rankMessages(db: DbPool, plan: SearchPlan, where: SQL | undefined, limit: number): Promise<string[]> {
  const texts = db
    .select({
      key: sql<string>`${messages.id}`.as("key"),
      length: sql<number>`length(${searchedText})`.as("length"),
      newer: sql<Date>`${messages.createdAt}`.as("newer"),
      text: sql<string>`${searchedText}`.as("text"),
      ...holdsColumns(plan.terms, (word) => contains(searchedText, word)),
    })
    .from(messages)
    .innerJoin(conversations, eq(conversations.id, messages.conversationId))
    .innerJoin(root, isRootOfConversation)
    .crossJoin(searchedMessage)
    .where(where);
  return rank(db, plan, sql`${texts.getSQL()}`, (word) => occurrences(TEXT, word), limit);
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
    rows = await selectMessages(db)
      .innerJoin(conversations, eq(conversations.id, messages.conversationId))
      .innerJoin(root, isRootOfConversation)
      .crossJoin(searchedMessage)
      .where(and(scope, plan.matches((term) => contains(searchedText, term))))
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

/** The ids of the Docs within `where` that match `plan` in their title or latest text, the best first; a word in the title counts `TITLE_WEIGHT` times. */
function rankDocs(db: DbPool, actor: Actor, plan: SearchPlan, where: SQL | undefined, limit: number): Promise<string[]> {
  const texts = db
    .select({
      key: sql<string>`${docs.id}`.as("key"),
      length: sql<number>`length(${searchedTitle}) + length(${searchedText})`.as("length"),
      newer: sql<Date>`${docs.updatedAt}`.as("newer"),
      title: sql<string>`${searchedTitle}`.as("title"),
      text: sql<string>`${searchedText}`.as("text"),
      ...holdsColumns(plan.terms, docContains),
    })
    .from(docs)
    .innerJoin(docVersions, and(eq(docVersions.docId, docs.id), eq(docVersions.version, docs.currentVersion)))
    .innerJoin(conversations, eq(conversations.id, docs.conversationId))
    .innerJoin(root, isRootOfConversation)
    .crossJoin(searchedDoc)
    .where(and(where, visibleTo(actor.id)));
  return rank(db, plan, sql`${texts.getSQL()}`, (word) => sql`(${TITLE_WEIGHT}::float8 * ${occurrences(TITLE, word)} + ${occurrences(TEXT, word)})`, limit);
}

async function searchDocs(db: DbPool, actor: Actor, plan: SearchPlan, within: SQL | undefined, limit: number, byRelevance: boolean) {
  let matched;
  if (byRelevance) {
    const keys = await rankDocs(db, actor, plan, within, limit + 1);
    matched = keys.length === 0 ? [] : inOrder(keys, await findDocs(db, actor.id, inArray(docs.id, keys), keys.length), (doc) => doc.id);
  } else {
    const matchesDoc = sql`EXISTS (SELECT 1 FROM ${docVersions} CROSS JOIN ${searchedDoc}
      WHERE ${docVersions.docId} = ${docs.id} AND ${docVersions.version} = ${docs.currentVersion} AND ${plan.matches(docContains)})`;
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
