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
 * the next one. Nothing else is stored.
 *
 * The event is the wake, by the rules that are there already (runs/wake.ts): it wakes whoever has the Task as any
 * change to the Task does (`wakes_assignee`), so it waits with a Task that waits or is held up, and comes with the
 * Task when it is back. A merge or a close while the Task waits for someone, and every result while it waits for
 * something outside Pier, come at once instead, as the agent's own wake does (`self_wake`, under the agent's name):
 * what is waited for stays as it was, and the agent decides what follows. Each result is one hop further than the
 * Task's last Run, which pushed what it is about; once that reaches the limit for changes to Tasks, it is only said.
 */

import { and, desc, eq, inArray, isNull, sql } from "drizzle-orm";

import { PR_WATCH_INTERVAL_MS, taskRef, type PrStatusDto } from "@pier/shared/protocol";

import { timeTick } from "../slowOperations.ts";
import type { DbPool } from "../db/client.ts";
import { lockConversationsInOrder } from "../db/locks.ts";
import { actors, conversations, messages, runs, tasks, taskWorkspaces } from "../db/schema.ts";
import { appendMessage } from "../messages/appendMessage.ts";
import { BY_SERVER } from "../messages/byServer.ts";
import { SELF_WAKE, taskWakeDepthLimit, WAKES_ASSIGNEE } from "../runs/wake.ts";
import type { TaskPrs } from "./taskPrs.ts";

/** In an event's metadata: which pull request it is about, which result it says, and of which reading. */
export const PR_RESULT_KEY = "pr_result";

export interface PrResultMark {
  /** `owner/name#n`, the repository in lower case. */
  readonly pr: string;
  readonly key: string;
  /** The pull request's head when it was read. */
  readonly head: string;
  /** When the server asked for the reading. */
  readonly asked_at: string;
}

/** What is watched: Tasks still being worked on, by an agent. */
const WATCHED_STATUSES = ["todo", "in_progress", "waiting"] as const;

interface PrResult {
  readonly key: string;
  readonly content: string;
  /** `said`: a record that wakes nobody. `result`: news for whoever has the Task. `ended`: the pull request is merged or closed. */
  readonly kind: "said" | "result" | "ended";
}

const short = (sha: string): string => sha.slice(0, 7);
export const prId = (pr: Pick<PrStatusDto, "repo" | "number">): string => `${pr.repo.toLowerCase()}#${pr.number}`;

