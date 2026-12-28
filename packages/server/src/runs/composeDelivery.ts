/**
 * Turns the messages that need an agent in one conversation into the text its
 * runtime is given (docs/SESSION_MEMORY_CACHE.md, constraint 3).
 *
 * The text states facts and nothing else: who wrote what, where, and how much
 * more is unread. Message text is written by other parties, so it is quoted
 * with a gutter and cannot close the block it sits in.
 */

import { and, asc, desc, eq, gt, gte, inArray, lt, lte, ne, notInArray, or, sql, type SQL } from "drizzle-orm";

import {
  describeStoredEvery,
  escapePierTags,
  estimateTokens,
  formatMessage,
  formatMinute,
  messageLabel,
  QUOTE_GUTTER,
  threadOf,
  type ActorKind,
  type ChannelGuideSnapshot,
  type ConversationKind,
  type DeliveredMessages,
  type ThreadOf,
} from "@pier/shared/protocol";

import { isRootOfConversation, root, targetFor, visibleTo } from "../conversations/access.ts";
import { guideGivenFor } from "../conversations/guides.ts";
import { standingBy } from "../conversations/attention.ts";
import type { DbPool } from "../db/client.ts";
import { actors, conversationMembers, conversations, messages, readStates, tasks, type PendingDelivery, type SessionStart } from "../db/schema.ts";
import { getInbox } from "../inbox/getInbox.ts";
import { BY_SERVER } from "../messages/byServer.ts";
import { callsOn, firstOwedIn, hopFor, isNoSpentRecall, isOwedTo, owesInSql, questionsOwedIn, taskWorkable } from "../obligations/owed.ts";
import { isPrResultEvent } from "../tasks/prWatch.ts";
import { ownWakesStillToCome } from "../wakes/wakes.ts";
import { composeDocBlock } from "./docBlock.ts";
import { onFailedTurns, type TurnGivenUpOn } from "./failures.ts";
import { namedElsewhere } from "./namedElsewhere.ts";
import { answeredInPassing, askedLines, composeTaskBlock } from "./taskBlock.ts";
import {
  BACKGROUND_END_KEY,
  isOwnEveryWake,
  isOwnWake,
  isWorkroomOfTaskAsking,
  isWorkroomOfTaskOf,
  isWatchedTopic,
  PASSED_REPLY_KEY,
  readStateOf,
  taskWakeDepthLimit,
  wakesAssignee,
  type Retry,
} from "./wake.ts";

/**
 * A message longer than this, in estimated tokens, is not shown; the agent is told where to read it.
 * Tokens, like the limit on MEMORY.md, so a message in Chinese is held to the same share as one in English.
 */
export const MAX_INLINE_MESSAGE_TOKENS = 4_000;
/** All the message text one delivery may carry, in estimated tokens. */
export const MAX_INLINE_DELIVERY_TOKENS = 8_000;
/** How many replies an agent is shown of a thread it joins. */
export const THREAD_JOIN_REPLIES = 6;

const MAX_MESSAGES_SCANNED = 200;
const MAX_UNREAD_ELSEWHERE_LISTED = 10;

export interface DeliveryOptions {
  readonly wakeDepthLimit: number;
  /** The Run's turn in flight was already given this conversation up to here. */
  readonly alreadyPending?: number | undefined;
  /**
   * The first delivery of a Run also says what is unread elsewhere, and how the
   * Task or the Doc stands whose conversation this is.
   */
  readonly firstOfRun: boolean;
  /**
   * How the runtime session of a Run that starts with this delivery begins. A session that does not continue one
   * spoken to here before knows nothing said in a thread, however far the agent has read it: it is shown the
   * thread's latest replies with what woke it. Unset for a delivery into a Run that is already there.
   */
  readonly sessionStart?: SessionStart | undefined;
  /**
   * A turn here failed before it finished and is to be done again: what it was given is given again, whatever
   * the agent read meanwhile, with a word on why. Ignored once the Run's turn in flight has been given that far.
   */
  readonly retry?: Retry | undefined;
  readonly givenUp?: TurnGivenUpOn | undefined; // The turn here Pier gave up on: a new session is told of it.
  /** In the workroom of a Task the agent has: the messages elsewhere naming it that the turn in flight was listed already. */
  readonly namedPending?: readonly string[] | undefined;
}

export interface Delivery {
  /** What the delivery shows comes after this message. */
  readonly from: number;
  readonly text: string;
  readonly seen: DeliveredMessages[];
  readonly pending: PendingDelivery;
  /** The lowest `wake_depth` among the messages that caused this delivery and, when a turn is done again, the hop it failed at. */
  readonly wakeDepth: number;
  /** A person wrote at least one of the messages that caused this delivery. */
  readonly fromHuman: boolean;
  /** The messages that caused this delivery, oldest first: shown in it or not. For the record (wakeTraces.ts). */
  readonly causes: readonly string[];
  /** Of `causes`, the messages of this conversation: not the replies elsewhere that its events carried into a workroom. */
  readonly causesHere: readonly string[];
  /**
   * The guide of the channel the conversation belongs to, whole, or null. Not part of the text: the daemon decides
   * what each session is shown of it, by what that session has seen.
   */
  readonly guide: ChannelGuideSnapshot | null;
  /** The `conv_seq` of the event of the guide's version: how far a turn given it has seen the Doc's versions (runLifecycle.ts). */
  readonly guideThrough: number | null;
  /**
   * What caused it is only the agent's own wakes with a rule coming back, at least one, and it is no turn done
   * again: no one waits for an answer, and a new session can do what the wake says as well as the old one
   * (runLifecycle.ts, `resumeDecision`).
   */
  readonly onlyEveryWakes: boolean;
}

