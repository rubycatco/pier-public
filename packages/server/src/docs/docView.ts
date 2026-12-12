/**
 * Docs as the API returns them, and the one place that decides which Docs an
 * actor may see: those whose conversation it may see.
 */

import { and, desc, eq, gt, inArray, isNotNull, isNull, ne, notInArray, or, sql, type SQL } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";

import { docNumberOf, docRef, type DocContentResponse, type DocDto, type DocListStatus } from "@pier/shared/protocol";

import type { Actor } from "../auth/tokens.ts";
import { isRootOfConversation, root, targetFor, visibleTo } from "../conversations/access.ts";
import type { DbPool } from "../db/client.ts";
import { actors, conversations, docComments, docPublicLinks, docs, docVersions, messages, readStates } from "../db/schema.ts";
import { DocNotFoundError } from "../errors.ts";
import { isUuid } from "../ids.ts";
import { isInboxMessageUnreadSql } from "../inbox/getInbox.ts";
import { blameBlocks, splitBlocks } from "./blocks.ts";

/** Hard cap on older pinned or unread Docs appended past the newest `limit` slice so no query is unbounded. */
const MAX_OLDER_PINNED_DOCS = 1_000;

const docRead = alias(readStates, "doc_read");

/** A condition on `docs` that picks the Doc a reference names: `D-12` or its id. */
export function docNamedBy(reference: string): SQL | undefined {
  const number = docNumberOf(reference);
  if (number !== undefined) return eq(docs.docNumber, number);
  return isUuid(reference) ? eq(docs.id, reference.toLowerCase()) : undefined;
}

/**
 * Docs in the folder or in a folder under it, by whole parts: `pier` holds `pier/release` and not `pierx`.
 * The folder is as `normalizeDocFolder` makes it.
 */
export function inFolder(folder: string): SQL {
  return sql`(${docs.folder} = ${folder} OR starts_with(${docs.folder}, ${`${folder}/`}))`;
}

/** The Docs the actor may see that satisfy `where`, newest first. */
export async function findDocs(db: DbPool, actorId: string, where: SQL | undefined, limit: number): Promise<DocDto[]> {
  const rows = await db
    .select({
      id: docs.id,
      number: docs.docNumber,
      title: docs.title,
      status: docs.status,
      folder: docs.folder,
      version: docs.currentVersion,
      settledVersion: docs.settledVersion,
      openComments: sql<number>`(SELECT count(*)::int FROM ${docComments}
        WHERE ${docComments.docId} = ${docs.id} AND ${docComments.state} = 'published'
          AND ${docComments.replyToId} IS NULL AND ${docComments.resolvedAt} IS NULL)`,
      publicPreviewActive: sql<boolean>`EXISTS (SELECT 1 FROM ${docPublicLinks}
        WHERE ${docPublicLinks.docId} = ${docs.id} AND ${docPublicLinks.revokedAt} IS NULL)`,
      createdBy: actors.handle,
      homeId: conversations.parentConversationId,
      conversationId: docs.conversationId,
      pinnedAt: readStates.pinnedAt,
      createdAt: docs.createdAt,
      updatedAt: docs.updatedAt,
    })
    .from(docs)
    .innerJoin(conversations, eq(conversations.id, docs.conversationId))
    .innerJoin(root, isRootOfConversation)
    .innerJoin(actors, eq(actors.id, docs.createdBy))
    .leftJoin(
      readStates,
      and(
        eq(readStates.actorId, actorId),
        eq(readStates.targetKind, "conv"),
        eq(readStates.targetId, docs.conversationId),
      ),
    )
    .leftJoin(
      docRead,
      and(
        eq(docRead.actorId, actorId),
        eq(docRead.targetKind, "doc"),
        eq(docRead.targetId, docs.id),
      ),
    )
    .where(and(where, visibleTo(actorId)))
    .orderBy(desc(docs.docNumber))
    .limit(limit);
  if (rows.length === 0) return [];

  const homeIds = [...new Set(rows.flatMap((row) => (row.homeId === null ? [] : [row.homeId])))];
  const homes =
    homeIds.length === 0
      ? []
      : await db
          .select({
            id: conversations.id,
            kind: conversations.kind,
            name: conversations.name,
            target: targetFor(actorId),
            archivedAt: conversations.archivedAt,
          })
          .from(conversations)
          .where(inArray(conversations.id, homeIds));
  const homeById = new Map(
    homes.map(({ archivedAt, ...home }) => [
      home.id,
      { ...home, ...(archivedAt === null ? {} : { archived_at: archivedAt.toISOString() }) },
    ]),
  );

  return rows.map((row) => ({
    id: row.id,
    ref: docRef(row.number),
    title: row.title,
    status: row.status,
    folder: row.folder,
    version: row.version,
    settled_version: row.settledVersion,
    open_comments: row.openComments,
    public_preview_active: row.publicPreviewActive,
    pinned_at: row.status === "archived" || row.pinnedAt === null ? null : row.pinnedAt.toISOString(),
    created_by: row.createdBy,
    home: row.homeId === null ? null : (homeById.get(row.homeId) ?? null),
    conversation_id: row.conversationId,
    created_at: row.createdAt.toISOString(),
    updated_at: row.updatedAt.toISOString(),
  }));
}

