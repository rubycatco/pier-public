/**
 * Archiving and unarchiving channels (docs/DESIGN.md §4.1, §4.5).
 *
 * Human workspace owners only, on channels they can see (public channels, and private channels they are
 * members of), addressed by immutable conversation id so a retried request never hits a newer channel that
 * later took the same name.
 *
 * Archiving sets `archived_at`, releasing the channel's name and former names, while keeping membership,
 * watching state, thread subscriptions, and guide binding intact so unarchiving restores them. Active Runs
 * in the channel or its threads are fenced in the same transaction (and stopped by their daemons after
 * commit), failed turns' retries are dropped, and pending wakes there (including already-due ones) are
 * canceled silently to free agents' pending-wake quota. Tasks and Docs whose Home is the channel keep
 * working as before; their `home.target`, `ThreadsResponse.threads[].target` and search hits return the immutable
 * UUID.
 *
 * Surface: `POST /api/channels/:id/archive` and `/unarchive`, public or private channels, a human owner only; the
 * web entry point is Manage → Channels, and there is no CLI command. It adds no table, column or error code.
 *
 * An archived channel and its direct threads leave the default `GET /api/channels` (only `?archived=include` lists
 * them), the sidebar, the inbox and wake computation. History, threads, attachments and search stay readable by
 * UUID with unchanged visibility (a non-member who reads, lists or searches a private channel by UUID always gets
 * `404`). Every write is refused with `409 CONVERSATION_ARCHIVED` (`400` for pinning): sending, replying in threads,
 * uploading attachments, changing watch state, pinning, creating a Task or Doc with this Home or with `--from-msg`,
 * and scheduling wakes.
 *
 * Archiving, in one transaction: take the exclusive lock `channel-archive:<id>` (shared with `startRun` and
 * `deliverInto`, so no new Run starts meanwhile); fence the active Runs in the channel and its direct threads in
 * `runs.id` order and clear their `retry_through` (the daemon is told to stop them after commit); cancel every
 * pending wake there in `wakes.id` order, due ones included; lock the channel row with `lockConversationsInOrder`
 * without taking `channel-names` (which would deadlock with an admin agent renaming the channel from inside it, which
 * takes `runs FOR SHARE -> channel-names -> conv`); write `archived_at` and an `archived #name` event (not unread,
 * does not trip the Freshness Gate, wakes nobody). WebSocket notices go out through `channelsChangedFor` by
 * visibility.
 *
 * Thread writes (messages, attachments, setting or firing a wake, changing follow state) and the Task projection
 * (`updateTask`) lock both `[threadId, parentChannelId]` and re-check `archived_at` under the lock. Against a
 * concurrent archive a thread write rolls back with `CONVERSATION_ARCHIVED`; a Task update commits, skips its
 * projection, and removes the empty thread row it had not yet committed.
 *
 * Unarchiving checks under the `channel-names` lock that no other open channel uses the name; if one does, the caller
 * may pass `{ name }` to restore it under a new name. Former names that other channels took meanwhile are dropped.
 * It clears `archived_at` and records `unarchived #name` (or `unarchived #old as #new`; not unread, wakes nobody).
 * Scheduling resumes from the existing unread and delivery cursors, so mentions or watched messages not handled
 * before the archive may still wake agents; timed wakes the archive cancelled stay cancelled.
 *
 * In the web page, open channel and thread tabs address sending, paging, read receipts, attachments and drafts by
 * the immutable UUID once loaded (a channel draft by `conversation.id`, a thread draft by `<channelId>:<seq>`), so an
 * old tab cannot mix streams or leak drafts when, say, a private `#ops` is archived and a new public `#ops` is made.
 */

import { and, asc, eq, inArray, isNotNull, isNull, ne, or, sql } from "drizzle-orm";

import {
  ACTIVE_RUN_STATUSES,
  HANDLE_PATTERN,
  type ArchiveChannelResponse,
  type MessageDto,
  type UnarchiveChannelResponse,
} from "@pier/shared/protocol";