interface Row {
  readonly id: string;
  readonly convSeq: number;
  readonly senderHandle: string;
  readonly senderKind: ActorKind;
  /** Written by the server on its own (`messages/byServer.ts`). */
  readonly byServer: boolean;
  readonly kind: "chat" | "event" | "projection";
  readonly content: string;
  readonly createdAt: Date;
  readonly wakeDepth: number;
  readonly needs: boolean;
  /** The message names the agent. */
  readonly mentioned: boolean;
  /** What became of the Task's pull request (tasks/prWatch.ts). */
  readonly pullRequest: boolean;
  /** The event of a wake the agent set for itself. */
  readonly ownWake: boolean;
  /** Of those, the end of a process it started with `pier bg --wake`, and the return of one with a rule (`--every`). */
  readonly backgroundEnd: boolean;
  readonly everyWake: boolean;
  /** A person's new message in a channel the agent watches. */
  readonly watchedTopic: boolean;
  /** For the event that carries a person's reply in a thread into the workroom of the Task reporting there: the reply. */
  readonly passedReply: string | null;
}

const counted = (count: number, noun: string): string => `${count} ${count === 1 ? noun : `${noun}s`}`;

/** A message as the agent is shown it: a thread's replies numbered by `thread` (text.ts), or with `label` in place of its number. */
const shown = (row: Row, thread: ThreadOf, label?: string): string => {
  const text = formatMessage(
    {
    conv_seq: row.convSeq,
    sender_handle: row.senderHandle,
    ...(row.byServer ? { by_server: true as const } : {}),
    kind: row.kind,
    content: row.content,
      created_at: row.createdAt.toISOString(),
    },
    thread,
  );
  return escapePierTags(label === undefined ? text : text.replace(`[${messageLabel(row.convSeq, thread)}]`, label));
};

/**
 * The longest prefix of the rows whose text fits the delivery, never skipping one to fit a later one.
 * `spent` is what the delivery already carries.
 */
function prefixThatFits(rows: readonly Row[], spent = 0): Row[] {
  let total = spent;
  const fitting: Row[] = [];
  for (const row of rows) {
    const size = estimateTokens(row.content);
    total += size;
    if (size > MAX_INLINE_MESSAGE_TOKENS || total > MAX_INLINE_DELIVERY_TOKENS) break;
    fitting.push(row);
  }
  return fitting;
}

/** Messages with what a delivery needs to know of them; `needs` says whether each one brings the delivery: the agent owes a response to it. */
function selectRowsFor(db: DbPool, agentId: string, needs: SQL) {
  return db
    .select({
      id: messages.id,
      convSeq: messages.convSeq,
      senderHandle: actors.handle,
      senderKind: actors.kind,
      byServer: sql<boolean>`${messages.metadata} @> ${JSON.stringify(BY_SERVER)}::jsonb`,
      kind: messages.kind,
      content: messages.content,
      createdAt: messages.createdAt,
      wakeDepth: hopFor(agentId),
      needs: sql<boolean>`${needs}`,
      mentioned: sql<boolean>`${agentId} = ANY(${messages.mentions})`,
      ownWake: sql<boolean>`${isOwnWake(agentId)}`,
      pullRequest: sql<boolean>`${isPrResultEvent}`,
      backgroundEnd: sql<boolean>`${messages.metadata} ? ${sql.raw(`'${BACKGROUND_END_KEY}'`)}`,
      everyWake: sql<boolean>`${isOwnEveryWake(agentId)}`,
      watchedTopic: sql<boolean>`${isWatchedTopic(agentId)}`,
      passedReply: sql<string | null>`CASE WHEN ${messages.kind} = 'event' THEN ${messages.metadata} ->> ${PASSED_REPLY_KEY} END`,
    })
    .from(messages)
    .innerJoin(actors, eq(actors.id, messages.senderId))
    .innerJoin(conversations, eq(conversations.id, messages.conversationId));
}

/**
 * The delivery for what needs the agent in the conversation, or undefined when
 * nothing does. Reads only: the caller records `pending` on the Run.
 */
/**
 * Every message whose words `delivery` carries, or that caused it, by id: shown here or elsewhere (a thread's first
 * message, a Task's origin), pointed to, or named elsewhere. Each must still be there when it is handed over
 * (orchestrator.ts): a thread the owner deleted meanwhile takes its messages, and the words of the one it was under,
 * away (conversations/threadDelete.ts). Not the replies that events carried into a workroom from elsewhere long ago.
 */
export function carriedBy(delivery: Delivery): string[] {
  const { pending } = delivery;
  return [
    ...new Set([
      ...delivery.causesHere,
      ...delivery.seen.flatMap((place) => place.messages.map((message) => message.id)),
      ...(pending.shown ?? []).map((message) => message.id),
      ...(pending.announced ?? []).map((message) => message.id),
      ...(pending.named ?? []).map((message) => message.id),
    ]),
  ];
}