/** What can be said of a pull request now, in the order it is said. `first` when nothing has been said of it yet. */
export function resultsOf(pr: PrStatusDto, ref: string, first: boolean): PrResult[] {
  const name = `${pr.repo}#${pr.number}`;
  const results: PrResult[] = [];
  if (first && pr.state === "open") {
    results.push({
      key: "watching",
      kind: "said",
      content:
        `watches ${name} (${pr.url}) for ${ref}: when its checks finish, Codex reviews it, or it is merged or closed, ` +
        "it is said here and whoever has the Task is woken. No pier wake is needed for these.",
    });
  }
  if (pr.state === "merged") {
    const commit = pr.merge_commit ?? pr.head;
    results.push({
      key: `merged:${commit}`,
      kind: "ended",
      content: `sees ${name} merged as ${short(commit)}. If that was all of ${ref}'s work, close it: pier task done ${ref} "…"`,
    });
    return results;
  }
  if (pr.state === "closed") {
    results.push({ key: `closed:${pr.head}`, kind: "ended", content: `sees ${name} closed without being merged, at ${short(pr.head)}.` });
    return results;
  }
  if (pr.checks !== undefined) {
    const { total, failed, signature } = pr.checks;
    results.push({
      key: `checks:${pr.head}:${signature}`,
      kind: "result",
      content:
        failed.length === 0
          ? `sees the checks on ${name} pass at ${short(pr.head)} (${total} ${total === 1 ? "check" : "checks"}).`
          : `sees the checks on ${name} fail at ${short(pr.head)}: ${failed.join(", ")}.`,
    });
  }
  for (const review of pr.reviews ?? []) {
    const what = review.kind === "security" ? "security review" : "code review";
    const outcome =
      review.status !== "completed"
        ? `it ended as ${review.status}`
        : review.findings === true
          ? `it found something; read it with gh pr view ${pr.number} --comments`
          : review.findings === false
            ? "it found nothing"
            : "it is done";
    results.push({ key: `review:${review.kind}:${pr.head}:${review.status}`, kind: "result", content: `sees Codex's ${what} of ${name} at ${short(pr.head)}: ${outcome}.` });
  }
  return results;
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
  },
): Promise<{ readonly workroomId: string; readonly wakes: boolean } | undefined> {
  if (input.prs.length === 0) return undefined;
  return db.transaction(async (tx) => {
    // The Task's row before its workroom, as every change to a Task takes them.
    const [task] = await tx
      .select({
        number: tasks.taskNumber,
        status: tasks.status,
        waitingOn: tasks.waitingOn,
        assigneeId: tasks.assigneeId,
        workroomId: tasks.workroomConversationId,
      })
      .from(tasks)
      .where(eq(tasks.id, input.taskId))
      .for("share");
    if (task === undefined || task.assigneeId === null || !(WATCHED_STATUSES as readonly string[]).includes(task.status)) return undefined;
    const [assignee] = await tx.select({ kind: actors.kind }).from(actors).where(eq(actors.id, task.assigneeId));
    if (assignee?.kind !== "agent") return undefined;
    await lockConversationsInOrder(tx, [task.workroomId]);
    const [room] = await tx.select({ archivedAt: conversations.archivedAt }).from(conversations).where(eq(conversations.id, task.workroomId));
    if (room === undefined || room.archivedAt !== null) return undefined;

    const said = (
      await tx
        .select({ mark: sql<PrResultMark>`${messages.metadata} -> ${PR_RESULT_KEY}` })
        .from(messages)
        .where(and(eq(messages.conversationId, task.workroomId), sql`(${messages.metadata} -> ${PR_RESULT_KEY}) IS NOT NULL`))
    ).map((row) => row.mark);

    // One hop further than the Task's last Run, which pushed what this is about.
    const [last] = await tx
      .select({ wakeDepth: runs.wakeDepth })
      .from(runs)
      .where(and(eq(runs.taskId, input.taskId), eq(runs.agentId, task.assigneeId)))
      .orderBy(desc(runs.startedAt))
      .limit(1);
    const wakeDepth = (last?.wakeDepth ?? 0) + 1;
    const mayWake = wakeDepth < taskWakeDepthLimit(input.wakeDepthLimit);
    const waits = task.status === "waiting";
    const ref = taskRef(task.number);
    const askedAt = input.askedAt.toISOString();

    let wrote = false;
    let wakes = false;
    for (const pr of input.prs.toSorted((a, b) => prId(a).localeCompare(prId(b)))) {
      const id = prId(pr);
      const ofThis = said.filter((mark) => mark.pr === id);
      // A reading that started before one that saw another head is late: what it says of its head is old news.
      const late = input.late?.has(id) === true || ofThis.some((mark) => mark.asked_at > askedAt && mark.head !== pr.head);
      for (const result of resultsOf(pr, ref, ofThis.length === 0)) {
        if (ofThis.some((mark) => mark.key === result.key)) continue;
        if (late && result.kind === "result") continue;
        // Whoever has the Task hears of it once the Task is theirs to work on; an end, or anything while the
        // Task waits for something outside Pier, at once, without answering what the Task waits for.
        const now = mayWake && waits && (result.kind === "ended" || task.waitingOn === "external");
        const mark: PrResultMark = { pr: id, key: result.key, head: pr.head, asked_at: askedAt };
        await appendMessage(tx, {
          conversationId: task.workroomId,
          // Under the agent's name, as its own wake is: no person said it, and it is no person's word that starts the hops over.
          senderId: task.assigneeId,
          kind: "event",
          content: result.content,
          metadata: {
            ...BY_SERVER,
            [PR_RESULT_KEY]: mark,
            ...(result.kind === "said" ? {} : WAKES_ASSIGNEE),
            ...(now ? SELF_WAKE : {}),
          },
          wakeDepth,
          countsUnread: false,
          breaksFreshness: false,
        });
        said.push(mark);
        ofThis.push(mark);
        wrote = true;
        if (result.kind !== "said" && mayWake) wakes = true;
      }
    }
    return wrote ? { workroomId: task.workroomId, wakes } : undefined;
  });
}

