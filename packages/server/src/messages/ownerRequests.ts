/**
 * An admin agent asks the owner to approve something in a message, without a Task (T-1027, shared protocol/requests.ts).
 *
 * The request is a `chat` of the agent's in a thread under a channel, or in its direct conversation with the owner,
 * that the server writes: the values it fixes now (`prepareAction`, as for a Task's `waiting_action`), then the agent's
 * "Why". Its metadata keeps them under `waiting_action`, the buttons under `waiting_options`, and whom it asks under
 * `request_for`; nobody else can write these keys, so only such a message is a request. The owner's decision is an
 * `event` under it in the same conversation (`request_decision`), mentioning the agent, which wakes it (runs/wake.ts).
 *
 * It waits until a decision names it, or the same agent asks again in the same conversation, as a Task's question waits
 * until it is answered or asked again: until then the owner owes it an answer, on record with it (obligations/). So:
 * - asking again with the same values and the same why, while it waits, returns it and sends nothing new;
 * - asking again about the same thing (the same new agent) with other values takes its place: it can no longer be
 *   approved, and says so;
 * - asking about something else while it waits is refused: decide that one first, or ask in another thread;
 * - asking after a decision is a new request.
 *
 * Asking and deciding both hold the conversation's lock, and the thread's channel's, as sending does
 * (`lockConversationsInOrder`), and check what they rely on only once they hold it: so a decision and a request asked
 * again never both win, nor do two decisions. Deciding takes the handles' lock first when it makes an agent, as a
 * Task's decision does. What is done is done by `carryOut` in a savepoint against the values shown, as for a Task; it is
 * not done when the agent that asked is no admin any more, is archived, or no longer sees the conversation.
 */

import { and, asc, desc, eq, sql } from "drizzle-orm";

import {
  MESSAGE_REQUEST_KINDS,
  type AskOwnerBody,
  type MessageDto,
  type MessageRequestKind,
  type TaskDecision,
} from "@pier/shared/protocol";

import { lockActorHandles } from "../actors/handles.ts";
import { humanOwnerRows, isAdminAgent, requireOwner } from "../auth/permissions.ts";
import type { Actor } from "../auth/tokens.ts";
import {
  assertNotArchived,
  ensureDirectConversation,
  ensureThread,
  findConversation,
  isRootOfConversation,
  parseTarget,
  root,
  visibleTo,
  type VisibleConversation,
} from "../conversations/access.ts";
import { follow } from "../conversations/readState.ts";
import type { DbTx } from "../db/client.ts";
import { lockConversationsInOrder } from "../db/locks.ts";
import { actors, conversationMembers, conversations, messages } from "../db/schema.ts";
import { putDocChangesUnder } from "../docs/docChanges.ts";
import { ConversationArchivedError, ConversationNotFoundError, ForbiddenError, InvalidRequestError, RequestNotFoundError, TaskConflictError } from "../errors.ts";
import { clearSomedayAfterDecision } from "../inbox/later.ts";
import { enqueueRequestPush } from "../push/queue.ts";
import { holdRunLive, wakeDepthOf } from "../runs/liveRun.ts";
import { carryOut, decidesHandles, heldActionOf, prepareAction, sameHeldAction, WAITING_ACTION_KEY, type CarriedOut, type HeldAction } from "../tasks/waitingAction.ts";
import { WAITING_OPTIONS_KEY } from "../tasks/waitingOptions.ts";
import { appendMessage } from "./appendMessage.ts";
import { selectMessages, toMessageDto, type MessageRow } from "./queries.ts";
import { isRequest, REQUEST_DECISION_KEY, REQUEST_FOR_KEY, requestDtoOf } from "./requestStanding.ts";
import { refuseIfUnseen, type SeenCursor } from "./sendMessage.ts";

const isMessageRequestKind = (kind: string): kind is MessageRequestKind => (MESSAGE_REQUEST_KINDS as readonly string[]).includes(kind);

const WHERE_TO_ASK =
  "Ask in a thread of a channel (such as '#general:12') or in your direct conversation with the owner (such as '@ada'); in a Task, ask with --task T-n.";

