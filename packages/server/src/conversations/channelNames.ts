/**
 * A channel's names: the one it has, and those it had before it was renamed (docs/DESIGN.md §4.1). While the
 * channel is open, `#old` and `#old:12` still name it, so what was written with the old name keeps working, and no
 * other channel may take an old name meanwhile: `#old:12` would quietly name another channel's message otherwise.
 * Archiving a channel gives all its names back.
 *
 * Who renames: owners (`PATCH /api/channels/:name`, `pier channels rename`, Rename in the web channel details), the
 * same permission as creating channels, managing members and binding a guide; admin agents too, for channels they
 * can see (§4.5 item 6). The old name is appended to `conversations.former_names`. While the channel is not archived,
 * an old name resolves to the same conversation id everywhere: reading, sending, `pier watch`, `pier wake`, Task and
 * Doc Homes, the member and guide endpoints, and placing new agents in `#general` by default. The returned `target`
 * is always the new name (the receipt of `pier send` still echoes the target the caller wrote). A name any unarchived
 * channel has or had cannot be taken by another channel through creation or rename; the error names the current name
 * only to those who can see that channel, and everyone else is only told the name is taken. A channel may rename back
 * to one of its own old names. Old names of a private channel resolve only for its members; others get the same
 * answer as for a channel that does not exist.
 *
 * Locks: name checks and writes happen under the transaction-level advisory lock `channel-names`, which channel
 * creation also takes; a rename then takes the conversation lock before updating the channel row and appending the
 * event, in the same order as an ordinary message, so the two cannot wait on each other.
 *
 * The same transaction appends an `event` "`renamed #a to #b`" (sent by the renamer; `metadata` holds `renamed_from`
 * and `renamed_to`). It counts as unread, does not trip the Freshness Gate, mentions nobody, and wakes no agent, not
 * even one watching the channel. Since old names keep resolving, old names in agent memory, Docs and guides and the
 * seen-cursors of running Runs stay valid; an agent sees the event among its unread the next time something else
 * wakes it. The web page receives `channel:renamed` (web/webHub.ts), sent only to those who can see the channel; it
 * refetches the channel list, replaces the old name in the address, and moves drafts stored under the old name
 * (including the idempotency key of a send in progress) to the new one. When both names have a draft, neither is
 * overwritten and the old one stays under the old address.
 */

import { and, eq, ne, sql } from "drizzle-orm";

import { HANDLE_PATTERN, type MessageDto } from "@pier/shared/protocol";

import { requireOwnerOrAdminAgent } from "../auth/permissions.ts";
import type { Actor } from "../auth/tokens.ts";
import type { DbTx } from "../db/client.ts";
import { lockConversationsInOrder } from "../db/locks.ts";
import { actors, conversations } from "../db/schema.ts";
import { InvalidRequestError } from "../errors.ts";
import { appendMessage } from "../messages/appendMessage.ts";
import { toMessageDto } from "../messages/queries.ts";
import { channelNamed, isRootOfConversation, root, visibleTo } from "./access.ts";
import { holdCaller } from "./channelAdmin.ts";

export const CHANNEL_NAME_RULE = 'Use 1 to 32 lower-case letters, digits, "-" or "_", starting with a letter or digit.';

/** What the rename event carries besides its words. */
const RENAMED_FROM = "renamed_from";
const RENAMED_TO = "renamed_to";

/**
 * Serializes deciding who has which name: creating and renaming channels take it before they look, so two of them
 * cannot give one name to two channels. Held until the transaction ends.
 */