/** The watched Tasks' worktrees, by the runner that holds them. */
async function watchedWorktrees(db: DbPool): Promise<Map<string, Map<string, { ref: string; since: string; workspaces: { repo_path: string; branch: string }[] }>>> {
  const rows = await db
    .select({
      runnerId: taskWorkspaces.runnerId,
      repoPath: taskWorkspaces.repoPath,
      branch: taskWorkspaces.branch,
      taskId: tasks.id,
      number: tasks.taskNumber,
      createdAt: tasks.createdAt,
    })
    .from(taskWorkspaces)
    .innerJoin(tasks, eq(tasks.id, taskWorkspaces.taskId))
    .innerJoin(actors, eq(actors.id, tasks.assigneeId))
    .where(and(inArray(tasks.status, [...WATCHED_STATUSES]), eq(actors.kind, "agent"), isNull(taskWorkspaces.keptAt)));
  const byRunner = new Map<string, Map<string, { ref: string; since: string; workspaces: { repo_path: string; branch: string }[] }>>();
  for (const row of rows) {
    const mine = byRunner.get(row.runnerId) ?? new Map<string, { ref: string; since: string; workspaces: { repo_path: string; branch: string }[] }>();
    byRunner.set(row.runnerId, mine);
    const task = mine.get(row.taskId) ?? { ref: taskRef(row.number), since: row.createdAt.toISOString(), workspaces: [] };
    mine.set(row.taskId, task);
    task.workspaces.push({ repo_path: row.repoPath, branch: row.branch });
  }
  return byRunner;
}

/** Most Tasks one request asks about, as the protocol allows. */
const MAX_TASKS_PER_REQUEST = 500;

/** One round: every daemon that can is asked, and what is new is said. */
export async function watchOnce(options: {
  readonly db: DbPool;
  readonly taskPrs: TaskPrs;
  readonly wakeDepthLimit: number;
  readonly now: () => Date;
  readonly onWritten: (workroomId: string, wakes: boolean) => void;
  /** Resolves when the server stops: answers still awaited are given up, and nothing more is written. */
  readonly halted?: Promise<void>;
}): Promise<void> {
  const byRunner = await watchedWorktrees(options.db);
  // The head each pull request of each Task was last seen at in this round, and when that reading was asked for.
  // Two daemons that hold the same Task answer in any order; a reading asked for before another that saw a newer
  // head is late. Rounds follow one another, and an answer after its time is dropped, so one round is enough.
  const seen = new Map<string, { readonly at: number; readonly head: string }>();
  await Promise.all(
    [...byRunner].map(async ([runnerId, watched]) => {
      if (!options.taskPrs.canWatch(runnerId)) return;
      const some = [...watched].slice(0, MAX_TASKS_PER_REQUEST);
      const idOf = new Map(some.map(([taskId, task]) => [task.ref, taskId]));
      const askedAt = options.now();
      let answer;
      try {
        const asking = options.taskPrs.watch(runnerId, { tasks: some.map(([, task]) => ({ task_ref: task.ref, since: task.since, workspaces: task.workspaces })) });
        answer = await (options.halted === undefined ? asking : Promise.race([asking, options.halted.then(() => undefined)]));
      } catch {
        // Not connected any more, or no answer in time: the next round asks again.
        return;
      }
      if (answer === undefined) return;
      for (const task of answer.tasks) {
        const taskId = idOf.get(task.task_ref);
        // What could not all be read is said nothing of this time; a Task not asked about is not answered for.
        if (taskId === undefined || task.error !== undefined) continue;
        const late = new Set<string>();
        for (const pr of task.prs) {
          const key = `${taskId} ${prId(pr)}`;
          const other = seen.get(key);
          if (other !== undefined && other.at > askedAt.getTime() && other.head !== pr.head) late.add(prId(pr));
          if (other === undefined || other.at < askedAt.getTime()) seen.set(key, { at: askedAt.getTime(), head: pr.head });
        }
        try {
          const written = await recordPrResults(options.db, { taskId, prs: task.prs, askedAt, wakeDepthLimit: options.wakeDepthLimit, late });
          if (written !== undefined) options.onWritten(written.workroomId, written.wakes);
        } catch (error) {
          console.error(`Saying what became of ${task.task_ref}'s pull requests failed:`, error);
        }
      }
    }),
  );
}

/** Asks every `intervalMs`, one round after the other, until stopped. A round that fails is logged and the next one runs. */
export function startPrWatch(options: Parameters<typeof watchOnce>[0] & { readonly intervalMs?: number }): { stop(): Promise<void> } {
  const intervalMs = options.intervalMs ?? PR_WATCH_INTERVAL_MS;
  let stopped = false;
  let timer: NodeJS.Timeout | undefined;
  let round: Promise<void> = Promise.resolve();
  const halted = Promise.withResolvers<void>();
  const next = (): void => {
    if (stopped) return;
    timer = setTimeout(() => {
      round = timeTick("pr_watch", () => watchOnce({ ...options, halted: halted.promise }))
        .catch((error: unknown) => console.error("Watching the Tasks' pull requests failed:", error))
        .finally(next);
    }, intervalMs);
    timer.unref();
  };
  next();
  return {
    async stop() {
      stopped = true;
      clearTimeout(timer);
      halted.resolve();
      await round;
    },
  };
}