import { requireOwner } from "../auth/permissions.ts";
import type { Actor } from "../auth/tokens.ts";
import type { DbTx } from "../db/client.ts";
import { lockChannelArchive, lockConversationsInOrder } from "../db/locks.ts";
import { conversations, runs, wakes } from "../db/schema.ts";
import { ConversationNotFoundError, InvalidRequestError } from "../errors.ts";
import { isUuid } from "../ids.ts";
import { endRun, type EndedRun } from "../runs/runLifecycle.ts";
import { cancelRunningPanelsOfArchivedChannel } from "../panels/discussTransaction.ts";
import type { StoppedPanelRun } from "../panels/settlePanel.ts";
import { isRootOfConversation, root, visibleTo } from "./access.ts";
import { recordChannelChange } from "./channelAdmin.ts";
import { CHANNEL_NAME_RULE, claimChannelName, lockChannelNames } from "./channelNames.ts";

export interface ArchivedChannelResult {
  readonly channel: ArchiveChannelResponse["channel"];
  /** Active Runs in the channel or its threads fenced by this archive; their daemons are to stop them after commit. */
  readonly endedRuns: readonly EndedRun[];
  /** In-flight `discuss` panel runs in the channel or its threads canceled by this archive; stopped after commit. */
  readonly stoppedPanelRuns?: readonly StoppedPanelRun[] | undefined;
  /** The `archived #name` event written in the channel; undefined when the channel was already archived. */
  readonly event?: MessageDto | undefined;
}

export interface UnarchivedChannelResult {
  readonly channel: UnarchiveChannelResponse["channel"];
  /** The `unarchived #name` event written in the channel; undefined when the channel was already open. */
  readonly event?: MessageDto | undefined;
}

