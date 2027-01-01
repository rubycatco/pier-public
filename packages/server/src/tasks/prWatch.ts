/**
 * Whoever has a Task hears what became of its pull requests without coming back to look (T-209): when the checks
 * on a pull request's head have all finished, when Codex has reviewed that head, and when it is merged or closed.
 *
 * The server has neither `gh` nor a GitHub login; the daemons that hold the Tasks' worktrees have both. Every
 * `PR_WATCH_INTERVAL_MS` each connected daemon that can (`TASK_PR_WATCH_FEATURE`) is asked how the pull requests
 * of the Tasks it holds worktrees for stand now: Tasks still being worked on (to do, in progress or waiting) by an
 * agent. Each result is said once, as an event in the Task's workroom whose metadata carries the result's key
 * (`pr_result`): the key is looked for under the workroom's lock before it is written, so two daemons or two
 * passes say it once, and a reading that was missed, by a daemon offline or a server restarting, is made up by
 * the next one. Nothing else is stored. The checks on one head may pass, fail when run again, and pass again: each
 * turn is said once (`checksResult`), so whoever has the Task does not go on thinking they still fail.
 *
 * The event is the wake, by the rules that are there already (runs/wake.ts): it wakes whoever has the Task as any
 * change to the Task does (`wakes_assignee`), also while the Task waits (T-1155): what is waited for stays as it was,
 * and the agent decides what follows. It waits with a Task that is held up. Each result is one hop further than the
 * Task's last Run, which pushed what it is about, but one commit's checks and reviews take one hop between them
 * (`depthOf`, T-1877); once that reaches the limit for changes to Tasks, it is only said.
 *
 * Which Tasks and how often (docs/DESIGN.md §4.5, item 4): 2 minutes after the last round ended, or sooner when
 * GitHub pushes that something changed (prWatchSchedule.ts), the server sends `task:pr_watch_request` to each
 * connected daemon that says `task_pr_watch` in `runner:ready`. Tasks that are
 * closed, in the backlog, or a person's are not watched. A daemon offline, too old to say `task_pr_watch`, or unable
 * to read GitHub is not asked or says nothing that round; its agents set their own wakes as before. How a daemon
 * finds a Task's pull requests and reads their checks and Codex reviews is in the daemon's workspaces/prWatch.ts.
 *
 * What is said: only four kinds of result, each once, as an event shown as Pier server's, stored under the
 * assignee's name, not unread, and no reason for the Freshness Gate. (1) The checks on a head passed, or which
 * failed: a pass the first time and again once a failure was said after it; each failure, down to the runs that
 * failed, the first time and again once a pass was said after it. A pass says how many checks GitHub listed then,
 * since one not created yet is not among them (`pier manual wakes` says so once). (2) A Codex review ended, once per kind and head. (3) The pull request
 * merged or closed. (4) What the owner wrote on an open one, a comment or a review, once by GitHub's id (prFeedback.ts). Besides these, the first time an open one is seen a line says it is watched, so the agent knows
 * it need set no wake to look; that line wakes nobody. It
 * is said again when one said to be closed is seen open by a later reading (`watching:<asked_at>`), and a later
 * close is said again too. The question a waiting Task asks, and its buttons, stay as they were.
 *
 * A merge names what is left: closing the Task, or, where Pier can be expected to see it go live (`expectsToSeeLive`),
 * that the release wakes whoever has the Task too (T-1549, announceRelease.ts), so that nobody polls for it.
 *
 * Late readings: whether a pull request is watched or ended is said only from a reading asked for after the last such
 * line, so a late reading neither revives a closed one nor closes a reopened one. Results of an older head, from a
 * reading asked for before one that saw a newer head, are not said; nor are the checks of a head from a reading
 * asked for before the one that said them last. When several daemons are asked about one Task in a round, its checks
 * are said once every one has answered or given up, from the reading of each pull request asked for last (in the
 * order asked, whatever the clock says), and not at all when that reading saw no result yet.
 */

import { and, desc, eq, inArray, isNull, sql, type SQL } from "drizzle-orm";

import { PR_FEEDBACK_SAID_MAX, PR_FEEDBACK_SIGNERS_MAX, PR_WATCH_INTERVAL_MS, taskRef, type PrStatusDto } from "@pier/shared/protocol";

import { timeTick } from "../slowOperations.ts";
import type { DbPool, DbTx } from "../db/client.ts";
import { lockConversationsInOrder } from "../db/locks.ts";
import { actors, conversations, messages, runs, tasks, taskWorkspaces } from "../db/schema.ts";
import { appendMessage } from "../messages/appendMessage.ts";
import { BY_SERVER } from "../messages/byServer.ts";
import { expectsToSeeLive, type LiveReleases } from "../release.ts";
import { taskWakeDepthLimit, WAKES_ASSIGNEE } from "../runs/wake.ts";
import { agentSignatures, feedbackResults, saidFeedback } from "./prFeedback.ts";
import { schedulePrRounds, type PrRoundSchedule } from "./prWatchSchedule.ts";
import type { TaskPrs } from "./taskPrs.ts";

/** In an event's metadata: which pull request it is about, which result it says, and of which reading. */
export const PR_RESULT_KEY = "pr_result";

