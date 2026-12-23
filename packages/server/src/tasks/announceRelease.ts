/**
 * When a new build of the server starts, it says in Pier which Tasks' pull requests went live with it (T-110):
 * an event in the workroom of each such Task, and one summary in each Home of those Tasks. In the workroom of a Task
 * still open, it wakes the agent that has it (T-1549), so nobody polls for a release; anywhere else it wakes nobody.
 *
 * The release manifest in the image says which pull requests entered the deployed tree with this build
 * (`addedPullRequests`); a Task's merged pull requests are matched to them by repository, number and merge commit
 * (`isReleasedPr`): those recorded with it once it was done (T-108), and those the workroom of an open one saw merged
 * (prWatch.ts `mergedWhileOpen`). A build is its commit and the time it was built: a restart of the same image is the
 * same build and says nothing again, while the same commit built anew after a rollback is a new build that went live
 * again, and says so and wakes again. The Tasks a build found the first time it started are kept (`release_announcements`), so that a Task done
 * after that is never reported as going live, and a retry after a failure completes what was begun about the same
 * Tasks. Each message is written in a transaction of its own, after looking under its conversation's lock for one
 * this build wrote already: two servers starting at once, or a retry, write each one once.
 *
 * Waking goes as for what became of a Task's pull request (prWatch.ts `recordPrResults`), by how the Task stands when
 * the event is written, under its row's lock: stored under the agent's name, one hop further than the Task's last Run,
 * and marked to wake whoever has the Task (`wakes_assignee`). While the Task waits for someone it comes with the Task
 * when it is back; while it waits for something outside Pier it comes at once (`self_wake`), the Task still waiting.
 * At the limit on hops for changes to Tasks it is only said. A closed Task, or a person's or nobody's, keeps the event
 * as a record.
 *
 * It runs once in the background after the build starts. `release/manifest.json` names the repository (`repo`), and
 * its last `added_pr_count` pull requests are this build's; the repository is compared case-insensitively, and all
 * three must match because a fork may have a pull request with the same number and SHA (release.ts). A build is
 * `build.commit` plus `build.built_at`. `release_announcements` holds one row per build, even when it found no Tasks.
 * The workroom event reads `is live at v… (sha), with PR #n of this Task.` and is not counted as unread. Each Home
 * (channel, private channel or DM) gets one summary that gives the total number of pull requests in the release and
 * lists only the Tasks whose Home it is, with their pull requests; it counts as unread and does not trip the
 * Freshness Gate. A Task without a Home, or whose Home is archived, is recorded only in its workroom; pull requests
 * on no Task only count toward the total. A failed attempt is retried after 30 seconds and after 5 minutes
 * (`ANNOUNCE_RETRY_DELAYS_MS`), then at the next start.
 *
 * Every message has `by_server` in its metadata and is shown as "Pier server" (messages/byServer.ts). All but those
 * that wake an agent are stored under the first human owner; unread is "not written by me", so the owner sees the
 * summaries as unread too. The web page does not fold them together with other events, and they can start the "new
 * messages" divider. A rollback posts no retraction, and recorded events stay. There are no generated release notes.
 * Other repositories' deployments are read from GitHub and said the same way, by `tellShipped` (releaseWatch.ts, T-1305).
 */