export async function lockChannelNames(tx: DbTx): Promise<void> {
  await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended('channel-names', 0))`);
}

/**
 * Refuses `name` when an open channel other than `except` has it now or had it. The refusal names that channel only
 * to whom may see it (`viewerId`; none: the server's own admin commands, run by whoever runs the server).
 * Call with `lockChannelNames` held.
 */
export async function claimChannelName(
  tx: DbTx,
  name: string,
  options: { readonly except?: string; readonly viewerId?: string } = {},
): Promise<void> {
  const [holder] = await tx
    .select({
      id: conversations.id,
      name: conversations.name,
      visible: options.viewerId === undefined ? sql<boolean>`true` : sql<boolean>`${visibleTo(options.viewerId)}`,
    })
    .from(conversations)
    .innerJoin(root, isRootOfConversation)
    .where(and(channelNamed(name), options.except === undefined ? undefined : ne(conversations.id, options.except)));
  if (holder === undefined) return;
  if (holder.name === name) throw new InvalidRequestError(`#${name} already exists.`);
  if (!holder.visible) throw new InvalidRequestError(`The name #${name} is taken. Pick another.`);
  throw new InvalidRequestError(
    `#${name} is a former name of #${holder.name ?? "?"}, and still names it there. Pick another, or rename #${holder.name ?? "?"} back to #${name}.`,
  );
}

export interface RenamedChannel {
  readonly name: string;
  readonly private: boolean;
  readonly former_names: readonly string[];
  /** The event that records it in the channel, for the caller to announce. */
  readonly event: MessageDto;
}

/**
 * Renames the open channel `channel` (its name now, or one it had) to `name`, and records it there: an event from
 * whoever renamed it, which counts as unread like other news but wakes nobody (an event in a channel never does).
 * Its old name joins its former names, so it still names the channel; renamed back to a former name, that name is
 * its own again.
 */
export async function renameChannel(
  tx: DbTx,
  renamer: Pick<Actor, "id" | "kind" | "role" | "run">,
  options: { readonly channel: string; readonly name: string },
): Promise<RenamedChannel> {
  requireOwnerOrAdminAgent(renamer);
  await holdCaller(tx, renamer);
  const name = bare(options.name);
  if (!HANDLE_PATTERN.test(name)) throw new InvalidRequestError(`"${name}" is not a valid channel name. ${CHANNEL_NAME_RULE}`);
  await lockChannelNames(tx);

  const asked = bare(options.channel);
  const [channel] = await tx
    .select({ id: conversations.id, name: conversations.name, kind: conversations.kind, formerNames: conversations.formerNames })
    .from(conversations)
    .innerJoin(root, isRootOfConversation)
    .where(and(channelNamed(asked), visibleTo(renamer.id)));
  if (channel === undefined || channel.name === null) throw new InvalidRequestError(`No channel named #${asked}.`);
  if (channel.name === name) throw new InvalidRequestError(`#${name} is already called that.`);
  await claimChannelName(tx, name, { except: channel.id, viewerId: renamer.id });

  // The conversation's lock before its row, as every message written there takes them. Re-read under the lock so
  // an archive that committed while waiting for it rejects the rename cleanly.
  await lockConversationsInOrder(tx, [channel.id]);
  const [locked] = await tx
    .select({ name: conversations.name, kind: conversations.kind, formerNames: conversations.formerNames, archivedAt: conversations.archivedAt })
    .from(conversations)
    .where(eq(conversations.id, channel.id))
    .for("no key update");
  if (locked === undefined || locked.name === null || locked.archivedAt !== null) {
    throw new InvalidRequestError(`No channel named #${asked}.`);
  }
  const formerNames = [...locked.formerNames.filter((former) => former !== name && former !== locked.name), locked.name];
  await tx.update(conversations).set({ name, formerNames }).where(eq(conversations.id, channel.id));
  const stored = await appendMessage(tx, {
    conversationId: channel.id,
    senderId: renamer.id,
    kind: "event",
    content: `renamed #${locked.name} to #${name}`,
    metadata: { [RENAMED_FROM]: locked.name, [RENAMED_TO]: name },
    wakeDepth: 0,
    countsUnread: true,
    breaksFreshness: false,
  });
  const [sender] = await tx.select({ handle: actors.handle }).from(actors).where(eq(actors.id, renamer.id));
  return {
    name,
    private: locked.kind === "private",
    former_names: formerNames,
    event: toMessageDto({ ...stored, senderHandle: sender?.handle ?? "" }),
  };
}

const bare = (name: string): string => name.trim().replace(/^#/, "");