/** The conversation a request may be asked in, resolved and refused as the target names it. */
async function conversationToAskIn(tx: DbTx, sender: Actor, targetText: string): Promise<VisibleConversation> {
  const target = parseTarget(targetText);
  if (target.type === "thread" && target.handle !== undefined) throw new InvalidRequestError(`${targetText} is a thread of a direct conversation, which is read-only. ${WHERE_TO_ASK}`);
  if (target.type !== "thread" && target.type !== "dm" && target.type !== "id") throw new InvalidRequestError(`${targetText} is not where a request is asked. ${WHERE_TO_ASK}`);
  if (target.type === "dm") await ensureDirectConversation(tx, sender.id, target.handle);
  // A thread exists from its first reply: the request may be it.
  if (target.type === "thread") await ensureThread(tx, sender.id, target);
  const conversation = await findConversation(tx, sender.id, target);
  if (conversation === undefined) throw new ConversationNotFoundError(targetText);
  if (conversation.archivedAt !== null) throw new ConversationArchivedError(targetText);
  // By its id too: a thread of a direct conversation, a Task's or a Doc's conversation, or a channel itself, is no place for it.
  const inChannelThread = conversation.kind === "thread" && (conversation.rootKind === "channel" || conversation.rootKind === "private");
  if (!inChannelThread && conversation.kind !== "dm") throw new InvalidRequestError(`${targetText} is not where a request is asked. ${WHERE_TO_ASK}`);
  return conversation;
}

/** The owner a request in this conversation asks: the other of a direct conversation, else the first owner who sees it. */
async function ownerToAsk(tx: DbTx, sender: Actor, conversation: VisibleConversation, targetText: string): Promise<string> {
  const owners = await tx
    .select({ id: actors.id })
    .from(actors)
    .innerJoin(conversations, eq(conversations.id, conversation.id))
    .innerJoin(root, isRootOfConversation)
    .where(and(humanOwnerRows, visibleTo(actors.id), sql`${actors.id} <> ${sender.id}`))
    // One who is in the channel first, should there be more than one owner.
    .orderBy(
      sql`EXISTS (SELECT 1 FROM ${conversationMembers} WHERE ${conversationMembers.conversationId} = ${root.id} AND ${conversationMembers.actorId} = ${actors.id}) DESC`,
      asc(actors.createdAt),
      asc(actors.id),
    );
  const owner = owners[0]?.id;
  if (owner === undefined) {
    throw new InvalidRequestError(
      conversation.kind === "dm" ? `${targetText} is not a direct conversation with the owner. ${WHERE_TO_ASK}` : `The owner does not see ${targetText}, so cannot approve it there. ${WHERE_TO_ASK}`,
    );
  }
  return owner;
}

/** The newest request its asker made in a conversation, and whether it still waits. */
async function newestRequestOf(tx: DbTx, senderId: string, conversationId: string) {
  const [newest] = await selectMessages(tx)
    .where(and(eq(messages.conversationId, conversationId), eq(messages.senderId, senderId), isRequest))
    .orderBy(desc(messages.convSeq))
    .limit(1);
  return newest;
}

const headlineOf = (content: string): string => (content.split("\n", 1)[0] ?? "").replace(/:$/, "");

/** What one request is about: asking about it again with other values takes the earlier one's place. */
const subjectOf = (held: HeldAction): string => (held.kind === "create_agent" ? `create_agent:${held.handle}` : held.kind);

export interface Asked {
  readonly message: MessageDto;
  readonly replayed: boolean;
  /** As `sendMessage` has it: the Docs the Run was `editing` are now under the request. */
  readonly editingChanged?: true;
}

/**
 * Asks the owner, in a thread of a channel or the agent's direct conversation with them. As sending a message does: only
 * while the asking Run is live, and past the Freshness Gate. The values are fixed and checked as for a Task's request.
 */