import { and, asc, eq, inArray, isNull, or, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";

import { humanOwnerRows } from "../auth/permissions.ts";
import type { DbPool, DbTx } from "../db/client.ts";
import { lockConversationsInOrder } from "../db/locks.ts";
import { actors, conversations, messages, releaseAnnouncements, tasks, type ReleaseAnnouncementTask } from "../db/schema.ts";
import { appendMessage } from "../messages/appendMessage.ts";
import { BY_SERVER } from "../messages/byServer.ts";
import { addedPullRequests, isReleasedPr, type ReleasePullRequest, type RuntimeRelease } from "../release.ts";
import { SELF_WAKE, WAKES_ASSIGNEE } from "../runs/wake.ts";
import { lockOpenTask, mergedWhileOpen, type OpenTask } from "./prWatch.ts";

/** In a message's metadata: the build that wrote it, as `<commit> <built_at>`. */
const RELEASE_BUILD_KEY = "release_build";

/** The kinds of conversation a Home is, where a summary can go. */
const HOME_KINDS = ["channel", "private", "dm"] as const;

const home = alias(conversations, "home");

/** `v1.2.0 (d81d022)` when the build carries a version tag, otherwise `d81d022`. */
export function versionLabel(build: RuntimeRelease["build"], commit: string): string {
  const short = commit.slice(0, 7);
  return build.version !== undefined && /^v\d/.test(build.version) ? `${build.version} (${short})` : short;
}

const prList = (numbers: readonly number[]): string =>
  `${numbers.length === 1 ? "PR" : "PRs"} ${numbers.map((number) => `#${number}`).join(", ")}`;

/** The Tasks with merged pull requests that went live with this build, in the order of their numbers. */
async function shippedTasks(tx: DbTx, release: RuntimeRelease, added: readonly ReleasePullRequest[]): Promise<ReleaseAnnouncementTask[]> {
  // Before what is recorded: a Task that closes in between is then in both, and never in neither.
  const seen = await mergedWhileOpen(tx);
  const recorded = await tx
    .select({ id: tasks.id, number: tasks.taskNumber, mergedPrs: tasks.mergedPrs })
    .from(tasks)
    .where(
      or(
        ...added.map(
          (pr) => sql`${tasks.mergedPrs} @> ${JSON.stringify([{ number: pr.number, merge_commit: pr.commit }])}::jsonb`,
        ),
      ),
    );
  const merged = [
    ...recorded.flatMap((row) => row.mergedPrs.map((pr) => ({ ...pr, taskId: row.id, taskNumber: row.number }))),
    ...seen,
  ];
  return [...Map.groupBy(merged, (pr) => pr.taskNumber)]
    .toSorted(([a], [b]) => a - b)
    .map(([, prs]) => ({
      task_id: prs[0]!.taskId,
      prs: added.filter((listed) => prs.some((pr) => isReleasedPr(release, listed, pr))).map((pr) => pr.number),
    }))
    .filter((task) => task.prs.length > 0);
}

/** The Tasks this build found when it first started: found and kept now, unless another start of it kept them first. */
async function batchOf(db: DbPool, release: RuntimeRelease, commit: string, builtAt: string): Promise<ReleaseAnnouncementTask[]> {
  return db.transaction(async (tx) => {
    const kept = and(eq(releaseAnnouncements.commit, commit), eq(releaseAnnouncements.builtAt, builtAt), isNull(releaseAnnouncements.repo));
    const [earlier] = await tx.select({ tasks: releaseAnnouncements.tasks }).from(releaseAnnouncements).where(kept);
    if (earlier !== undefined) return earlier.tasks;
    // A start of the same build at the same time waits here on the key, and then keeps nothing of its own.
    await tx
      .insert(releaseAnnouncements)
      .values({ commit, builtAt, tasks: await shippedTasks(tx, release, addedPullRequests(release)) })
      .onConflictDoNothing();
    const [row] = await tx.select({ tasks: releaseAnnouncements.tasks }).from(releaseAnnouncements).where(kept);
    if (row === undefined) throw new Error(`The release announcement of ${commit} was neither kept nor found.`);
    return row.tasks;
  });
}

/**
 * Appends the event unless this build wrote one in the conversation already; resolves to whether it did now, and
 * whether that wakes anyone. In a workroom (`taskId`), an open Task of an agent's is told as its own (`OpenTask`).
 */
async function tellOnce(
  db: DbPool,
  conversationId: string,
  build: string,
  message: { readonly ownerId: string; readonly content: string; readonly countsUnread: boolean },
  workroomOf?: { readonly taskId: string; readonly wakeDepthLimit: number },
): Promise<{ readonly wrote: boolean; readonly wakes: boolean }> {
  return db.transaction(async (tx) => {
    // The Task's row before its workroom, as every change to a Task takes them.
    const task: OpenTask | undefined = workroomOf && (await lockOpenTask(tx, workroomOf.taskId, workroomOf.wakeDepthLimit));
    await lockConversationsInOrder(tx, [conversationId]);
    const [told] = await tx
      .select({ id: messages.id })
      .from(messages)
      .where(
        and(
          eq(messages.conversationId, conversationId),
          sql`${messages.metadata} @> ${JSON.stringify({ [RELEASE_BUILD_KEY]: build })}::jsonb`,
        ),
      )
      .limit(1);
    if (told !== undefined) return { wrote: false, wakes: false };
    const now = task !== undefined && task.mayWake && task.waitingOn === "external";
    await appendMessage(tx, {
      conversationId,
      // Under the agent's name when it wakes it: no person said it, and it is no person's word that starts the hops over.
      senderId: task?.agentId ?? message.ownerId,
      kind: "event",
      content: message.content,
      metadata: { ...BY_SERVER, [RELEASE_BUILD_KEY]: build, ...(task === undefined ? {} : WAKES_ASSIGNEE), ...(now ? SELF_WAKE : {}) },
      // Of a record: no one's turn led to it.
      wakeDepth: task?.wakeDepth ?? 0,
      countsUnread: message.countsUnread,
      // Nothing an agent must have read before it speaks.
      breaksFreshness: false,
    });
    return { wrote: true, wakes: task?.mayWake ?? false };
  });
}

/** The limit on hops (runs/wake.ts), and who hears of each message as soon as it is committed: `wakes` when it wakes an agent. */
export interface Telling {
  readonly wakeDepthLimit: number;
  readonly onWritten?: ((conversationId: string, wakes: boolean) => void) | undefined;
}

/**
 * Says what went live with this build, where it has not been said yet. Resolves to the conversations it wrote in,
 * and calls `telling.onWritten` with each as soon as its message is committed: an attempt that fails later has still written
 * those, and a retry will not write them again. Does nothing without a manifest that names its build and repository,
 * or when the build added no pull requests.
 */
export async function announceRelease(
  db: DbPool,
  release: RuntimeRelease | undefined,
  telling: Telling,
): Promise<string[]> {
  const commit = release?.build.commit;
  const builtAt = release?.build.built_at;
  if (release === undefined || commit === undefined || builtAt === undefined || release.repo === undefined) return [];
  const added = addedPullRequests(release);
  if (added.length === 0) return [];

  const batch = await batchOf(db, release, commit, builtAt);
  if (batch.length === 0) return [];
  const build = `${commit} ${builtAt}`;
  const version = versionLabel(release.build, commit);
  const total = `${added.length} new pull ${added.length === 1 ? "request" : "requests"}`;
  return tellShipped(db, batch, build, {
    workroom: (prs) => `is live at ${version}, with ${prs} of this Task.`,
    home: (listed) => `is live at ${version}, with ${total}. From Tasks here: ${listed}.`,
  }, telling);
}

/**
 * Tells the workroom of each Task in `batch`, and each of their Homes once, that its pull requests went live, unless
 * `build` told it already: `words.workroom` gets the Task's pull requests (`PR #4`), `words.home` the Home's Tasks
 * (`T-2 (PR #4), T-3 (PRs #5, #6)`). Resolves to the conversations it wrote in.
 */
export async function tellShipped(
  db: DbPool,
  batch: readonly ReleaseAnnouncementTask[],
  build: string,
  words: { readonly workroom: (prs: string) => string; readonly home: (listed: string) => string },
  { wakeDepthLimit, onWritten }: Telling,
): Promise<string[]> {
  if (batch.length === 0) return [];
  // Messages need a sender, and Pier has no actor of its own: the owner stands in (messages/byServer.ts).
  const [owner] = await db.select({ id: actors.id }).from(actors).where(humanOwnerRows).limit(1);
  if (owner === undefined) throw new Error("No owner to record what went live under.");

  const prsOf = new Map(batch.map((task) => [task.task_id, task.prs]));
  const rows = await db
    .select({
      id: tasks.id,
      taskNumber: tasks.taskNumber,
      workroomId: tasks.workroomConversationId,
      homeId: home.id,
      homeKind: home.kind,
      homeArchivedAt: home.archivedAt,
    })
    .from(tasks)
    .innerJoin(conversations, eq(conversations.id, tasks.workroomConversationId))
    .leftJoin(home, eq(home.id, conversations.parentConversationId))
    .where(inArray(tasks.id, [...prsOf.keys()]))
    .orderBy(asc(tasks.taskNumber));

  const written: string[] = [];
  const note = (conversationId: string, { wrote, wakes }: Awaited<ReturnType<typeof tellOnce>>): void => {
    if (!wrote) return;
    written.push(conversationId);
    onWritten?.(conversationId, wakes);
  };
  for (const row of rows) {
    const content = words.workroom(prList(prsOf.get(row.id) ?? []));
    // The Task's record: whoever follows it sees it there, no person is told of it as news, and the agent of an open one is woken.
    note(row.workroomId, await tellOnce(db, row.workroomId, build, { ownerId: owner.id, content, countsUnread: false }, { taskId: row.id, wakeDepthLimit }));
  }

  // One summary for each Home, naming only its own Tasks: a Task is seen by whoever sees its Home.
  const homes = new Map<string, { taskNumber: number; prs: readonly number[] }[]>();
  for (const row of rows) {
    if (row.homeId === null || row.homeArchivedAt !== null || !(HOME_KINDS as readonly string[]).includes(row.homeKind ?? "")) continue;
    homes.set(row.homeId, [...(homes.get(row.homeId) ?? []), { taskNumber: row.taskNumber, prs: prsOf.get(row.id) ?? [] }]);
  }
  for (const [homeId, shipped] of homes) {
    const content = words.home(shipped.map((task) => `T-${task.taskNumber} (${prList(task.prs)})`).join(", "));
    // News for the people here: what they asked for is now in use.
    note(homeId, await tellOnce(db, homeId, build, { ownerId: owner.id, content, countsUnread: true }));
  }
  return written;
}

/** How long after a failed attempt the next one starts. After the last, the next start of the same build tries again. */
export const ANNOUNCE_RETRY_DELAYS_MS = [30_000, 5 * 60_000] as const;

/**
 * Announces in the background, retrying after a failure; a failure is logged and never stops the server.
 * Resolves `stop` once no attempt runs and none will start.
 */
export function startReleaseAnnouncement(options: {
  readonly db: DbPool;
  readonly release: RuntimeRelease | undefined;
  readonly wakeDepthLimit: number;
  readonly onWritten: (conversationId: string, wakes: boolean) => void;
  readonly retryDelaysMs?: readonly number[];
}): { readonly done: Promise<void>; stop(): Promise<void> } {
  const delays = options.retryDelaysMs ?? ANNOUNCE_RETRY_DELAYS_MS;
  let stopped = false;
  let timer: NodeJS.Timeout | undefined;
  let wake: (() => void) | undefined;

  const done = (async () => {
    for (let attempt = 0; ; attempt += 1) {
      if (stopped) return;
      try {
        await announceRelease(options.db, options.release, options);
        return;
      } catch (error) {
        if (stopped) return;
        const delay = delays[attempt];
        console.error(
          `Saying what went live with this build failed${delay === undefined ? "; its next start tries again" : `; trying again in ${Math.round(delay / 1_000)} s`}:`,
          error,
        );
        if (delay === undefined) return;
        await new Promise<void>((resolve) => {
          wake = resolve;
          timer = setTimeout(resolve, delay);
          timer.unref();
        });
      }
    }
  })();

  return {
    done,
    async stop() {
      stopped = true;
      clearTimeout(timer);
      wake?.();
      await done;
    },
  };
}
