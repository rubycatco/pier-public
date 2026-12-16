import { and, eq, inArray, isNull, ne, sql } from "drizzle-orm";

import type { ConversationKind, SidebarOrderBody, SidebarOrderResponse, SidebarSection } from "@pier/shared/protocol";

import type { Actor } from "../auth/tokens.ts";
import type { DbTx } from "../db/client.ts";
import { lockSidebar } from "../db/locks.ts";
import { actors, conversationMembers, docs, readStates } from "../db/schema.ts";
import { holdRunLive } from "../runs/liveRun.ts";
import { dmKey, ensureDirectConversation, findConversation, parseTarget, type Target, type VisibleConversation } from "./access.ts";
import { actorNamed, actorsNamed } from "../actors/handles.ts";

export interface SetSidebarOrderResult {
  readonly response: SidebarOrderResponse;
  /** The kinds of the conversations placed, so the caller's lists of them can be told they changed. */
  readonly kinds: ReadonlySet<ConversationKind>;
}

/** The kinds of conversation a sidebar row can be: Docs show only while pinned. */
const SIDEBAR_KINDS: ReadonlySet<ConversationKind> = new Set(["channel", "private", "dm", "doc"]);

/**
 * Puts one of the caller's sidebar sections in the order given (`read_states.sidebar_position` = the index in
 * `targets`). Under the caller's sidebar lock, the same one pinning and unpinning take, so the section each row is in
 * cannot change meanwhile, and two orders sent at once are applied one after the other: the later one wins.
 *
 * A target is skipped, not refused, when it is not in that section now: unknown or no longer visible, archived (an
 * archived agent's direct message included), pinned or unpinned since the page drew it, or named twice (the first
 * one counts). Rows of the section the request leaves out keep their place: another page may not have loaded them.
 *
 * Ordering Direct messages may place one with an actor the caller has never written to; that makes the empty
 * direct conversation, as pinning it does, and nothing else: no message, no cursor moves, nobody is woken.
 * Inserted read-state rows take pinning's defaults, so they change no unread count or following.
 */
export async function setSidebarOrder(tx: DbTx, actor: Actor, body: SidebarOrderBody): Promise<SetSidebarOrderResult> {
  if (actor.run !== undefined) await holdRunLive(tx, actor.run.id);
  await lockSidebar(tx, actor.id);
  if (body.section === "dms") await makeDirectConversations(tx, actor.id, body.targets);

  const candidates: { readonly text: string; readonly index: number; readonly conversation: VisibleConversation }[] = [];
  const seen = new Set<string>();
  for (const [index, text] of body.targets.entries()) {
    const conversation = await resolve(tx, actor.id, text);
    if (conversation === undefined || seen.has(conversation.id)) continue;
    seen.add(conversation.id);
    candidates.push({ text, index, conversation });
  }

  const ids = candidates.map((candidate) => candidate.conversation.id);
  const pinnedIds = new Set<string>();
  const openDocIds = new Set<string>();
  const archivedPeerIds = new Set<string>();
  if (ids.length > 0) {
    const states = await tx
      .select({ targetId: readStates.targetId })
      .from(readStates)
      .where(
        and(
          eq(readStates.actorId, actor.id),
          eq(readStates.targetKind, "conv"),
          inArray(readStates.targetId, ids),
          sql`${readStates.pinnedAt} IS NOT NULL`,
        ),
      );
    for (const state of states) pinnedIds.add(state.targetId);
    const docIds = candidates.filter((c) => c.conversation.kind === "doc").map((c) => c.conversation.id);
    if (docIds.length > 0) {
      const open = await tx
        .select({ conversationId: docs.conversationId })
        .from(docs)
        .where(and(inArray(docs.conversationId, docIds), ne(docs.status, "archived")));
      for (const doc of open) openDocIds.add(doc.conversationId);
    }
    const dmIds = candidates.filter((c) => c.conversation.kind === "dm").map((c) => c.conversation.id);
    if (dmIds.length > 0) {
      const peers = await tx
        .select({ conversationId: conversationMembers.conversationId })
        .from(conversationMembers)
        .innerJoin(actors, eq(actors.id, conversationMembers.actorId))
        .where(
          and(
            inArray(conversationMembers.conversationId, dmIds),
            ne(conversationMembers.actorId, actor.id),
            sql`${actors.archivedAt} IS NOT NULL`,
          ),
        );
      for (const peer of peers) archivedPeerIds.add(peer.conversationId);
    }
  }

  const placed = candidates.filter(({ conversation: { id, kind } }) =>
    (kind !== "doc" || openDocIds.has(id)) && !archivedPeerIds.has(id) && sectionOf(kind, pinnedIds.has(id)) === body.section,
  );

  const kinds = new Set<ConversationKind>();
  if (placed.length > 0) {
    // Rows in one order, by id, whatever order the section is put in.
    const rows = placed.toSorted((a, b) => (a.conversation.id < b.conversation.id ? -1 : a.conversation.id > b.conversation.id ? 1 : 0));
    await tx
      .insert(readStates)
      .values(
        rows.map((row) => ({
          actorId: actor.id,
          targetKind: "conv" as const,
          targetId: row.conversation.id,
          following: row.conversation.kind !== "doc",
          sidebarPosition: row.index,
        })),
      )
      .onConflictDoUpdate({
        target: [readStates.actorId, readStates.targetKind, readStates.targetId],
        set: { sidebarPosition: sql`excluded.sidebar_position` },
      });
    for (const row of placed) kinds.add(row.conversation.kind);
  }

  const placedIndexes = new Set(placed.map((row) => row.index));
  return {
    kinds,
    response: {
      section: body.section,
      placed: placed.map((row) => row.text),
      skipped: body.targets.filter((_, index) => !placedIndexes.has(index)),
    },
  };
}