export async function askOwner(tx: DbTx, sender: Actor, targetText: string, body: AskOwnerBody, seen: SeenCursor | undefined): Promise<Asked> {
  if (sender.kind !== "agent") throw new ForbiddenError("Only an agent asks the owner this way. The owner does it on the Manage page.");
  if (!isMessageRequestKind(body.action.kind)) throw new InvalidRequestError(`${body.action.kind} is asked from a Task: --task T-n.`);
  // A Run that is ended while this transaction is open waits for it; one that has already ended writes nothing.
  const run = sender.run === undefined ? undefined : await holdRunLive(tx, sender.run.id);
  const conversation = await conversationToAskIn(tx, sender, targetText);
  // From here until commit nobody else asks, decides or writes here, nor archives it or the thread's channel.
  await lockConversationsInOrder(tx, [conversation.id, ...(conversation.kind === "thread" ? [conversation.rootId] : [])]);
  await assertNotArchived(tx, conversation, targetText);
  await refuseIfUnseen(tx, sender.id, conversation.id, seen);
  const owner = await ownerToAsk(tx, sender, conversation, targetText);
  const prepared = await prepareAction(tx, sender, body.action);
  const content = `${prepared.note}${body.reason === undefined ? "" : `\n\nWhy: ${body.reason}`}`;

  const newest = await newestRequestOf(tx, sender.id, conversation.id);
  const waiting = newest === undefined ? undefined : requestDtoOf(newest)?.state === "open" ? newest : undefined;
  const earlier = waiting === undefined ? undefined : heldActionOf(waiting.metadata);
  if (waiting !== undefined && earlier !== undefined) {
    if (waiting.content === content && sameHeldAction(earlier, prepared.held)) return { message: toMessageDto(waiting), replayed: true };
    if (subjectOf(earlier) !== subjectOf(prepared.held)) {
      throw new TaskConflictError(
        `You already ask the owner here (${headlineOf(waiting.content)}, ${conversation.target}:${waiting.convSeq}). Wait for that decision, or ask in another thread.`,
      );
    }
  }
  const stored = await appendMessage(tx, {
    conversationId: conversation.id,
    senderId: sender.id,
    kind: "chat",
    content,
    mentions: [owner],
    metadata: { [WAITING_ACTION_KEY]: prepared.held, [WAITING_OPTIONS_KEY]: prepared.options, [REQUEST_FOR_KEY]: owner },
    idempotencyKey: null,
    countsUnread: true,
    breaksFreshness: true,
    wakeDepth: wakeDepthOf(sender, run),
  });
  if (conversation.kind === "thread") await follow(tx, [sender.id, owner], conversation.id);
  await enqueueRequestPush(tx, stored, owner, waiting?.id ?? null);
  const said = sender.run !== undefined && run !== undefined && (await putDocChangesUnder(tx, { ...run, id: sender.run.id }, stored));
  return { message: await requestMessage(tx, stored.id), replayed: false, ...(said ? { editingChanged: true as const } : {}) };
}

async function requestMessage(tx: DbTx, id: string): Promise<MessageDto> {
  const [row] = await selectMessages(tx).where(eq(messages.id, id));
  if (row === undefined) throw new Error("A request went missing");
  return toMessageDto(row);
}

export interface RequestDecided {
  readonly request: MessageDto;
  readonly decision: MessageDto;
  readonly carriedOut?: CarriedOut | undefined;
}

/**
 * The owner approves or declines a request in a message: the one named, while it still waits. Approving does what it
 * holds, in a savepoint, unless the agent that asked may no longer ask it; either way the decision is said under it.
 */
