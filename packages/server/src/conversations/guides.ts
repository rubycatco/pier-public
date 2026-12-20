/**
 * A channel's guide: the Doc an agent's new session in the channel is shown, and in what belongs to the channel
 * (its threads, and the Tasks and Docs whose Home it is), with what changed in it later
 * (docs/SESSION_MEMORY_CACHE.md, constraint 3).
 *
 * Bound by an owner, or by an admin agent in a channel it sees to a Doc it sees. Everyone in the channel must be able
 * to see the Doc; still, what a session is given, and what anyone is shown of the binding, goes by what that actor can
 * see now.
 */

import { and, eq, inArray, isNull, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";

import { docRef, type ChannelGuideDto, type ChannelGuideResponse, type ChannelGuideSnapshot, type MessageDto } from "@pier/shared/protocol";

import { requireOwnerOrAdminAgent } from "../auth/permissions.ts";
import type { Actor } from "../auth/tokens.ts";
import type { DbPool, DbTx } from "../db/client.ts";
import { lockConversationsInOrder } from "../db/locks.ts";
import { conversations, docs, docVersions } from "../db/schema.ts";
import { DocNotFoundError, InvalidRequestError } from "../errors.ts";
import { docNamedBy, findDocs } from "../docs/docView.ts";
import { channelNamed, isRootOfConversation, root } from "./access.ts";
import { holdCaller, managedVisibility, recordChannelChange } from "./channelAdmin.ts";

/**
 * The open channel by name, as the caller may manage it (any, for an owner; one it sees, for an admin agent), its
 * conversation lock taken and then its row locked for the rest of the transaction: the order renaming takes them in.
 */
async function lockChannel(
  tx: DbTx,
  caller: Pick<Actor, "id" | "kind" | "role">,
  channel: string,
): Promise<{ readonly id: string; readonly name: string; readonly guideDocId: string | null }> {
  const name = channel.replace(/^#/, "");
  const notFound = new InvalidRequestError(`No channel named #${name}.`);
  const [named] = await tx
    .select({ id: conversations.id })
    .from(conversations)
    .innerJoin(root, isRootOfConversation)
    .where(and(channelNamed(name), managedVisibility(caller)));
  if (named === undefined) throw notFound;
  await lockConversationsInOrder(tx, [named.id]);
  const [found] = await tx
    .select({ id: conversations.id, name: conversations.name, guideDocId: conversations.guideDocId })
    .from(conversations)
    .where(and(eq(conversations.id, named.id), channelNamed(name)))
    .for("no key update");
  if (found?.name === null || found === undefined) throw notFound;
  return { id: found.id, name: found.name, guideDocId: found.guideDocId };
}

/** The answer to binding a guide, and its record in the channel when it changed anything. */
export type ChannelGuideChange = ChannelGuideResponse & { readonly event?: MessageDto | undefined };

/** The conversation that decides who sees a Doc: its Home, or its own conversation when it has none. */
const docHome = alias(conversations, "doc_home");

/**
 * Binds the Doc to the channel as its guide, or unbinds it. Only a Doc that everyone in the channel sees: one kept
 * in the channel itself, or one everybody sees. An archived Doc is not bound.
 */
export async function setChannelGuide(
  tx: DbTx,
  caller: Pick<Actor, "id" | "kind" | "role" | "run">,
  options: { readonly channel: string; readonly doc: string | null },
): Promise<ChannelGuideChange> {
  requireOwnerOrAdminAgent(caller);
  const wakeDepth = await holdCaller(tx, caller);
  const channel = await lockChannel(tx, caller, options.channel);
  if (options.doc === null) {
    if (channel.guideDocId === null) return { channel: `#${channel.name}`, guide: null };
    await tx.update(conversations).set({ guideDocId: null }).where(eq(conversations.id, channel.id));
    const event = await recordChannelChange(tx, caller, channel.id, `removed the guide of #${channel.name}`, wakeDepth);
    return { channel: `#${channel.name}`, guide: null, event };
  }

  const named = docNamedBy(options.doc);
  const [doc] =
    named === undefined
      ? []
      : await tx
          .select({
            id: docs.id,
            number: docs.docNumber,
            title: docs.title,
            status: docs.status,
            version: docs.currentVersion,
            homeId: docHome.id,
            homeKind: docHome.kind,
            homeName: docHome.name,
            homeArchived: sql<boolean>`${docHome.archivedAt} IS NOT NULL`,
          })
          .from(docs)
          .innerJoin(conversations, eq(conversations.id, docs.conversationId))
          .innerJoin(root, isRootOfConversation)
          .leftJoin(docHome, eq(docHome.id, conversations.parentConversationId))
          // An admin agent binds only a Doc it sees: one it does not is answered as one that does not exist, so that
          // the refusal below never names a private Home to it.
          .where(and(named, managedVisibility(caller)));
  if (doc === undefined) throw new DocNotFoundError(options.doc);
  const ref = docRef(doc.number);
  if (doc.status === "archived") throw new InvalidRequestError(`${ref} is archived. Bind a Doc that is in use.`);
  // A Doc with no Home is everyone's; one kept in a public channel too. Otherwise only one kept in this channel.
  const seenByAll = doc.homeId === null || (doc.homeKind === "channel" && !doc.homeArchived);
  if (!seenByAll && doc.homeId !== channel.id) {
    const where = doc.homeKind === "dm" ? "a direct conversation" : `#${doc.homeName ?? "another channel"}`;
    throw new InvalidRequestError(
      `${ref} is kept in ${where}, which not everyone in #${channel.name} sees. Bind a Doc kept in #${channel.name}, or one everybody sees.`,
    );
  }

  const guide = { doc: ref, title: doc.title, version: doc.version };
  if (channel.guideDocId === doc.id) return { channel: `#${channel.name}`, guide };
  await tx.update(conversations).set({ guideDocId: doc.id }).where(eq(conversations.id, channel.id));
  const event = await recordChannelChange(tx, caller, channel.id, `set ${ref} as the guide of #${channel.name}`, wakeDepth);
  return { channel: `#${channel.name}`, guide, event };
}

/** The guides of the channels, as the actor sees them, by channel id. A channel whose Doc the actor cannot see has none. */
export async function guidesOf(db: DbPool, actorId: string, channelIds: readonly string[]): Promise<Map<string, ChannelGuideDto>> {
  if (channelIds.length === 0) return new Map();
  const bound = await db
    .select({ channelId: conversations.id, docId: conversations.guideDocId })
    .from(conversations)
    .where(and(inArray(conversations.id, [...channelIds]), sql`${conversations.guideDocId} IS NOT NULL`));
  const docIds = [...new Set(bound.flatMap((row) => (row.docId === null ? [] : [row.docId])))];
  if (docIds.length === 0) return new Map();
  const seen = new Map(
    (await findDocs(db, actorId, inArray(docs.id, docIds), docIds.length))
      .filter((doc) => doc.status !== "archived")
      .map((doc) => [doc.id, { doc: doc.ref, title: doc.title, version: doc.version }]),
  );
  return new Map(bound.flatMap((row) => (row.docId !== null && seen.has(row.docId) ? [[row.channelId, seen.get(row.docId) as ChannelGuideDto]] : [])));
}

/**
 * The guide an agent's session in the conversation is to know: the one bound to the channel the conversation
 * belongs to (itself, its parent for a thread, its Home for a Task's workroom or a Doc's conversation), whole, as
 * of the Doc's current version. Null when there is none, or none the agent can see, or the Doc is archived.
 */
export async function guideSnapshotFor(db: DbPool, agentId: string, conversationId: string): Promise<ChannelGuideSnapshot | null> {
  return (await guideGivenFor(db, agentId, conversationId))?.snapshot ?? null;
}

/**
 * The guide as `guideSnapshotFor` gives it, with the `conv_seq` of the event in the Doc's conversation that recorded
 * the version it is of: a turn given it has been shown the Doc's versions up to there, and no further (T-1259).
 */
export async function guideGivenFor(
  db: DbPool,
  agentId: string,
  conversationId: string,
): Promise<{ readonly snapshot: ChannelGuideSnapshot; readonly eventSeq: number } | null> {
  const [bound] = await db
    .select({ channel: root.name, docId: root.guideDocId })
    .from(conversations)
    .innerJoin(root, isRootOfConversation)
    .where(and(eq(conversations.id, conversationId), inArray(root.kind, ["channel", "private"]), isNull(root.archivedAt)));
  if (bound?.docId === null || bound?.docId === undefined || bound.channel === null) return null;

  const [doc] = await findDocs(db, agentId, eq(docs.id, bound.docId), 1);
  if (doc === undefined || doc.status === "archived") return null;
  // A version is never changed once written: its number, its text and its event always go together.
  const [version] = await db
    .select({ content: docVersions.content, eventSeq: docVersions.eventSeq })
    .from(docVersions)
    .where(and(eq(docVersions.docId, doc.id), eq(docVersions.version, doc.version)));
  if (version === undefined) return null;
  return {
    snapshot: { channel: `#${bound.channel}`, doc: doc.ref, doc_id: doc.id, version: doc.version, content: version.content },
    eventSeq: version.eventSeq,
  };
}