export async function composeDelivery(
  db: DbPool,
  agent: { readonly id: string; readonly handle: string },
  conversationId: string,
  options: DeliveryOptions,
): Promise<Delivery | undefined> {
  const [conversation] = await db
    .select({
      id: conversations.id,
      kind: conversations.kind,
      parentConversationId: conversations.parentConversationId,
      parentMessageId: conversations.parentMessageId,
      target: targetFor(agent.id),
      lastReadSeq: sql<number>`coalesce(${readStates.lastReadSeq}, 0)`.mapWith(Number),
      lastDeliveredSeq: sql<number>`coalesce(${readStates.lastDeliveredSeq}, 0)`.mapWith(Number),
      following: sql<boolean>`coalesce(${readStates.following}, false)`,
      ownTask: sql<boolean>`${isWorkroomOfTaskOf(agent.id)}`,
      asked: sql<boolean>`${isWorkroomOfTaskAsking(agent.id)}`,
      // The questions the Task whose workroom this is asks the agent, the oldest first, while each is owed an answer.
      questionSeqs: questionsOwedIn(agent.id, conversations.id),
      watches: sql<boolean>`EXISTS (SELECT 1 FROM ${conversationMembers} WHERE ${conversationMembers.conversationId} = ${conversations.id}
        AND ${conversationMembers.actorId} = ${agent.id} AND ${conversationMembers.watchFromSeq} IS NOT NULL)`,
      // The first message here the agent owes a response to and may be handed now (obligations/owed.ts).
      firstOwedSeq: firstOwedIn(agent.id, conversations.id, options.wakeDepthLimit),
    })
    .from(conversations)
    .innerJoin(root, isRootOfConversation)
    .leftJoin(readStates, readStateOf(agent.id))
    .where(and(eq(conversations.id, conversationId), visibleTo(agent.id)));
  if (conversation === undefined) return undefined;

  const retry =
    options.retry !== undefined && options.retry.through > Math.max(conversation.lastDeliveredSeq, options.alreadyPending ?? 0)
      ? options.retry
      : undefined;
  const given = Math.max(conversation.lastDeliveredSeq, options.alreadyPending ?? 0);
  // A turn done again starts where the failed one began: what the agent read during it, it read in a turn that never finished.
  const handled = Math.max(retry === undefined ? conversation.lastReadSeq : retry.from, given);
  // The first question the Task asks the agent that no turn here was given yet. Read in another session or not, it is
  // what this delivery is for, and comes with what was said before it since a turn here last left off, read
  // elsewhere or not: this session has not seen any of it.
  const questions = conversation.questionSeqs ?? [];
  const question = questions.find((seq) => seq > given);
  // What the agent owes a response to starts the delivery, however far it read here elsewhere, and if a turn was handed
  // the place without being shown it (obligations/settle.ts): only a turn shown it is done with it. Not what the turn
  // in flight was handed already: that it is shown, or given again once the turn ends.
  const firstOwed = conversation.firstOwedSeq === null ? Number.POSITIVE_INFINITY : Number(conversation.firstOwedSeq);
  const after = Math.max(
    Math.min(question === undefined ? handled : Math.max(retry === undefined ? 0 : Math.min(retry.from, question - 1), given), firstOwed - 1),
    options.alreadyPending ?? 0,
  );
  // In a direct conversation, a thread it takes part in, the workroom of a Task it has or of one that waits for
  // its answer, the agent gets everything. Elsewhere it gets the messages that name it, and is told how many others there are.
  const everything =
    conversation.kind === "dm" ||
    (conversation.kind === "thread" && conversation.following) ||
    conversation.ownTask ||
    conversation.asked;
  // What brings this delivery: what the agent owes a response to and may be handed now. What else is shown is there
  // to be understood by, and changes neither who it is from nor at which hop it comes.
  const causing = isOwedTo(agent.id, options.wakeDepthLimit);

  const selectRows = (): ReturnType<typeof selectRowsFor> => selectRowsFor(db, agent.id, causing);
  // What called on the agent, done with since or not: a turn done again is shown what the failed one had answered.
  const called = callsOn(agent.id, options.wakeDepthLimit, conversation.ownTask);
  const ownReport = ownTaskReport(agent.id, conversation);
  // What was said or done for whoever has the Task before it was the agent's to work on called on someone else, or on
  // nobody: the brief it wrote for another agent that handed the Task to it, say, which this session has not seen.
  const forWhoeverHasTheTask = conversation.ownTask ? and(wakesAssignee, taskWorkable(agent.id, conversations.id)) : undefined;
  // Its own words it knows, except what another session of its said or did here: to a Task from elsewhere, of which that Task's
  // session has to hear, and what a Task of its reported where it came from. No reminder or notice of a question that has ended.
  const inConversation = and(eq(messages.conversationId, conversation.id), isNoSpentRecall(), or(ne(messages.senderId, agent.id), called, forWhoeverHasTheTask, ownReport));
  // What a delivery carries of the conversation: all of that, or only what calls on the agent and what its Tasks reported.
  const carried = everything ? inConversation : and(inConversation, or(called, ownReport));

  let rows: Row[] = await selectRows()
    .where(and(carried, gt(messages.convSeq, after)))
    .orderBy(asc(messages.convSeq))
    .limit(MAX_MESSAGES_SCANNED);
  // The first message left out when what needs the agent lies past everything the scan looked at.
  let leftOutBefore: Row | undefined;
  const scannedTo = rows.at(-1);
  if (rows.length === MAX_MESSAGES_SCANNED && scannedTo !== undefined && !rows.some((row) => row.needs)) {
    // Nothing that was scanned needs the agent. Something later may: without it the agent would never be woken
    // here, since every pass would scan the same messages. The delivery starts at that message instead.
    const [firstCause] = await selectRows()
      .where(and(carried, gt(messages.convSeq, scannedTo.convSeq), causing))
      .orderBy(asc(messages.convSeq))
      .limit(1);
    if (firstCause === undefined && retry === undefined) return undefined;
    if (firstCause !== undefined) {
      leftOutBefore = rows[0];
      rows = await selectRows()
        .where(and(carried, gte(messages.convSeq, firstCause.convSeq)))
        .orderBy(asc(messages.convSeq))
        .limit(MAX_MESSAGES_SCANNED);
    }
  }
  const causes = rows.filter((row) => row.needs);
  const last = rows.at(-1);
  if (retry === undefined && (causes.length === 0 || last === undefined)) return undefined;
  // A turn done again counts as given what the failed one was once the scan has looked that far: past its last
  // row, nothing up to there is carried. A scan cut short counts as given only what it reached; what is left
  // is done again in turn.
  const deliveredTo =
    rows.length < MAX_MESSAGES_SCANNED ? Math.max(last?.convSeq ?? 0, retry?.through ?? 0) : (last?.convSeq ?? after);
  // Shown from where the agent left off, with nothing in between left out: only then can what is shown count as read.
  const shownInFull = everything && leftOutBefore === undefined;

  const guide = await guideGivenFor(db, agent.id, conversation.id);
  const result = {
    wakeDepth: Math.min(...causes.map((row) => row.wakeDepth), ...(retry === undefined ? [] : [retry.wakeDepth])),
    fromHuman: causes.some((row) => row.senderKind === "human"),
    // A reply carried into the workroom is answered too, so that what became of it can be looked up from it (passToTask.ts).
    causes: causes.flatMap((row) => (row.passedReply === null ? [row.id] : [row.id, row.passedReply])),
    causesHere: causes.map((row) => row.id),
    guide: guide?.snapshot ?? null,
    guideThrough: guide?.eventSeq ?? null,
    onlyEveryWakes: retry === undefined && causes.length > 0 && causes.every((row) => row.everyWake),
  };
  const newSession = options.sessionStart === "fresh" || options.sessionStart === "fresh_cold";
  const retried = onFailedTurns({ target: conversation.target, thread: threadOf(conversation), newSession }, { retry, givenUp: options.givenUp });
  const seenHere = (shownRows: readonly Row[]): DeliveredMessages => ({
    conversation_id: conversation.id,
    target: conversation.target,
    read_seq: conversation.lastReadSeq,
    messages: shownRows.map((row) => ({ id: row.id, conv_seq: row.convSeq })),
  });
  // A turn done again may have nothing new that woke the agent: the line on the failed turn says why it is here, this one at which hop.
  const why = wokenBy(causes, conversation, result.wakeDepth, options.wakeDepthLimit);
  // Whatever woke it, a wake it set here before may no longer be needed: when a person comes first, most of all.
  const ahead = await wakesAhead(db, agent.id, conversation);
  // A session may begin to watch the channel in the middle of its life: the line comes with every new topic it is
  // given for watching, as well as with the first delivery of a Run.
  const role =
    conversation.watches && (options.firstOfRun || causes.some((row) => row.watchedTopic)) ? await watchNote(db, conversation) : "";
  // A Run for a Task has that Task to attend to: what is unread elsewhere wakes the agent's other Run when it needs it.
  const elsewhere =
    options.firstOfRun && !conversation.ownTask ? await unreadElsewhere(db, agent, conversation, everything, options.wakeDepthLimit) : "";
  const task = options.firstOfRun && conversation.kind === "task" ? await composeTaskBlock(db, agent, conversation.id) : undefined;
  const doc = options.firstOfRun && conversation.kind === "doc" ? await composeDocBlock(db, agent, conversation.id) : undefined;
  // How to answer the question a Task asks the agent: the Task's block says it on a Run's first delivery, and this
  // line on a later one that brings the question, as a mention there before it was asked may have begun the Run
  // (T-1184). Until a delivery shows the question, it comes again with it: listed only as not fitting, it is not given.
  const asked =
    task === undefined && question !== undefined && !conversation.ownTask && rows.some((row) => row.convSeq === question)
      ? askedLines(conversation.target, questions, question)
      : "";

  // Joining a thread: the message it hangs from and its latest replies, not the whole history. Its own replies
  // among them too: the session spoken to here is new, and what another session of its asked here, it does not know.
  // Only when that shows all that calls on the agent: a turn is done only with what it was shown (obligations/settle.ts),
  // so an earlier reply left out, or one too long, would bring every delivery here again. Then what calls on it comes
  // first, with the thread around it as far as there is room, as for a new session (below).
  const joined =
    conversation.kind === "thread" && after === 0 && last !== undefined
      ? await threadJoin(db, agent.id, conversation, await selectRows().where(eq(messages.conversationId, conversation.id)).orderBy(desc(messages.convSeq)).limit(THREAD_JOIN_REPLIES + 1), selectRows)
      : undefined;
  const joinedShows = new Set(joined?.seen[0]?.messages.map((message) => message.id));
  if (joined !== undefined && causes.every((row) => joinedShows.has(row.id))) {
    return {
      ...result,
      from: after,
      text: [retried, why, ahead, role, joined.text, elsewhere].filter((part) => part !== "").join("\n\n"),
      seen: joined.seen,
      pending: {
        delivered: deliveredTo,
        ...(joined.readUpTo === undefined ? {} : { read: { from: 0, to: joined.readUpTo } }),
      },
    };
  }

  const fitting = prefixThatFits(rows);
  const lastFitting = fitting.at(-1);
  const left = rows.slice(fitting.length);
  // When the scan stopped at its limit there may be more than it found.
  const more =
    left[0] === undefined
      ? ""
      : `${rows.length === MAX_MESSAGES_SCANNED ? `At least ${left.length} more messages` : `${counted(left.length, "more message")}`}${
          // Among them may be what a Task of the agent's reported, which names nobody.
          everything || left.some((row) => !row.mentioned) ? "" : " mentioning you"
        } in ${conversation.target}, from [${messageLabel(left[0].convSeq, threadOf(conversation))}] on, did not fit here: pier read '${conversation.target}' --after ${left[0].convSeq - 1}`;
  // What calls on the agent and is too long for any delivery is only pointed to, above. The turn is done with it as with
  // what it was shown (obligations/settle.ts): otherwise it would bring every delivery here, and never be shown.
  const tooLong = left[0]?.needs === true && estimateTokens(left[0].content) > MAX_INLINE_MESSAGE_TOKENS ? left[0] : undefined;
  // Given only up to the first message that calls on the agent and that it was neither shown nor pointed to: that one
  // comes again, and a turn that fails on it counts as failing there (failures.ts), however much was scanned past it.
  const unshown = left.find((row) => row.needs && row !== tooLong);
  const delivered = unshown === undefined ? deliveredTo : Math.min(deliveredTo, unshown.convSeq - 1);
  const announced = tooLong === undefined ? {} : { announced: [{ id: tooLong.id, delivery: delivered }] };

  // A new session woken in a thread the agent has read before, or one joining a thread that the join above could not
  // show all of: what woke it, as any delivery shows it, and the thread's latest replies around that, its own among
  // them, as far as what woke it leaves room for. Those are there to be understood by, and change nothing of what
  // counts as given or read.
  if (
    conversation.kind === "thread" &&
    (joined !== undefined || newSession) &&
    leftOutBefore === undefined &&
    last !== undefined
  ) {
    // Context only up to the first reply that did not fit, which the agent is told to read; past the last one
    // that woke it, only its own words, which no delivery brings.
    const bound =
      left[0] === undefined ? or(lte(messages.convSeq, last.convSeq), eq(messages.senderId, agent.id)) : lt(messages.convSeq, left[0].convSeq);
    const context = await threadContext(db, agent.id, conversation, fitting, bound, selectRows);
    return {
      ...result,
      from: after,
      text: [retried, why, ahead, role, context.text, more, elsewhere].filter((part) => part !== "").join("\n\n"),
      seen: [
        {
          ...seenHere(context.shown),
          ...(shownInFull && lastFitting !== undefined ? { continuous: { from_seq: after, up_to_seq: lastFitting.convSeq } } : {}),
        },
        ...context.seenElsewhere,
      ],
      pending: {
        delivered,
        ...(shownInFull && lastFitting !== undefined ? { read: { from: after, to: lastFitting.convSeq } } : {}),
        ...announced,
      },
    };
  }

  // The person a Task of the agent's waits on may answer in a plain message, which ends no wait (T-397).
  const passing = conversation.kind === "task" && conversation.ownTask ? await answeredInPassing(db, conversation.id, fitting) : "";
  // What a person said of the Task elsewhere, which its session would not hear otherwise (T-1456).
  const named = conversation.kind === "task" && conversation.ownTask ? await namedElsewhere(db, agent, conversation.id, options.namedPending) : undefined;
  const attributes = conversationAttributes(conversation, (await parentOf(db, agent.id, conversation))?.target);
  const block =
    fitting.length === 0 ? "" : `<pier-messages ${attributes}>\n${fitting.map((row) => shown(row, threadOf(conversation))).join("\n\n")}\n</pier-messages>`;
  const earlier =
    leftOutBefore === undefined
      ? ""
      : `At least ${MAX_MESSAGES_SCANNED} earlier messages in ${conversation.target}, from [${messageLabel(leftOutBefore.convSeq, threadOf(conversation))}] on, are not shown here: pier read '${conversation.target}' --after ${after}`;

  return {
    ...result,
    from: after,
    text: [task?.text ?? doc ?? "", retried, earlier, why, asked, named?.text ?? "", ahead, role, block, passing, more, elsewhere].filter((part) => part !== "").join("\n\n"),
    seen: [
      {
        ...seenHere(fitting),
        ...(shownInFull && lastFitting !== undefined
          ? { continuous: { from_seq: after, up_to_seq: lastFitting.convSeq } }
          : {}),
      },
      ...(task?.seen ?? []),
    ],
    pending: {
      delivered,
      ...(shownInFull && lastFitting !== undefined ? { read: { from: after, to: lastFitting.convSeq } } : {}),
      ...announced,
      ...(named === undefined || named.ids.length === 0 ? {} : { named: named.ids.map((id) => ({ id, delivery: delivered })) }),
    },
  };
}