export async function decideRequest(
  tx: DbTx,
  actor: Actor,
  requestId: string,
  decision: TaskDecision,
  body: { readonly note?: string | undefined },
  context: { readonly now?: Date | undefined } = {},
): Promise<RequestDecided> {
  const verb = decision === "approved" ? "approve" : "decline";
  if (actor.kind !== "human") throw new ForbiddenError(`Only a person can ${verb}. Ask the one it waits for.`);
  requireOwner(actor, `Only the owner can ${verb} a request.`);
  const id = requestId.toLowerCase();
  // Only a request the server wrote, of a kind asked in messages: a Task's question is decided on its Task.
  const named = async () => {
    const [row] = await tx
      .select({ id: messages.id, conversationId: messages.conversationId, kind: conversations.kind, rootId: root.id, rootKind: root.kind, metadata: messages.metadata })
      .from(messages)
      .innerJoin(conversations, eq(conversations.id, messages.conversationId))
      .innerJoin(root, isRootOfConversation)
      .where(and(eq(messages.id, id), isRequest, visibleTo(actor.id)));
    const held = heldActionOf(row?.metadata);
    const placed = row !== undefined && (row.kind === "dm" || (row.kind === "thread" && (row.rootKind === "channel" || row.rootKind === "private")));
    if (row === undefined || held === undefined || !placed || !isMessageRequestKind(held.kind)) throw new RequestNotFoundError(requestId);
    return { ...row, held };
  };
  const first = await named();
  // Making an agent decides who has which handle: its lock before any other (actors/handles.ts).
  if (decision === "approved" && decidesHandles(first)) await lockActorHandles(tx);
  await lockConversationsInOrder(tx, [first.conversationId, ...(first.kind === "thread" ? [first.rootId] : [])]);
  await assertNotArchived(tx, { id: first.conversationId, kind: first.kind, rootId: first.rootId }, requestId);
  // Under the lock: what it says now, and whether it still waits.
  await named();
  const [request] = await selectMessages(tx).where(eq(messages.id, id));
  const standing = request === undefined ? undefined : requestDtoOf(request);
  if (request === undefined || standing === undefined) throw new RequestNotFoundError(requestId);
  if (standing.state !== "open") {
    throw new TaskConflictError(
      standing.state === "superseded"
        ? `@${request.senderHandle} has asked again since the request you ${verb}d: decide on the newer one.`
        : `That request was ${standing.state} already, by @${standing.decided_by ?? "the owner"}.`,
    );
  }

  const carriedOut = decision === "approved" ? await doIt(tx, actor, request, first.held, context.now ?? new Date()) : undefined;
  const why = body.note === undefined ? "" : ` (${decision === "approved" ? "note" : "reason"}: ${body.note})`;
  const outcome = carriedOut === undefined ? "" : `\n\n${carriedOut.done ? "Done" : "Not done"}: ${carriedOut.said}`;
  const stored = await appendMessage(tx, {
    conversationId: request.conversationId,
    senderId: actor.id,
    kind: "event",
    content: `${decision} @${request.senderHandle}'s request: ${headlineOf(request.content)}${why}${outcome}`,
    mentions: [request.senderId],
    metadata: { [REQUEST_DECISION_KEY]: { request_id: request.id, decision, ...(carriedOut === undefined ? {} : { done: carriedOut.done }) } },
    idempotencyKey: null,
    countsUnread: true,
    breaksFreshness: true,
    wakeDepth: 0,
  });
  await clearSomedayAfterDecision(tx, actor.id, request.conversationId);
  return { request: await requestMessage(tx, request.id), decision: toMessageDto({ ...stored, senderHandle: actor.handle }), carriedOut };
}

/** Does what was asked, unless the agent that asked is no admin any more, is archived, or no longer sees where it asked. */
async function doIt(tx: DbTx, actor: Actor, request: MessageRow, held: HeldAction, now: Date): Promise<CarriedOut> {
  const [asker] = await tx
    .select({ handle: actors.handle, kind: actors.kind, role: actors.role, archivedAt: actors.archivedAt })
    .from(actors)
    .innerJoin(conversations, eq(conversations.id, request.conversationId))
    .innerJoin(root, isRootOfConversation)
    .where(and(eq(actors.id, request.senderId), visibleTo(actors.id)));
  const whom = `@${request.senderHandle}`;
  if (asker === undefined) return { done: false, said: `${whom} no longer sees this conversation, so nothing was done.` };
  if (asker.archivedAt !== null) return { done: false, said: `${whom} is archived, so nothing was done.` };
  if (!isAdminAgent(asker)) return { done: false, said: `${whom} is no admin any more, so nothing was done.` };
  return carryOut(tx, held, { eventId: request.id, askedBy: asker.handle, approvedBy: actor, pausesRunners: false, now });
}