/** Literal predicate matching partial index `idx_messages_pr_result` so PostgreSQL proves it on every query. */
export const isPrResultEvent: SQL = sql`(${messages.kind} = 'event' AND ${messages.metadata} ? ${sql.raw(`'${PR_RESULT_KEY}'`)})`;

export interface PrResultMark {
  /** `owner/name#n`, the repository in lower case. */
  readonly pr: string;
  readonly key: string;
  /** The pull request's head when it was read. */
  readonly head: string;
  /** When the server asked for the reading. */
  readonly asked_at: string;
  /** Of a pass of the checks, how many checks it counted; absent from those said before T-1014, which count as all. */
  readonly total?: number;
}

/** What is watched: Tasks still being worked on, by an agent. */
export const WATCHED_STATUSES = ["todo", "in_progress", "waiting"] as const;

/**
 * Only watch and end events change the list. Late check results cannot revive a closed pull request; a reading
 * that sees it open again after the close says it is watched again (`watching:<asked_at>`).
 */
export function prTransition(mark: unknown) {
  if (typeof mark !== "object" || mark === null) return undefined;
  const { pr, key } = mark as { pr?: unknown; key?: unknown };
  if (typeof pr !== "string" || typeof key !== "string") return undefined;
  const seen =
    key === "watching" || key.startsWith("watching:") ? "watching" : key.startsWith("merged:") ? "merged" : key.startsWith("closed:") ? "closed" : undefined;
  return seen === undefined ? undefined : { pr, seen } as const;
}

/** What the events of a workroom say of its pull requests. */
export interface WatchedPrs {
  /** Those last reported open, by `owner/name#n`, with the time of their latest event: only while the Task is watched. */
  readonly open: Map<string, string>;
  /**
   * Those seen merged, by `owner/name#n`, with the commit the event names: whoever has the Task now, as the merge
   * happened all the same (T-593).
   */
  readonly merged: Map<string, string>;
}

/** Whether the pull requests of a Task are watched: one to do, in progress or waiting, held by an agent, with a worktree not kept. */
export const isWatched = (task: { readonly status: string; readonly assigneeKind: string | null; readonly hasWorktree: boolean }): boolean =>
  (WATCHED_STATUSES as readonly string[]).includes(task.status) && task.assigneeKind === "agent" && task.hasWorktree;

/**
 * Read the same events as the Task flow, in one batch, for these workrooms, each with whether its Task's pull requests
 * are watched (`isWatched`): only then is one open there. What was merged stays merged.
 */
export async function watchedPrsByRoom(db: DbPool, watchedRooms: ReadonlyMap<string, boolean>): Promise<Map<string, WatchedPrs>> {
  const rooms = new Map<string, WatchedPrs>();
  if (watchedRooms.size === 0) return rooms;
  const events = await db
    .select({
      room: messages.conversationId,
      at: messages.createdAt,
      mark: sql<PrResultMark>`${messages.metadata} -> ${PR_RESULT_KEY}`,
    })
    .from(messages)
    .where(and(
      inArray(messages.conversationId, [...watchedRooms.keys()]),
      isPrResultEvent,
      sql`${messages.metadata} @> ${JSON.stringify(BY_SERVER)}::jsonb`,
    ))
    .orderBy(messages.convSeq);
  for (const { room, at, mark } of events) {
    const transition = prTransition(mark);
    const prs = rooms.get(room) ?? { open: new Map<string, string>(), merged: new Map<string, string>() };
    rooms.set(room, prs);
    // Checks and reviews update the time of an open PR. They cannot reopen it after a terminal event.
    if (transition?.seen === "watching" || (!transition && prs.open.has(mark?.pr))) {
      if (watchedRooms.get(room) === true) prs.open.set(mark.pr, at.toISOString());
    } else if (transition) {
      prs.open.delete(transition.pr);
      if (transition.seen === "merged") prs.merged.set(transition.pr, mark.key.slice("merged:".length));
    }
  }
  return rooms;
}

/** A pull request the workroom of an open Task saw merged. */
export interface MergedWhileOpen {
  readonly taskId: string;
  readonly taskNumber: number;
  /** `owner/name`, in lower case. */
  readonly repo: string;
  readonly number: number;
  readonly merge_commit: string;
  /** When the workroom was told of the merge. */
  readonly saidAt: Date;
}

/**
 * The pull requests the workrooms of open Tasks saw merged, by Task number: `merged_prs` has them only once the Task is
 * done, and keeps them when it is opened again, so whoever needs both reads these first. One said with the pull
 * request's head, for want of a merge commit, is left out: nothing says what release has it.
 */