/**
 * One line of fact with every delivery: which rule brought these messages to the agent, and how many hops of
 * agents waking agents lie between a person's message and this turn. Once what this turn sends would reach the
 * limit, it also says what follows from the number, since nothing else tells the agent that what it sends will
 * reach nobody: what it does is one hop further than the turn, and changes to Tasks go by a limit of their own.
 * Pier's own words only: nothing a message says is repeated here.
 */
function wokenBy(
  causes: readonly Row[],
  conversation: { readonly kind: ConversationKind; readonly ownTask: boolean; readonly asked: boolean; readonly target: string },
  wakeDepth: number,
  wakeDepthLimit: number,
): string {
  const rule = (row: Row): string =>
    row.pullRequest && conversation.ownTask
      ? "your Task's pull request"
      : row.ownWake
        ? row.backgroundEnd ? "the end of your background process" : "your own pier wake"
      : row.passedReply !== null
        ? "a person's reply where your Task reports"
        : conversation.ownTask
          ? "your Task"
          : conversation.asked
            ? "a Task that waits for your answer"
            : conversation.kind === "dm"
              ? "a direct message"
              : row.mentioned
                ? "a mention"
                : row.watchedTopic
                  ? `a person's new message in ${conversation.target}, which you watch`
                  : "a reply in a thread you take part in";
  const all = new Set(causes.map(rule));
  // Being named in a thread is what makes the agent take part in it: the replies that came with the mention are no second reason.
  if (all.has("a mention")) all.delete("a reply in a thread you take part in");
  const rules = [...all].join(", ");
  const sent = wakeDepth + 1;
  const taskLimit = taskWakeDepthLimit(wakeDepthLimit);
  const hops = `${rules === "" ? "" : `Woken by: ${rules}. `}Hops since a person's message: ${wakeDepth} of ${wakeDepthLimit}`;
  if (sent < wakeDepthLimit) return `${hops}.`;
  // A wake of its own goes by the limit for changes to Tasks (wakes/wakes.ts): refused where they wake nobody either.
  if (sent >= taskLimit) return `${hops}, and of ${taskLimit} for changes to Tasks. What you send or do now wakes no agent, and pier wake and pier bg --wake are refused.`;
  return (
    `${hops}. What you say now wakes no agent; changes to Tasks (giving one, asking with --for, answering, reopening) and pier wake ` +
    `still wake whoever they are for until hop ${taskLimit}: yours now are hop ${sent}.`
  );
}

