/**
 * `pier search`: the messages and the Docs an actor can see that contain every
 * word of a query, newest first (docs/DESIGN.md §8, item 13). A Doc matches by
 * its title and its latest text.
 *
 * Each word is matched with `ILIKE` as a substring, case-insensitively. That
 * finds Chinese text, which PostgreSQL's full-text search does not cut into
 * words, at the cost of an index: at a single owner's scale a scan is fine.
 */

import { and, desc, eq, inArray, or, sql, type SQL } from "drizzle-orm";

import type { SearchQuery } from "@pier/shared/core";
import { MAX_SEARCH_DOC_LINES, MAX_SEARCH_LINE_LENGTH, type SearchDocResult, type SearchResponse } from "@pier/shared/protocol";

import type { Actor } from "../auth/tokens.ts";
import { findConversation, isRootOfConversation, parseTarget, root, targetFor, visibleTo } from "../conversations/access.ts";
import type { DbPool } from "../db/client.ts";
import { conversations, docs, docVersions, messages } from "../db/schema.ts";
import { findDocs } from "../docs/docView.ts";
import { ConversationNotFoundError } from "../errors.ts";
import { selectMessages, toMessageDto } from "../messages/queries.ts";

/** `word` as an `ILIKE` pattern that matches it anywhere, its `%`, `_` and `\` taken literally. */
const containing = (word: string): string => `%${word.replace(/[\\%_]/g, (special) => `\\${special}`)}%`;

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
  const words = query.q.split(/\s+/).filter((word) => word !== "");
  const [found, foundDocs] = await Promise.all([findMessages(db, actor, words, within, query.limit), searchDocs(db, actor, words, docsWithin, query.limit)]);
  return { ...found, ...foundDocs };
}

async function findMessages(db: DbPool, actor: Actor, words: readonly string[], within: SQL | undefined, limit: number) {
  const rows = await selectMessages(db)
    .innerJoin(conversations, eq(conversations.id, messages.conversationId))
    .innerJoin(root, isRootOfConversation)
    .where(and(visibleTo(actor.id), within, ...words.map((word) => sql`${messages.content} ILIKE ${containing(word)}`)))
    .orderBy(desc(messages.createdAt), desc(messages.convSeq))
    // One more than asked for says whether there are more.
    .limit(limit + 1);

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

async function searchDocs(db: DbPool, actor: Actor, words: readonly string[], within: SQL | undefined, limit: number) {
  const matched = await findDocs(
    db,
    actor.id,
    and(within, ...words.map((word) => sql`(${docs.title} ILIKE ${containing(word)} OR ${latestText(containing(word))})`)),
    limit + 1,
  );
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
