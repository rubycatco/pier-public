/**
 * `pier search`: the messages and the Docs an actor can see that contain every
 * word of a query, the best match first (docs/DESIGN.md §8, item 13). A Doc
 * matches by its title and its latest text.
 *
 * Each word is matched with `ILIKE` as a substring, case-insensitively. That
 * finds Chinese text, which PostgreSQL's full-text search does not cut into
 * words, at the cost of an index: at a single owner's scale a scan is fine.
 *
 * The best match is ranked by BM25 over the same substrings: a word counts as
 * often as it occurs, and the rarer it is among what the actor can see where
 * the search looks, the more it weighs. No text is cut into words or stored
 * again. Scores are put into hundredths of the most a query can score, and
 * within one hundredth the newer comes first.
 */

import { and, desc, eq, inArray, or, sql, type SQL } from "drizzle-orm";

import type { SearchQuery } from "@pier/shared/core";
import { MAX_SEARCH_DOC_LINES, MAX_SEARCH_LINE_LENGTH, type SearchDocResult, type SearchResponse } from "@pier/shared/protocol";

import type { Actor } from "../auth/tokens.ts";
import { findConversation, isRootOfConversation, parseTarget, root, targetFor, visibleTo } from "../conversations/access.ts";
import type { DbPool } from "../db/client.ts";
import { conversations, docs, docVersions, messages } from "../db/schema.ts";
import { findDocs, inFolder } from "../docs/docView.ts";
import { ConversationNotFoundError } from "../errors.ts";
import { selectMessages, toMessageDto } from "../messages/queries.ts";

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
  words: readonly string[],
  scope: SQL,
  join: SQL,
  lowered: SQL,
  tf: (word: string) => SQL,
  limit: number,
): Promise<string[]> {
  const terms = words.map((_, index) => {
    const frequency = sql.raw(`"frequencies"."tf_${index}"`);
    return sql`${idf(index)} * ${frequency} * ${K1 + 1}::float8 / (${frequency} + ${K1}::float8 * (${1 - B}::float8 + ${B}::float8 * "scope"."length" / "weights"."average_length"))`;
  });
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
    WHERE ${sql.join(words.map((_, index) => sql`"scope".${holds(index)}`), sql` AND `)}
    ORDER BY floor(100 * (${sql.join(terms, sql` + `)}) / (${K1 + 1}::float8 * (${sql.join(words.map((_, index) => idf(index)), sql` + `)}))) DESC,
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
  const [found, foundDocs] = await Promise.all([
    findMessages(db, actor, words, within, query.limit, byRelevance),
    searchDocs(db, actor, words, docsWithin, query.limit, byRelevance),
  ]);
  return { ...found, ...foundDocs };
}

/** The columns `holds_<i>` of a `scope` for `rank`: whether `matches(word)` for each word. */
const holdsColumns = (words: readonly string[], matches: (word: string) => SQL) =>
  Object.fromEntries(words.map((word, index) => [`holds_${index}`, sql<boolean>`${matches(word)}`.as(`holds_${index}`)]));

/** The ids of the messages within `where` that hold every word, the best first. */
function rankMessages(db: DbPool, words: readonly string[], where: SQL | undefined, limit: number): Promise<string[]> {
  const scope = db
    .select({
      key: sql<string>`${messages.id}`.as("key"),
      length: sql<number>`length(${messages.content})`.as("length"),
      newer: sql<Date>`${messages.createdAt}`.as("newer"),
      ...holdsColumns(words, (word) => sql`${messages.content} ILIKE ${containing(word)}`),
    })
    .from(messages)
    .innerJoin(conversations, eq(conversations.id, messages.conversationId))
    .innerJoin(root, isRootOfConversation)
    .where(where);
  return rank(
    db,
    words,
    sql`${scope}`,
    sql`JOIN ${messages} ON ${messages.id} = "scope"."key"`,
    sql`lower(${messages.content}) AS "text"`,
    (word) => occurrences(sql`"lowered"."text"`, word),
    limit,
  );
}