/**
 * The agent's own wakes still to come in this conversation, soonest first, or nothing when it has none. A wake
 * that comes due once is not among them once it woke the agent: it was marked as come due when its event was
 * written. One with a rule is, with the next time it comes due. Each reason is the agent's own words, and is
 * set off as a quote.
 */
async function wakesAhead(db: DbPool, agentId: string, conversation: { readonly id: string; readonly target: string }): Promise<string> {
  const ahead = await ownWakesStillToCome(db, agentId, conversation.id);
  if (ahead.length === 0) return "";
  const listed = ahead.map(
    (wake) =>
      `wake ${wake.number} at ${formatMinute(wake.dueAt.toISOString())}${wake.every === null ? "" : `, then ${describeStoredEvery(wake.every)}`}\n${wake.reason
        .split("\n")
        .map((line) => QUOTE_GUTTER + line)
        .join("\n")}`,
  );
  return escapePierTags(
    `Your wakes still to come in ${conversation.target}, soonest first. Before you set another, call off any you no longer need: pier wake cancel <number>.\n${listed.join("\n")}`,
  );
}

/**
 * What watching a channel means, for the agent woken there for it: what wakes it, and which agents are on standby
 * to be called on. Facts only, like the rest of a delivery.
 */
async function watchNote(db: DbPool, channel: { readonly id: string; readonly target: string }): Promise<string> {
  const waiting = await standingBy(db, channel.id);
  const others =
    waiting.length === 0
      ? "No other agent is on standby here."
      : `On standby here: ${waiting.map((handle) => `@${handle}`).join(", ")}; they wake here only for a mention, a Task, or a person's reply in a thread they follow.`;
  return `You watch ${channel.target}: a person's new message here wakes you, whoever it names. ${others}`;
}