/** Which Docs `listDocs` lists; each left out, any. */
export interface DocsFilter {
  /** Only those whose Home is this conversation. */
  readonly homeId?: string | undefined;
  /** Only those in this folder or under it (`inFolder`). */
  readonly folder?: string | undefined;
  /** `active`: working and settled; `archived`: archived. */
  readonly status?: DocListStatus | undefined;
}

/**
 * Lists the newest `limit` visible Docs plus any older visible Docs the caller has pinned (while unarchived)
 * or currently has unread activity in, keeping `doc_number DESC` order so older pinned or unread Docs stay
 * reachable on `#/docs` and in the sidebar past the 200-Doc window.
 */
export async function listDocs(
  db: DbPool,
  caller: Pick<Actor, "id" | "kind"> | string,
  limit: number,
  filter: DocsFilter = {},
): Promise<DocDto[]> {
  const actor: Pick<Actor, "id" | "kind"> =
    typeof caller === "string" ? { id: caller, kind: "human" } : caller;
  // Narrowed before either limit applies, so Docs of another Home, folder or status neither crowd these out nor slip in.
  const narrowed = and(
    filter.homeId === undefined ? undefined : eq(conversations.parentConversationId, filter.homeId),
    filter.folder === undefined ? undefined : inFolder(filter.folder),
    filter.status === undefined ? undefined : filter.status === "archived" ? eq(docs.status, "archived") : ne(docs.status, "archived"),
  );
  const newest = await findDocs(db, actor.id, narrowed, limit);
  if (newest.length < limit) return newest;
  const isDocUnread = isInboxMessageUnreadSql(actor);
  const olderPinnedOrUnread = await findDocs(
    db,
    actor.id,
    and(
      narrowed,
      isNull(conversations.archivedAt),
      notInArray(
        docs.id,
        newest.map((doc) => doc.id),
      ),
      or(
        and(ne(docs.status, "archived"), isNotNull(readStates.pinnedAt)),
        and(
          gt(conversations.lastChatSeq, sql`coalesce(${readStates.lastReadSeq}, 0)`),
          or(eq(readStates.following, true), and(isNotNull(readStates.pinnedAt), ne(docs.status, "archived"))),
          sql`EXISTS (SELECT 1 FROM ${messages} WHERE ${isDocUnread})`,
        ),
      ),
    ),
    MAX_OLDER_PINNED_DOCS,
  );
  return olderPinnedOrUnread.length === 0 ? newest : [...newest, ...olderPinnedOrUnread];
}

/** The Doc the reference names, as the actor sees it. */
export async function getDoc(db: DbPool, actorId: string, reference: string): Promise<DocDto> {
  const named = docNamedBy(reference);
  const [doc] = named === undefined ? [] : await findDocs(db, actorId, named, 1);
  if (doc === undefined) throw new DocNotFoundError(reference);
  return doc;
}

/** The Doc's latest version, with who last changed each of its blocks. */
export async function getDocContent(db: DbPool, actorId: string, reference: string): Promise<DocContentResponse> {
  const doc = await getDoc(db, actorId, reference);
  const [version] = await db
    .select({ content: docVersions.content, blame: docVersions.blockBlame, authorId: docVersions.authorId })
    .from(docVersions)
    .where(and(eq(docVersions.docId, doc.id), eq(docVersions.version, doc.version)));
  if (version === undefined) throw new Error(`${doc.ref} has no version ${doc.version}`);

  const blocks = splitBlocks(version.content);
  // Normally the stored blame, entry for entry. Should a newer parser cut the text otherwise, a block
  // it does not recognize is put on whoever wrote this version.
  const blame = blameBlocks(blocks, version.blame, { authorId: version.authorId, version: doc.version });
  const authorIds = [...new Set(blame.map((entry) => entry.author_id))];
  const authors =
    authorIds.length === 0
      ? []
      : await db.select({ id: actors.id, handle: actors.handle }).from(actors).where(inArray(actors.id, authorIds));
  const handleOf = new Map(authors.map((author) => [author.id, author.handle]));

  return {
    doc,
    content: version.content,
    blocks: blocks.map((block, index) => {
      const entry = blame[index];
      if (entry === undefined) throw new Error("Every block has its blame");
      return { start: block.start, end: block.end, author: handleOf.get(entry.author_id) ?? "", version: entry.ver };
    }),
  };
}