export async function mergedWhileOpen(db: DbPool | DbTx): Promise<MergedWhileOpen[]> {
  const rows = await db
    .select({ taskId: tasks.id, taskNumber: tasks.taskNumber, saidAt: messages.createdAt, mark: sql<PrResultMark>`${messages.metadata} -> ${PR_RESULT_KEY}` })
    .from(tasks)
    .innerJoin(messages, eq(messages.conversationId, tasks.workroomConversationId))
    .where(
      and(
        inArray(tasks.status, [...WATCHED_STATUSES]),
        isPrResultEvent,
        sql`${messages.metadata} @> ${JSON.stringify(BY_SERVER)}::jsonb AND ${messages.metadata} -> ${PR_RESULT_KEY} ->> 'key' LIKE 'merged:%'`,
      ),
    )
    .orderBy(tasks.taskNumber, messages.convSeq);
  return rows.flatMap(({ mark, ...row }) => {
    const [, repo, number] = /^([^/\s]+\/[^#\s]+)#(\d+)$/.exec(mark.pr) ?? [];
    const commit = mark.key.slice("merged:".length);
    return repo === undefined || commit === mark.head ? [] : [{ ...row, repo: repo.toLowerCase(), number: Number(number), merge_commit: commit }];
  });
}

/** An agent's open Task, about to be told in its workroom what became of its pull requests. */
export interface OpenTask {
  readonly number: number;
  readonly agentId: string;
  readonly workroomId: string;
  /** One hop further than the Task's last Run, which pushed what this is about. */
  readonly wakeDepth: number;
  /** False once that reaches the limit for changes to Tasks: then it is only said. */
  readonly mayWake: boolean;
}

/**
 * Locks the Task's row and then its workroom, as every change to a Task takes them, and reads how it stands: so what is
 * written next goes by the Task as it is then. Undefined when it is closed or in the backlog, a person's or nobody's,
 * or its workroom is archived.
 */
export async function lockOpenTask(tx: DbTx, taskId: string, wakeDepthLimit: number): Promise<OpenTask | undefined> {
  const [task] = await tx
    .select({
      number: tasks.taskNumber,
      status: tasks.status,
      assigneeId: tasks.assigneeId,
      workroomId: tasks.workroomConversationId,
    })
    .from(tasks)
    .where(eq(tasks.id, taskId))
    .for("share");
  if (task === undefined || task.assigneeId === null || !(WATCHED_STATUSES as readonly string[]).includes(task.status)) return undefined;
  const [assignee] = await tx.select({ kind: actors.kind }).from(actors).where(eq(actors.id, task.assigneeId));
  if (assignee?.kind !== "agent") return undefined;
  await lockConversationsInOrder(tx, [task.workroomId]);
  const [room] = await tx.select({ archivedAt: conversations.archivedAt }).from(conversations).where(eq(conversations.id, task.workroomId));
  if (room === undefined || room.archivedAt !== null) return undefined;
  const [last] = await tx
    .select({ wakeDepth: runs.wakeDepth })
    .from(runs)
    .where(and(eq(runs.taskId, taskId), eq(runs.agentId, task.assigneeId)))
    .orderBy(desc(runs.startedAt))
    .limit(1);
  const wakeDepth = (last?.wakeDepth ?? 0) + 1;
  return {
    number: task.number,
    agentId: task.assigneeId,
    workroomId: task.workroomId,
    wakeDepth,
    mayWake: wakeDepth < taskWakeDepthLimit(wakeDepthLimit),
  };
}

interface PrResult {
  readonly key: string;
  readonly content: string;
  /**
   * `said`: a record that wakes nobody. `result`: news for whoever has the Task. `ended`: the pull request is merged
   * or closed. `person`: the owner wrote on it (prFeedback.ts).
   */
  readonly kind: "said" | "result" | "ended" | "person";
  /** Of a pass of the checks, how many checks it counted (`PrResultMark.total`). */
  readonly total?: number;
}

const short = (sha: string): string => sha.slice(0, 7);
export const prId = (pr: Pick<PrStatusDto, "repo" | "number">): string => `${pr.repo.toLowerCase()}#${pr.number}`;

/** What was said of a pull request before a reading asked for at `asked_at`: the marks of it, oldest first. */
export interface PrBefore {
  readonly asked_at: string;
  readonly marks: readonly PrResultMark[];
}

/**
 * What can be said of a pull request now, in the order it is said. Whether it is watched or ended is said when
 * it changes, from what was last said of that by a reading asked for before this one: a reading older than that
 * one says nothing of it. A pull request closed and opened again is watched again, and a second close is said
 * too; each such line after the first of its kind has the reading's time in its key.
 */
export function resultsOf(pr: PrStatusDto, ref: string, before: PrBefore, signers: ReadonlySet<string> = new Set(), live?: LiveReleases): PrResult[] {
  const name = `${pr.repo}#${pr.number}`;
  const results: PrResult[] = [];
  const transitions = before.marks.filter((mark) => prTransition(mark) !== undefined);
  const last = transitions.at(-1);
  const lastSeen = last === undefined ? undefined : prTransition(last)?.seen;
  const newer = last === undefined || last.asked_at < before.asked_at;
  const again = (seen: "watching" | "closed") => transitions.some((mark) => prTransition(mark)?.seen === seen);
  if (pr.state === "open" && (before.marks.length === 0 || (lastSeen === "closed" && newer))) {
    const reopened = before.marks.length > 0;
    results.push({
      key: reopened ? `watching:${before.asked_at}` : "watching",
      kind: "said",
      content:
        `${reopened ? `sees ${name} open again and watches it` : `watches ${name}`} for ${ref} (${pr.url}): checks, Codex reviews, the owner's comments and merge or close are ` +
        "posted here and wake whoever has the Task. No pier wake needed.",
    });
  }
  if (pr.state === "merged") {
    const commit = pr.merge_commit ?? pr.head;
    results.push({
      key: `merged:${commit}`,
      kind: "ended",
      content:
        `${name} merged as ${short(commit)}. If that was all of ${ref}'s work: pier task done ${ref} "…"` +
        (expectsToSeeLive(live, pr)
          ? `. To see it live first, end your turn instead of polling: Pier wakes you here when it sees it go live. If only that is left and it takes over 30 minutes: pier task block ${ref} --on external --reason "PR #${pr.number} goes live"`
          : ""),
    });
    return results;
  }
  if (pr.state === "closed") {
    if (lastSeen !== "closed" && lastSeen !== "merged" && newer) {
      results.push({
        key: again("closed") ? `closed:${pr.head}:${before.asked_at}` : `closed:${pr.head}`,
        kind: "ended",
        content: `${name} closed without merging, at ${short(pr.head)}.`,
      });
    }
    return results;
  }
  const checks = checksResult(pr, name, before);
  if (checks !== undefined) results.push(checks);
  for (const review of pr.reviews ?? []) {
    const outcome =
      review.status !== "completed"
        ? `ended as ${review.status}`
        : review.findings === true
          ? `found something, read it with gh pr view ${pr.number} --comments`
          : review.findings === false
            ? "found nothing"
            : "is done";
    results.push({ key: `review:${review.kind}:${pr.head}:${review.status}`, kind: "result", content: `${name}: Codex ${review.kind} review at ${short(pr.head)} ${outcome}.` });
  }
  for (const said of feedbackResults(pr, name, signers)) results.push({ ...said, kind: "person" });
  return results;
}

/**
 * Keys of what is said of the checks on a head: `checks:<head>:<signature>`, and `:<asked_at>` after that when said
 * again, or when a pass counts more checks than the one said before it.
 */
const CHECKS = "checks:";
const isChecks = (key: string): boolean => key.startsWith(CHECKS);

/**
 * What can be said of the checks on the pull request's head, from what was said of them before (D-74 A1). A pass is
 * said the first time, again once a failure was said after it, and again when GitHub lists more checks than the pass
 * said last counted, all passing: checks created after the first pass are news (T-1014); each failure the first
 * time, and again once a pass was said after it. Said again, a result's key has the reading's time, as a pull
 * request's that is opened again does. What was said of them last is what a reading asked for last saw: a reading asked for before that one
 * says nothing of them, so an answer that comes late neither says they pass again nor hides a newer result.
 */
function checksResult(pr: PrStatusDto, name: string, before: PrBefore): PrResult | undefined {
  if (pr.checks === undefined) return undefined;
  const { total, failed, signature } = pr.checks;
  const ofHead = `${CHECKS}${pr.head}:`;
  const is = (key: string, sig: string): boolean => key === `${ofHead}${sig}` || key.startsWith(`${ofHead}${sig}:`);
  const marks = before.marks.filter((mark) => mark.key.startsWith(ofHead));
  // The last said, by when its reading was asked for; of two asked for at once, the one written last.
  const last = marks.reduce<PrResultMark | undefined>((latest, mark) => (latest === undefined || mark.asked_at >= latest.asked_at ? mark : latest), undefined);
  if (last !== undefined && last.asked_at > before.asked_at) return undefined;
  const passes = signature === "pass";
  const lastPassed = last !== undefined && is(last.key, "pass");
  const said = marks.some((mark) => is(mark.key, signature));
  const again = said && last !== undefined && lastPassed !== passes;
  // A pass said before counts were kept counted every check.
  const passedBefore = lastPassed && typeof last.total === "number" ? last.total : Number.POSITIVE_INFINITY;
  const more = passes && lastPassed && total > passedBefore;
  if (said && !again && !more) return undefined;
  // Only the checks GitHub listed then are counted: `pier manual wakes` says so once, not every pass.
  return {
    key: again || more ? `${ofHead}${signature}:${before.asked_at}` : `${ofHead}${signature}`,
    kind: "result",
    content: more
      ? `${name}: checks pass at ${short(pr.head)} (${total}/${total}), ${total - passedBefore} more than the ${passedBefore} that passed before.`
      : passes
        ? `${name}: checks pass ${again ? "again " : ""}at ${short(pr.head)} (${total}/${total})${again ? ", after failing" : ""}.`
        : `${name}: checks fail ${again ? "again " : ""}at ${short(pr.head)}${again ? ", after passing" : ""}. Failed: ${failed.map(failedName).join(", ")}.`,
    ...(passes ? { total } : {}),
  };
}

/**
 * A failed check as the daemon names it, `name (conclusion)`: a plain failure is said by the line already, so only
 * another conclusion (timed out, cancelled, …) stays beside the name.
 */
const failedName = (named: string): string =>
  named.replace(/ \(([a-z_]+)\)$/, (_, conclusion: string) => (conclusion === "failure" ? "" : ` (${conclusion.replaceAll("_", " ")})`));

interface PendingPrResult {
  readonly prId: string;
  readonly head: string;
  readonly result: PrResult;
}

/**
 * Computes what has not been said yet of `prs` against `alreadySaid`, in the order `recordPrResults` writes it.
 * Shared by the lock-free batch pre-check in `watchOnce` and the locked write transaction in `recordPrResults`.
 */
function pendingPrResults(
  ref: string,
  prs: readonly PrStatusDto[],
  alreadySaid: readonly PrResultMark[],
  options: {
    readonly askedAt: string;
    readonly late?: ReadonlySet<string> | undefined;
    readonly parts?: "all" | "all_but_checks" | "checks" | undefined;
    readonly signers: ReadonlySet<string>;
    readonly live?: LiveReleases | undefined;
  },
): PendingPrResult[] {
  const said = [...alreadySaid];
  const pending: PendingPrResult[] = [];
  for (const pr of prs.toSorted((a, b) => prId(a).localeCompare(prId(b)))) {
    const id = prId(pr);
    const ofThis = said.filter((mark) => mark.pr === id);
    // A reading that started before one that saw another head is late: what it says of its head is old news.
    const late = options.late?.has(id) === true || ofThis.some((mark) => mark.asked_at > options.askedAt && mark.head !== pr.head);
    for (const result of resultsOf(pr, ref, { asked_at: options.askedAt, marks: ofThis }, options.signers, options.live)) {
      if (options.parts === "checks" ? !isChecks(result.key) : options.parts === "all_but_checks" && isChecks(result.key)) continue;
      if (ofThis.some((mark) => mark.key === result.key)) continue;
      if (late && result.kind === "result") continue;
      pending.push({ prId: id, head: pr.head, result });
      const mark: PrResultMark = { pr: id, key: result.key, head: pr.head, asked_at: options.askedAt, ...(result.total === undefined ? {} : { total: result.total }) };
      said.push(mark);
      ofThis.push(mark);
    }
  }
  return pending;
}

/** Which of the three results of a head a key says: its checks, or Codex's code or security review; undefined for the rest. */
const kindOfHead = (key: string): string | undefined => (isChecks(key) ? "checks" : /^review:[^:]+/.exec(key)?.[0]);

/**
 * How many hops from a person a result is (T-1877): `next`, one more than the Task's last Run. But one push has three
 * results, its checks and Codex's two reviews, minutes apart, which would take three: the first of each kind on a head
 * stays at the last Run's hop once that Run is as far as one of the head's results already said. A kind said again, as
 * when the checks run again, and each new head take one more, so pushing again and again still ends at the limit; and a
 * person who spoke since starts the count over. `said` is what was said of the pull request before.
 */
function depthOf(key: string, head: string, said: readonly (PrResultMark & { readonly depth: number })[], next: number): number {
  const kind = kindOfHead(key);
  const ofHead = said.filter((mark) => mark.head === head && kindOfHead(mark.key) !== undefined);
  const first = kind !== undefined && ofHead.every((mark) => kindOfHead(mark.key) !== kind);
  return first && ofHead.some((mark) => mark.depth < next) ? next - 1 : next;
}

/** Reads all PR result marks stored in the given workrooms in one lock-free query through `idx_messages_pr_result`. */
async function readPrMarksByRoom(db: DbPool, roomIds: readonly string[]): Promise<Map<string, PrResultMark[]>> {
  const byRoom = new Map<string, PrResultMark[]>();
  if (roomIds.length === 0) return byRoom;
  const rows = await db
    .select({ room: messages.conversationId, mark: sql<PrResultMark>`${messages.metadata} -> ${PR_RESULT_KEY}` })
    .from(messages)
    .where(and(inArray(messages.conversationId, [...roomIds]), isPrResultEvent))
    .orderBy(messages.convSeq);
  for (const { room, mark } of rows) {
    const list = byRoom.get(room) ?? [];
    list.push(mark);
    byRoom.set(room, list);
  }
  return byRoom;
}

/**
 * Says in the Task's workroom what it has not said yet of the pull requests read at `askedAt`. Resolves to the
 * workroom when it wrote something, and whether that wakes anyone. Nothing is said of a Task that is no longer
 * watched, such as one closed while the reading was under way.
 */
export async function recordPrResults(
  db: DbPool,
  input: {
    readonly taskId: string;
    readonly prs: readonly PrStatusDto[];
    readonly askedAt: Date;
    readonly wakeDepthLimit: number;
    /** Pull requests (`prId`) that a reading asked for later saw at another head: what this one says of its head is old news. */
    readonly late?: ReadonlySet<string>;
    /**
     * What of the reading to say: all of it (the default), all but the checks, or only the checks. A Task asked
     * about of several daemons in one round has its checks said apart, from one reading (`watchOnce`).
     */
    readonly parts?: "all" | "all_but_checks" | "checks";
    /** What is live now, for what a merge says of the release (`expectsToSeeLive`). */
    readonly live?: LiveReleases | undefined;
  },
): Promise<{ readonly workroomId: string; readonly wakes: boolean } | undefined> {
  if (input.prs.length === 0) return undefined;
  return db.transaction(async (tx) => {
    const task = await lockOpenTask(tx, input.taskId, input.wakeDepthLimit);
    if (task === undefined) return undefined;

    const said = (
      await tx
        .select({ mark: sql<PrResultMark>`${messages.metadata} -> ${PR_RESULT_KEY}`, depth: messages.wakeDepth })
        .from(messages)
        .where(and(eq(messages.conversationId, task.workroomId), isPrResultEvent))
        .orderBy(messages.convSeq)
    ).map((row) => ({ ...row.mark, depth: row.depth }));

    const ref = taskRef(task.number);
    const askedAt = input.askedAt.toISOString();
    const signers = input.prs.some((pr) => (pr.feedback?.length ?? 0) > 0) ? await agentSignatures(tx) : new Set<string>();
    const pending = pendingPrResults(ref, input.prs, said, { askedAt, late: input.late, parts: input.parts, signers, live: input.live });
    let wakes = false;
    for (const { prId: id, head, result } of pending) {
      // Whoever has the Task hears of it, which answers nothing the Task waits for. That it is watched wakes nobody.
      const mark: PrResultMark = { pr: id, key: result.key, head, asked_at: askedAt, ...(result.total === undefined ? {} : { total: result.total }) };
      const wakeDepth = depthOf(result.key, head, said.filter((each) => each.pr === id), task.wakeDepth);
      said.push({ ...mark, depth: wakeDepth });
      await appendMessage(tx, {
        conversationId: task.workroomId,
        // Under the agent's name, as its own wake is: no person said it, and it is no person's word that starts the hops over.
        senderId: task.agentId,
        kind: "event",
        content: result.content,
        metadata: {
          ...BY_SERVER,
          [PR_RESULT_KEY]: mark,
          ...(result.kind === "said" ? {} : WAKES_ASSIGNEE),
        },
        wakeDepth,
        countsUnread: false,
        breaksFreshness: false,
      });
      if (result.kind !== "said" && wakeDepth < taskWakeDepthLimit(input.wakeDepthLimit)) wakes = true;
    }
    return pending.length > 0 ? { workroomId: task.workroomId, wakes } : undefined;
  });
}

/** The watched Tasks' worktrees, by the runner that holds them. */
async function watchedWorktrees(db: DbPool): Promise<Map<string, Map<string, { ref: string; workroomId: string; since: string; workspaces: { repo_path: string; branch: string }[] }>>> {
  const rows = await db
    .select({
      runnerId: taskWorkspaces.runnerId,
      repoPath: taskWorkspaces.repoPath,
      branch: taskWorkspaces.branch,
      taskId: tasks.id,
      workroomId: tasks.workroomConversationId,
      number: tasks.taskNumber,
      createdAt: tasks.createdAt,
    })
    .from(taskWorkspaces)
    .innerJoin(tasks, eq(tasks.id, taskWorkspaces.taskId))
    .innerJoin(actors, eq(actors.id, tasks.assigneeId))
    .where(and(inArray(tasks.status, [...WATCHED_STATUSES]), eq(actors.kind, "agent"), isNull(taskWorkspaces.keptAt)));
  const byRunner = new Map<string, Map<string, { ref: string; workroomId: string; since: string; workspaces: { repo_path: string; branch: string }[] }>>();
  for (const row of rows) {
    const mine = byRunner.get(row.runnerId) ?? new Map<string, { ref: string; workroomId: string; since: string; workspaces: { repo_path: string; branch: string }[] }>();
    byRunner.set(row.runnerId, mine);
    const task = mine.get(row.taskId) ?? { ref: taskRef(row.number), workroomId: row.workroomId, since: row.createdAt.toISOString(), workspaces: [] };
    mine.set(row.taskId, task);
    task.workspaces.push({ repo_path: row.repoPath, branch: row.branch });
  }
  return byRunner;
}

/** Most Tasks one request asks about, as the protocol allows. */
const MAX_TASKS_PER_REQUEST = 500;

/** One reading of a Task's pull requests that answered in a round, and when in the round it was asked for. */
interface Reading {
  readonly order: number;
  readonly askedAt: Date;
  readonly prs: readonly PrStatusDto[];
}

/** One round: every daemon that can is asked, and what is new is said. */
export async function watchOnce(options: {
  readonly db: DbPool;
  readonly taskPrs: TaskPrs;
  readonly wakeDepthLimit: number;
  readonly now: () => Date;
  readonly onWritten: (workroomId: string, wakes: boolean) => void;
  /** What is live now (release.ts): with it, a merge says when the release will be told of too. */
  readonly live?: (() => LiveReleases) | undefined;
  /** Optional hook called once per watched Task with the latest non-late open PR readings of the round (T-1229). */
  readonly onOpenPrs?: ((taskId: string, prs: readonly PrStatusDto[]) => Promise<void>) | undefined;
  /** Resolves when the server stops: answers still awaited are given up, and nothing more is written. */
  readonly halted?: Promise<void>;
}): Promise<void> {
  let stopped = false;
  void options.halted?.then(() => {
    stopped = true;
  });
  const asking = [...(await watchedWorktrees(options.db))]
    .filter(([runnerId]) => options.taskPrs.canWatch(runnerId))
    .map(([runnerId, watched]) => ({ runnerId, some: [...watched].slice(0, MAX_TASKS_PER_REQUEST) }));
  // What of the owner's feedback each Task has said, and whose signatures leave it out: the daemon carries the rest.
  const said = asking.length === 0 ? new Map<string, string[]>() : await saidFeedback(options.db, asking.flatMap(({ some }) => some.map(([taskId]) => taskId)), PR_FEEDBACK_SAID_MAX);
  const signers = asking.length === 0 ? [] : [...(await agentSignatures(options.db))].toSorted();
  const signerSet = new Set(signers);
  // A Task asked about of more than one daemon (D-74 A1): their readings of its checks may cross, even when asked
  // for in the same millisecond, and a wake cannot be taken back. So its checks are said once every one of them has
  // answered or given up, from the reading of each pull request asked for last in the round that answered for it;
  // when that one saw no result of them yet, none is said. What else it read is said as it comes.
  const shared = new Map<string, { ref: string; workroomId: string; left: number; readings: Reading[] }>();
  for (const { some } of asking) {
    for (const [taskId, task] of some) {
      const share = shared.get(taskId) ?? { ref: task.ref, workroomId: task.workroomId, left: 0, readings: [] };
      share.left += 1;
      shared.set(taskId, share);
    }
  }
  for (const [taskId, share] of shared) if (share.left < 2) shared.delete(taskId);
  // Tasks that have entered or are queued for a locked write in this round: another daemon's lock-free snapshot
  // may be stale relative to them, so they re-enter `recordPrResults` instead of skipping.
  const dirtyTasks = new Set<string>();

  const say = async (ref: string, input: Omit<Parameters<typeof recordPrResults>[1], "wakeDepthLimit" | "live">): Promise<void> => {
    try {
      const written = await recordPrResults(options.db, { ...input, wakeDepthLimit: options.wakeDepthLimit, live: options.live?.() });
      if (written !== undefined) options.onWritten(written.workroomId, written.wakes);
    } catch (error) {
      console.error(`Saying what became of ${ref}'s pull requests failed:`, error);
    }
  };
  const sayChecks = async (taskId: string, share: { ref: string; workroomId: string; readings: readonly Reading[] }): Promise<void> => {
    const last = new Map<string, Reading & { readonly pr: PrStatusDto }>();
    for (const reading of share.readings) {
      for (const pr of reading.prs) {
        const had = last.get(prId(pr));
        if (had === undefined || had.order < reading.order) last.set(prId(pr), { ...reading, pr });
      }
    }
    const byReading = Map.groupBy([...last.values()].filter((each) => each.pr.checks !== undefined), (each) => each.order);
    if (byReading.size === 0) return;
    // Every daemon's `all_but_checks` pass for this Task has already finished before `share.left` hits 0.
    const marks = (await readPrMarksByRoom(options.db, [share.workroomId])).get(share.workroomId) ?? [];
    let checksDirty = false;
    for (const some of byReading.values()) {
      const prs = some.map((each) => each.pr);
      const askedAt = some[0]!.askedAt;
      if (!checksDirty && pendingPrResults(share.ref, prs, marks, { askedAt: askedAt.toISOString(), parts: "checks", signers: signerSet, live: options.live?.() }).length === 0) {
        continue;
      }
      checksDirty = true;
      await say(share.ref, { taskId, prs, askedAt, parts: "checks" });
    }
  };

  // The head each pull request of each Task was last seen at in this round, and when that reading was asked for.
  // Two daemons that hold the same Task answer in any order; a reading asked for before another that saw a newer
  // head is late. Rounds follow one another, and an answer after its time is dropped, so one round is enough.
  const seen = new Map<string, { readonly at: number; readonly head: string }>();
  const latestByTask = new Map<string, Map<string, { readonly order: number; readonly pr: PrStatusDto }>>();
  let asked = 0;
  await Promise.all(
    asking.map(async ({ runnerId, some }) => {
      const taskByRef = new Map(some.map(([taskId, task]) => [task.ref, { taskId, workroomId: task.workroomId }]));
      const order = asked++;
      const askedAt = options.now();
      const askedAtIso = askedAt.toISOString();
      try {
        let answer;
        try {
          const answering = options.taskPrs.watch(runnerId, {
            tasks: some.map(([taskId, task]) => {
              const ids = said.get(taskId);
              return { task_ref: task.ref, since: task.since, workspaces: task.workspaces, ...(ids === undefined ? {} : { said_feedback: ids }) };
            }),
            signers: signers.slice(0, PR_FEEDBACK_SIGNERS_MAX),
          });
          answer = await (options.halted === undefined ? answering : Promise.race([answering, options.halted.then(() => undefined)]));
        } catch {
          // Not connected any more, or no answer in time: the next round asks again.
          return;
        }
        if (answer === undefined) return;
        const answered: {
          readonly taskId: string;
          readonly ref: string;
          readonly workroomId: string;
          readonly prs: readonly PrStatusDto[];
          readonly late: ReadonlySet<string>;
          readonly parts: "all" | "all_but_checks";
        }[] = [];
        for (const task of answer.tasks) {
          const matched = taskByRef.get(task.task_ref);
          // What could not all be read is said nothing of this time; a Task not asked about is not answered for.
          if (matched === undefined || task.error !== undefined) continue;
          const { taskId, workroomId } = matched;
          const late = new Set<string>();
          for (const pr of task.prs) {
            const key = `${taskId} ${prId(pr)}`;
            const other = seen.get(key);
            if (other !== undefined && other.at > askedAt.getTime() && other.head !== pr.head) late.add(prId(pr));
            if (other === undefined || other.at < askedAt.getTime()) seen.set(key, { at: askedAt.getTime(), head: pr.head });
            if (!late.has(prId(pr))) {
              const byPr = latestByTask.get(taskId) ?? new Map<string, { readonly order: number; readonly pr: PrStatusDto }>();
              const prev = byPr.get(prId(pr));
              if (prev === undefined || prev.order < order) byPr.set(prId(pr), { order, pr });
              latestByTask.set(taskId, byPr);
            }
          }
          const share = shared.get(taskId);
          share?.readings.push({ order, askedAt, prs: task.prs });
          if (task.prs.length > 0) {
            answered.push({ taskId, ref: task.task_ref, workroomId, prs: task.prs, late, parts: share === undefined ? "all" : "all_but_checks" });
          }
        }
        const roomsToCheck = [...new Set(answered.filter((item) => !dirtyTasks.has(item.taskId)).map((item) => item.workroomId))];
        const preloaded = await readPrMarksByRoom(options.db, roomsToCheck);
        const live = options.live?.();
        const needsWrite = new Set<string>();
        for (const item of answered) {
          if (dirtyTasks.has(item.taskId)) continue;
          const pending = pendingPrResults(item.ref, item.prs, preloaded.get(item.workroomId) ?? [], {
            askedAt: askedAtIso,
            late: item.late,
            parts: item.parts,
            signers: signerSet,
            live,
          });
          if (pending.length > 0) {
            needsWrite.add(item.taskId);
            dirtyTasks.add(item.taskId);
          }
        }
        for (const item of answered) {
          // Re-check `dirtyTasks` right before skipping so a concurrent write on a shared Task (such as an earlier
          // close before this later open) is never missed by a stale lock-free snapshot.
          if (!needsWrite.has(item.taskId) && !dirtyTasks.has(item.taskId)) continue;
          dirtyTasks.add(item.taskId);
          await say(item.ref, {
            taskId: item.taskId,
            prs: item.prs,
            askedAt,
            late: item.late,
            ...(item.parts === "all" ? {} : { parts: item.parts }),
          });
        }
      } finally {
        for (const [taskId] of some) {
          const share = shared.get(taskId);
          if (share === undefined) continue;
          share.left -= 1;
          if (share.left === 0 && !stopped) await sayChecks(taskId, share);
        }
      }
    }),
  );

  if (!stopped && options.onOpenPrs !== undefined) {
    for (const [taskId, byPr] of latestByTask) {
      if (stopped) break;
      const open = [...byPr.values()].map((entry) => entry.pr).filter((pr) => pr.state === "open");
      if (open.length > 0) {
        try {
          // oxlint-disable-next-line no-await-in-loop -- Runs sequentially per watched Task after PR events are recorded.
          await options.onOpenPrs(taskId, open);
        } catch (error) {
          console.error(`Triggering automatic PR review for Task ${taskId} failed:`, error);
        }
      }
    }
  }
}

/**
 * Asks every `intervalMs`, one round after the other, until stopped, and sooner when GitHub says something changed
 * (`soon`, prWatchSchedule.ts). A round that fails is logged and the next one runs. A round brought forward, and one
 * that said something, logs where it came from and how many workrooms it wrote to: nothing of what it said.
 */
export function startPrWatch(
  options: Parameters<typeof watchOnce>[0] & {
    readonly intervalMs?: number;
    /**
     * Run after each round, on the same schedule: what is live of other repositories (releaseWatch.ts). Given what
     * resolves when the watch stops, and not started after.
     */
    readonly alsoEachRound?: ((halted: Promise<void>) => Promise<void>) | undefined;
  },
): PrRoundSchedule {
  const halted = Promise.withResolvers<void>();
  let stopped = false;
  const schedule = schedulePrRounds({
    intervalMs: options.intervalMs ?? PR_WATCH_INTERVAL_MS,
    run: async (source) => {
      let written = 0;
      const onWritten = (workroomId: string, wakes: boolean): void => {
        written += 1;
        options.onWritten(workroomId, wakes);
      };
      try {
        await timeTick("pr_watch", () => watchOnce({ ...options, onWritten, halted: halted.promise }));
      } catch (error) {
        console.error("Watching the Tasks' pull requests failed:", error);
      }
      try {
        if (!stopped) await options.alsoEachRound?.(halted.promise);
      } catch (error) {
        console.error("Reading what is live of other repositories failed:", error);
      }
      if (source === "push" || written > 0) console.log(`pr_watch round (${source}) wrote to ${written} workroom(s)`);
    },
  });
  return {
    soon: () => schedule.soon(),
    async stop() {
      stopped = true;
      halted.resolve();
      await schedule.stop();
    },
  };
}