/**
 * True for a `projection` the agent sent itself: what a Task reported where it came from, when the agent closed
 * the Task or began to wait for a person. A Task has a session of its own, so the session that is spoken to
 * here does not know of it (docs/SESSION_MEMORY_CACHE.md, constraint 3). It is shown with what wakes the agent
 * and wakes nobody itself. Undefined in the workroom of a Task the agent has: its own words there are given to that
 * Task's Run only when they were said or done for whoever has the Task.
 */
function ownTaskReport(agentId: string, conversation: { readonly ownTask: boolean }): SQL | undefined {
  return conversation.ownTask ? undefined : and(eq(messages.kind, "projection"), eq(messages.senderId, agentId));
}

interface Thread {
  readonly id: string;
  readonly kind: ConversationKind;
  readonly target: string;
  readonly parentConversationId: string | null;
  readonly parentMessageId: string | null;
  readonly lastReadSeq: number;
}

/** The message a thread hangs from, as a delivery that already carries `spent` tokens can show it. */
async function hangsFrom(
  db: DbPool,
  agentId: string,
  thread: Thread,
  selectRows: () => ReturnType<typeof selectRowsFor>,
  spent: number,
): Promise<{
  readonly parent: { readonly target: string; readonly lastReadSeq: number } | undefined;
  /** The message, labelled, when it fits; undefined when it does not, or there is none. */
  readonly rootMessage: Row | undefined;
  readonly label: string;
  /** Where to read it when it does not fit; empty when it does, or there is none. */
  readonly tooLong: string;
  /** The message a thread hangs from belongs to the parent conversation, and is one message seen there, no more. */
  readonly seen: DeliveredMessages[];
}> {
  const parent = await parentOf(db, agentId, thread);
  const parentTarget = parent?.target ?? "its channel";
  const [found]: Row[] = thread.parentMessageId === null ? [] : await selectRows().where(eq(messages.id, thread.parentMessageId));
  // It counts in what the delivery may carry, as the replies do.
  const rootMessage = found === undefined || prefixThatFits([found], spent).length === 0 ? undefined : found;
  return {
    parent,
    rootMessage,
    label: rootMessage === undefined ? "" : shown(rootMessage, undefined, `[thread starts at ${rootMessage.convSeq} in ${parentTarget}]`),
    tooLong:
      found === undefined || rootMessage !== undefined
        ? ""
        : `The message this thread hangs from, [${found.convSeq}] in ${parentTarget}, ${
            // Short enough alone, it may still not fit beside what the delivery carries already.
            prefixThatFits([found]).length === 0 ? "is too long to show here" : "did not fit here"
          }: pier read '${parentTarget}' --after ${found.convSeq - 1} --limit 1`,
    seen:
      rootMessage === undefined || thread.parentConversationId === null || parent === undefined
        ? []
        : [
            {
              conversation_id: thread.parentConversationId,
              target: parent.target,
              read_seq: parent.lastReadSeq,
              messages: [{ id: rootMessage.id, conv_seq: rootMessage.convSeq }],
            },
          ],
  };
}