async function findMessages(db: DbPool, actor: Actor, words: readonly string[], within: SQL | undefined, limit: number, byRelevance: boolean) {
  const scope = and(visibleTo(actor.id), within);
  // One more than asked for says whether there are more.
  let rows;
  if (byRelevance) {
    const keys = await rankMessages(db, distinct(words), scope, limit + 1);
    rows = keys.length === 0 ? [] : inOrder(keys, await selectMessages(db).where(inArray(messages.id, keys)), (row) => row.id);
  } else {
    rows = await selectMessages(db)
      .innerJoin(conversations, eq(conversations.id, messages.conversationId))
      .innerJoin(root, isRootOfConversation)
      .where(and(scope, ...words.map((word) => sql`${messages.content} ILIKE ${containing(word)}`)))
      .orderBy(desc(messages.createdAt), desc(messages.convSeq))
      .limit(limit + 1);
  }

  const page = rows.slice(0, limit);
  const found = new Map(
    page.length === 0
      ? []
      : (
          await db
            .select({
              id: conversations.id,
              kind: conversations.kind,
              name: conversations.name,
              target: targetFor(actor.id),
              archivedAt: conversations.archivedAt,
              rootArchivedAt: root.archivedAt,
            })
            .from(conversations)
            .innerJoin(root, isRootOfConversation)
            .where(inArray(conversations.id, [...new Set(page.map((row) => row.conversationId))]))
        ).map(({ archivedAt, rootArchivedAt, ...conversation }) => {
          const effectiveArchivedAt = conversation.kind === "thread" ? (archivedAt ?? rootArchivedAt) : archivedAt;
          return [
            conversation.id,
            {
              ...conversation,
              ...(effectiveArchivedAt === null ? {} : { archived_at: effectiveArchivedAt.toISOString() }),
            },
          ] as const;
        }),
  );
  return {
    results: page.flatMap((row) => {
      const conversation = found.get(row.conversationId);
      return conversation === undefined ? [] : [{ conversation, message: toMessageDto(row) }];
    }),
    truncated: rows.length > limit,
  };
}

/** True when the latest version of the Doc in scope as `docs` matches `pattern`. */
const latestText = (pattern: string): SQL => sql`EXISTS (SELECT 1 FROM ${docVersions}
  WHERE ${docVersions.docId} = ${docs.id} AND ${docVersions.version} = ${docs.currentVersion} AND ${docVersions.content} ILIKE ${pattern})`;

/** The ids of the Docs within `where` that hold every word in their title or latest text, the best first; a word in the title counts `TITLE_WEIGHT` times. */
function rankDocs(db: DbPool, actor: Actor, words: readonly string[], where: SQL | undefined, limit: number): Promise<string[]> {
  const latest = and(eq(docVersions.docId, docs.id), eq(docVersions.version, docs.currentVersion));
  const scope = db
    .select({
      key: sql<string>`${docs.id}`.as("key"),
      length: sql<number>`length(${docs.title}) + length(${docVersions.content})`.as("length"),
      newer: sql<Date>`${docs.updatedAt}`.as("newer"),
      // Either place counts once: a Doc with a word in its title and its text is one Doc that holds it.
      ...holdsColumns(words, (word) => sql`(${docs.title} ILIKE ${containing(word)} OR ${docVersions.content} ILIKE ${containing(word)})`),
    })
    .from(docs)
    .innerJoin(docVersions, latest)
    .innerJoin(conversations, eq(conversations.id, docs.conversationId))
    .innerJoin(root, isRootOfConversation)
    .where(and(where, visibleTo(actor.id)));
  return rank(
    db,
    words,
    sql`${scope}`,
    sql`JOIN ${docs} ON ${docs.id} = "scope"."key" JOIN ${docVersions} ON ${latest}`,
    sql`lower(${docs.title}) AS "title", lower(${docVersions.content}) AS "text"`,
    (word) => sql`(${TITLE_WEIGHT}::float8 * ${occurrences(sql`"lowered"."title"`, word)} + ${occurrences(sql`"lowered"."text"`, word)})`,
    limit,
  );
}

async function searchDocs(db: DbPool, actor: Actor, words: readonly string[], within: SQL | undefined, limit: number, byRelevance: boolean) {
  let matched;
  if (byRelevance) {
    const keys = await rankDocs(db, actor, distinct(words), within, limit + 1);
    matched = keys.length === 0 ? [] : inOrder(keys, await findDocs(db, actor.id, inArray(docs.id, keys), keys.length), (doc) => doc.id);
  } else {
    matched = await findDocs(
      db,
      actor.id,
      and(within, ...words.map((word) => sql`(${docs.title} ILIKE ${containing(word)} OR ${latestText(containing(word))})`)),
      limit + 1,
    );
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
  const lowered = words.map((word) => word.toLowerCase());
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