const bare = (name: string): string => name.trim().replace(/^#/, "");

/**
 * Archives the visible public or private channel `id` (UUID).
 *
 * Lock order:
 *   L0 `lockChannelArchive(channelId)` (exclusive, serializes with `startRun` / `deliverInto`)
 *   L1 `runs FOR UPDATE` in ascending `runs.id` order (`endRun`)
 *   L3 `wakes FOR UPDATE` in ascending `wakes.id` order (cancel pending wakes)
 *   L5 `lockConversationsInOrder([channelId])` (serializes with messages, threads, renames, Task projections)
 *   L6 `conversations FOR NO KEY UPDATE` (re-reads latest name and updates `archived_at` without conflicting
 *      with foreign-key `KEY SHARE` locks held by concurrent thread inserts before L5)
 *
 * Never acquires `lockChannelNames`, so a concurrent `renameChannel` by an admin agent Run inside this
 * channel (`runs FOR SHARE` -> `channel-names` -> `conv:<id>`) cannot deadlock with it.
 */
export async function archiveChannel(
  tx: DbTx,
  caller: Pick<Actor, "id" | "kind" | "role">,
  id: string,
  now = new Date(),
  hooks?: {
    /** Test hook invoked after acquiring L0 and fencing Runs/wakes, before acquiring L5. */
    readonly beforeConversationLock?: (() => Promise<void>) | undefined;
    /** Test hook invoked after acquiring L5 and updating `archived_at`, before returning to commit. */
    readonly beforeCommit?: (() => Promise<void>) | undefined;
  },
): Promise<ArchivedChannelResult> {
  requireOwner(caller);
  if (!isUuid(id)) throw new ConversationNotFoundError(id);
  const channelId = id.toLowerCase();

  await lockChannelArchive(tx, channelId);

  const [channel] = await tx
    .select({
      id: conversations.id,
      kind: conversations.kind,
      name: conversations.name,
      archivedAt: conversations.archivedAt,
    })
    .from(conversations)
    .innerJoin(root, isRootOfConversation)
    .where(and(eq(conversations.id, channelId), inArray(conversations.kind, ["channel", "private"]), visibleTo(caller.id)));
  if (channel === undefined || channel.name === null) throw new ConversationNotFoundError(id);
  if (channel.archivedAt !== null) {
    return {
      channel: {
        id: channel.id,
        name: channel.name,
        private: channel.kind === "private",
        archived_at: channel.archivedAt.toISOString(),
      },
      endedRuns: [],
    };
  }

  const inChannelOrThreads = tx
    .select({ id: conversations.id })
    .from(conversations)
    .where(or(eq(conversations.id, channelId), and(eq(conversations.kind, "thread"), eq(conversations.parentConversationId, channelId))));

  // L1: fence active Runs in the channel and its threads in deterministic id order, and drop failed turns' retries.
  const activeRuns = await tx
    .select({ id: runs.id })
    .from(runs)
    .where(and(inArray(runs.targetConversationId, inChannelOrThreads), inArray(runs.status, ACTIVE_RUN_STATUSES)))
    .orderBy(asc(runs.id))
    .for("update");
  const endedRuns: EndedRun[] = [];
  for (const run of activeRuns) {
    const ended = await endRun(tx, run.id, "fenced", now);
    if (ended !== undefined) endedRuns.push(ended);
  }
  await tx
    .update(runs)
    .set({ retryThrough: null })
    .where(and(inArray(runs.targetConversationId, inChannelOrThreads), isNotNull(runs.retryThrough)));

  // L3: cancel all pending wakes (including already-due ones that have not fired yet) in the channel and its threads.
  const pendingWakes = await tx
    .select({ id: wakes.id })
    .from(wakes)
    .where(and(inArray(wakes.conversationId, inChannelOrThreads), isNull(wakes.firedAt), isNull(wakes.canceledAt)))
    .orderBy(asc(wakes.id))
    .for("update");
  if (pendingWakes.length > 0) {
    await tx
      .update(wakes)
      .set({ canceledAt: now, canceledBy: caller.id })
      .where(
        inArray(
          wakes.id,
          pendingWakes.map((wake) => wake.id),
        ),
      );
  }

  const stoppedPanelRuns = await cancelRunningPanelsOfArchivedChannel(tx, channelId, now);

  await hooks?.beforeConversationLock?.();

  // L5 -> L6: serialize with channel writes, renames, thread writes, and Task projections.
  await lockConversationsInOrder(tx, [channelId]);
  const [locked] = await tx
    .select({
      id: conversations.id,
      kind: conversations.kind,
      name: conversations.name,
      archivedAt: conversations.archivedAt,
    })
    .from(conversations)
    .where(eq(conversations.id, channelId))
    .for("no key update");
  if (locked === undefined || locked.name === null) throw new ConversationNotFoundError(id);
  if (locked.archivedAt !== null) {
    return {
      channel: {
        id: locked.id,
        name: locked.name,
        private: locked.kind === "private",
        archived_at: locked.archivedAt.toISOString(),
      },
      endedRuns,
      ...(stoppedPanelRuns.length === 0 ? {} : { stoppedPanelRuns }),
    };
  }

  await tx.update(conversations).set({ archivedAt: now }).where(eq(conversations.id, channelId));
  // Sweep any `discuss` panel that committed before `L5` without blocking on one already inside `trySettlePanel`.
  const lateStopped = await cancelRunningPanelsOfArchivedChannel(tx, channelId, now, { skipLocked: true });
  if (lateStopped.length > 0) stoppedPanelRuns.push(...lateStopped);
  const event = await recordChannelChange(tx, caller, channelId, `archived #${locked.name}`, 0);
  await hooks?.beforeCommit?.();

  return {
    channel: {
      id: locked.id,
      name: locked.name,
      private: locked.kind === "private",
      archived_at: now.toISOString(),
    },
    endedRuns,
    ...(stoppedPanelRuns.length === 0 ? {} : { stoppedPanelRuns }),
    event,
  };
}

/**
 * Restores an archived channel (`id` is its UUID).
 *
 * Takes `lockChannelNames` (L4) -> `lockConversationsInOrder([channelId])` (L5) -> `conversations FOR NO KEY UPDATE` (L6),
 * the same order as `renameChannel`. Checks that the target name (existing or replacement `options.name`) is free
 * among open channels, drops any `former_names` claimed by another open channel while archived, and clears
 * `archived_at`.
 */
export async function unarchiveChannel(
  tx: DbTx,
  caller: Pick<Actor, "id" | "kind" | "role">,
  id: string,
  options: { readonly name?: string | undefined } = {},
): Promise<UnarchivedChannelResult> {
  requireOwner(caller);
  if (!isUuid(id)) throw new ConversationNotFoundError(id);
  const channelId = id.toLowerCase();

  const requestedName = options.name === undefined ? undefined : bare(options.name);
  if (requestedName !== undefined && !HANDLE_PATTERN.test(requestedName)) {
    throw new InvalidRequestError(`"${requestedName}" is not a valid channel name. ${CHANNEL_NAME_RULE}`);
  }

  await lockChannelNames(tx);

  const [channel] = await tx
    .select({
      id: conversations.id,
      kind: conversations.kind,
      name: conversations.name,
      formerNames: conversations.formerNames,
      archivedAt: conversations.archivedAt,
    })
    .from(conversations)
    .innerJoin(root, isRootOfConversation)
    .where(and(eq(conversations.id, channelId), inArray(conversations.kind, ["channel", "private"]), visibleTo(caller.id)));
  if (channel === undefined || channel.name === null) throw new ConversationNotFoundError(id);

  if (channel.archivedAt === null) {
    if (requestedName !== undefined && requestedName !== channel.name) {
      throw new InvalidRequestError(`#${channel.name} is already open. Rename it instead of unarchiving with a new name.`);
    }
    return {
      channel: {
        id: channel.id,
        name: channel.name,
        private: channel.kind === "private",
        former_names: channel.formerNames,
        archived_at: null,
      },
    };
  }

  const targetName = requestedName ?? channel.name;
  await claimChannelName(tx, targetName, { except: channelId, viewerId: caller.id });

  // Keep every former name (and the old name when renamed during unarchive) that no open channel has claimed meanwhile.
  const candidateFormerNames = [
    ...new Set(
      [...channel.formerNames, ...(targetName !== channel.name ? [channel.name] : [])].filter(
        (former) => former !== targetName,
      ),
    ),
  ];
  const keptFormerNames = await unclaimedNames(tx, candidateFormerNames, channelId);

  await lockConversationsInOrder(tx, [channelId]);
  const [locked] = await tx
    .select({
      id: conversations.id,
      kind: conversations.kind,
      name: conversations.name,
      formerNames: conversations.formerNames,
      archivedAt: conversations.archivedAt,
    })
    .from(conversations)
    .where(eq(conversations.id, channelId))
    .for("no key update");
  if (locked === undefined || locked.name === null) throw new ConversationNotFoundError(id);
  if (locked.archivedAt === null) {
    return {
      channel: {
        id: locked.id,
        name: locked.name,
        private: locked.kind === "private",
        former_names: locked.formerNames,
        archived_at: null,
      },
    };
  }

  await tx
    .update(conversations)
    .set({ archivedAt: null, name: targetName, formerNames: keptFormerNames })
    .where(eq(conversations.id, channelId));
  const note = targetName === locked.name ? `unarchived #${targetName}` : `unarchived #${locked.name} as #${targetName}`;
  const event = await recordChannelChange(tx, caller, channelId, note, 0);

  return {
    channel: {
      id: locked.id,
      name: targetName,
      private: locked.kind === "private",
      former_names: keptFormerNames,
      archived_at: null,
    },
    event,
  };
}

/** Filters `candidates` to those neither used as `name` nor listed in `former_names` by any other open channel. */
async function unclaimedNames(tx: DbTx, candidates: readonly string[], exceptId: string): Promise<string[]> {
  if (candidates.length === 0) return [];
  const otherOpen = await tx
    .select({ name: conversations.name, formerNames: conversations.formerNames })
    .from(conversations)
    .where(
      and(
        inArray(conversations.kind, ["channel", "private"]),
        isNull(conversations.archivedAt),
        ne(conversations.id, exceptId),
        or(
          inArray(conversations.name, [...candidates]),
          sql`${conversations.formerNames} && ARRAY[${sql.join(candidates.map((name) => sql`${name}`), sql`, `)}]::text[]`,
        ),
      ),
    );
  const taken = new Set<string>();
  for (const row of otherOpen) {
    if (row.name !== null) taken.add(row.name);
    for (const former of row.formerNames) taken.add(former);
  }
  return candidates.filter((candidate) => !taken.has(candidate));
}