const threadBlock = (thread: Thread, parentTarget: string | undefined, parts: readonly string[], whole: boolean): string =>
  `<pier-messages ${conversationAttributes(thread, parentTarget)}${whole ? "" : ' history_truncated="true"'}>\n${parts.join("\n\n")}\n</pier-messages>`;

/**
 * What an agent is shown of a thread it has seen nothing of: the message the
 * thread hangs from, and its latest replies. `readUpTo` is set when that is the
 * whole thread.
 */
async function threadJoin(
  db: DbPool,
  agentId: string,
  thread: Thread,
  newestFirst: readonly Row[],
  selectRows: () => ReturnType<typeof selectRowsFor>,
): Promise<{ readonly text: string; readonly seen: DeliveredMessages[]; readonly readUpTo: number | undefined }> {
  const top = await hangsFrom(db, agentId, thread, selectRows, 0);

  const latest = newestFirst.slice(0, THREAD_JOIN_REPLIES).toReversed();
  const replies = prefixThatFits(latest, top.rootMessage === undefined ? 0 : estimateTokens(top.rootMessage.content));
  const whole = replies.length === newestFirst.length;
  const lastShown = replies.at(-1);
  const left = latest.slice(replies.length);
  const more =
    left[0] === undefined
      ? ""
      : `${counted(left.length, "more message")} in ${thread.target}, from [${messageLabel(left[0].convSeq, threadOf(thread))}] on, did not fit here: pier read '${thread.target}' --after ${left[0].convSeq - 1}`;

  const parts = [...(top.label === "" ? [] : [top.label]), ...replies.map((row) => shown(row, threadOf(thread)))];
  return {
    text: [top.tooLong, threadBlock(thread, top.parent?.target, parts, whole), more].filter((part) => part !== "").join("\n\n"),
    seen: [
      {
        conversation_id: thread.id,
        target: thread.target,
        read_seq: thread.lastReadSeq,
        messages: replies.map((row) => ({ id: row.id, conv_seq: row.convSeq })),
        ...(whole && lastShown !== undefined ? { continuous: { from_seq: 0, up_to_seq: lastShown.convSeq } } : {}),
      },
      ...top.seen,
    ],
    readUpTo: whole ? lastShown?.convSeq : undefined,
  };
}

/**
 * What a new session woken in a thread the agent has read before is shown of it: the replies that woke it, as
 * the delivery fits them (`fitting`), and in the room they leave, the message the thread hangs from and the
 * latest other replies within `bound`, the agent's own among them, up to THREAD_JOIN_REPLIES in all. Each is
 * shown once, in the order of the thread. `shown` is every reply whose text is there.
 */