/** The section a conversation's sidebar row is in: Pinned while pinned, else by kind. Docs show only while pinned. */
export function sectionOf(kind: ConversationKind, pinned: boolean): SidebarSection | undefined {
  if (!SIDEBAR_KINDS.has(kind)) return undefined;
  if (pinned) return "pinned";
  if (kind === "channel" || kind === "private") return "channels";
  if (kind === "dm") return "dms";
  return undefined;
}

/**
 * Makes the direct messages that `@handle` targets name and that do not exist yet, with anyone but the caller and
 * archived agents. In `dm_key` order, the same for every caller: two people ordering their Direct messages at once
 * each insert pairs the other may be inserting too, and taking them in one order keeps them from waiting on each other
 * in a circle. Never for Pinned, where only what is already pinned belongs.
 */
async function makeDirectConversations(tx: DbTx, actorId: string, targets: readonly string[]): Promise<void> {
  const handles = new Set<string>();
  for (const text of targets) {
    const target = parsed(text);
    if (target?.type === "dm") handles.add(target.handle);
  }
  if (handles.size === 0) return;
  const peers = await tx
    .select({ id: actors.id, handle: actors.handle })
    .from(actors)
    .where(and(actorsNamed([...handles]), isNull(actors.archivedAt), ne(actors.id, actorId)));
  const keyed = peers.map((peer) => ({ handle: peer.handle, key: dmKey(actorId, peer.id) }));
  for (const peer of keyed.toSorted((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0))) {
    await ensureDirectConversation(tx, actorId, peer.handle);
  }
}

function parsed(text: string): Target | undefined {
  try {
    return parseTarget(text);
  } catch {
    return undefined;
  }
}

/** The open conversation `text` names for the caller in `section`, or undefined when there is none to place. */
async function resolve(tx: DbTx, actorId: string, text: string): Promise<VisibleConversation | undefined> {
  const target = parsed(text);
  if (target === undefined || target.type === "thread" || target.type === "task") return undefined;
  if (target.type === "dm") {
    const [peer] = await tx.select({ archivedAt: actors.archivedAt }).from(actors).where(actorNamed(target.handle));
    if (peer === undefined || peer.archivedAt !== null) return undefined;
  }
  const conversation = await findConversation(tx, actorId, target);
  if (conversation === undefined || conversation.archivedAt !== null) return undefined;
  if (!SIDEBAR_KINDS.has(conversation.kind)) return undefined;
  return conversation;
}