async function threadContext(
  db: DbPool,
  agentId: string,
  thread: Thread,
  fitting: readonly Row[],
  bound: SQL | undefined,
  selectRows: () => ReturnType<typeof selectRowsFor>,
): Promise<{ readonly text: string; readonly shown: Row[]; readonly seenElsewhere: DeliveredMessages[] }> {
  const spent = fitting.reduce((total, row) => total + estimateTokens(row.content), 0);
  const top = await hangsFrom(db, agentId, thread, selectRows, spent);

  const room = Math.max(0, THREAD_JOIN_REPLIES - fitting.length);
  // One more than there is room for, to tell whether anything came before what is shown.
  const newestFirst: Row[] = await selectRows()
    .where(
      and(
        eq(messages.conversationId, thread.id),
        fitting.length === 0 ? undefined : notInArray(messages.id, fitting.map((row) => row.id)),
        bound,
      ),
    )
    .orderBy(desc(messages.convSeq))
    .limit(room + 1);
  // The latest first: what does not fit is the oldest, and nothing is skipped to fit an older one.
  const earlier = prefixThatFits(newestFirst.slice(0, room), spent + (top.rootMessage === undefined ? 0 : estimateTokens(top.rootMessage.content)));
  const whole = earlier.length === newestFirst.length;
  const replies = [...earlier, ...fitting].toSorted((a, b) => a.convSeq - b.convSeq);

  const parts = [...(top.label === "" ? [] : [top.label]), ...replies.map((row) => shown(row, threadOf(thread)))];
  return {
    text: [top.tooLong, parts.length === 0 ? "" : threadBlock(thread, top.parent?.target, parts, whole)].filter((part) => part !== "").join("\n\n"),
    shown: replies,
    seenElsewhere: top.seen,
  };
}

function conversationAttributes(
  conversation: { readonly kind: ConversationKind; readonly target: string },
  parent: string | undefined,
): string {
  return conversation.kind === "thread"
    ? `conversation="${conversation.target}" thread_in="${parent ?? ""}"`
    : `conversation="${conversation.target}"`;
}

/** The conversation a thread belongs to, as the agent addresses it; undefined for anything but a thread. */
async function parentOf(
  db: DbPool,
  agentId: string,
  conversation: { readonly kind: ConversationKind; readonly parentConversationId: string | null },
): Promise<{ readonly target: string; readonly lastReadSeq: number } | undefined> {
  if (conversation.kind !== "thread" || conversation.parentConversationId === null) return undefined;
  const [parent] = await db
    .select({
      target: targetFor(agentId),
      lastReadSeq: sql<number>`coalesce(${readStates.lastReadSeq}, 0)`.mapWith(Number),
    })
    .from(conversations)
    .leftJoin(readStates, readStateOf(agentId))
    .where(eq(conversations.id, conversation.parentConversationId));
  return parent;
}

/**
 * One line of fact about what else is unread where the agent owes a response, as its `pier inbox` lists it (T-1262): a
 * count per conversation, and nothing about what to do with it. Here, all that is unread.
 */
async function unreadElsewhere(
  db: DbPool,
  agent: { readonly id: string; readonly handle: string },
  conversation: { readonly id: string; readonly target: string },
  everythingShown: boolean,
  wakeDepthLimit: number,
): Promise<string> {
  const only = or(owesInSql(agent.id, wakeDepthLimit), eq(conversations.id, conversation.id));
  const { entries } = await getInbox(db, { id: agent.id, kind: "agent", handle: agent.handle, role: "member" }, { only });
  const count = (entry: (typeof entries)[number]): string => `${entry.unread}${entry.unread_capped ? "+" : ""}`;
  const unreadMessages = (entry: (typeof entries)[number]): string =>
    entry.unread_capped ? `${count(entry)} unread messages` : counted(entry.unread, "unread message");

  // The workroom of a Task the agent has is that Task's Run's to attend to, and wakes it without being read here.
  const workrooms = entries.filter((entry) => entry.conversation.kind === "task").map((entry) => entry.conversation.id);
  const ownWorkrooms = new Set(
    workrooms.length === 0
      ? []
      : (
          await db
            .select({ id: tasks.workroomConversationId })
            .from(tasks)
            .where(and(inArray(tasks.workroomConversationId, workrooms), eq(tasks.assigneeId, agent.id)))
        ).map((task) => task.id),
  );
  const here = entries.find((entry) => entry.conversation.id === conversation.id);
  const others = entries.filter((entry) => entry.conversation.id !== conversation.id && !ownWorkrooms.has(entry.conversation.id));
  const lines: string[] = [];
  // Where everything was shown, the count would only repeat what is above.
  if (here !== undefined && !everythingShown) {
    lines.push(`${conversation.target} has ${unreadMessages(here)}, the above included.`);
  }
  if (others.length > 0) {
    const listed = others
      .slice(0, MAX_UNREAD_ELSEWHERE_LISTED)
      .map((entry) => `${entry.conversation.kind === "thread" ? "thread " : ""}${entry.conversation.target} ${count(entry)}`);
    const unlisted = others.length - listed.length;
    const more = unlisted > 0 ? `, and ${counted(unlisted, "more conversation")}` : "";
    lines.push(`Waiting on you elsewhere (unread counts): ${listed.join(", ")}${more}.`);
  }
  return lines.join("\n");
}
