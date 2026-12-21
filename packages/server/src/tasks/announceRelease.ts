/**
 * When a new build of the server starts, it says in Pier which Tasks' pull requests went live with it (T-110):
 * an event in the workroom of each such Task, and one summary in each Home of those Tasks. Nobody is woken: an
 * `event` wakes no agent unless it is marked to wake whoever has the Task, and these are not.
 *
 * The release manifest in the image says which pull requests entered the deployed tree with this build
 * (`addedPullRequests`); a Task's merged pull requests (T-108) are matched to them by repository, number and merge
 * commit (`isReleasedPr`). A build is its commit and the time it was built: a restart of the same image is the same
 * build and says nothing again, while the same commit built anew after a rollback is a new build that went live
 * again. The Tasks a build found the first time it started are kept (`release_announcements`), so that a Task done
 * after that is never reported as going live, and a retry after a failure completes what was begun about the same
 * Tasks. Each message is written in a transaction of its own, after looking under its conversation's lock for one
 * this build wrote already: two servers starting at once, or a retry, write each one once.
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
 * The messages are stored under the first human owner with `by_server` in their metadata and shown as "Pier server"
 * (messages/byServer.ts); unread is "not written by me", so the owner sees them as unread too. The web page does not
 * fold them together with other events, and they can start the "new messages" divider. A rollback posts no
 * retraction, and recorded events stay. There are no generated release notes. Other repositories' deployments are
 * read from GitHub and said the same way, by `tellShipped` (releaseWatch.ts, T-1305).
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
  const rows = await tx
    .select({ id: tasks.id, mergedPrs: tasks.mergedPrs })
    .from(tasks)
    .where(
      or(
        ...added.map(
          (pr) => sql`${tasks.mergedPrs} @> ${JSON.stringify([{ number: pr.number, merge_commit: pr.commit }])}::jsonb`,
        ),
      ),
    )
    .orderBy(asc(tasks.taskNumber));
  return rows
    .map((row) => ({
      task_id: row.id,
      prs: added.filter((listed) => row.mergedPrs.some((merged) => isReleasedPr(release, listed, merged))).map((pr) => pr.number),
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

/** Appends the event unless this build wrote one in the conversation already; resolves to whether it did now. */
async function tellOnce(
  db: DbPool,
  conversationId: string,
  build: string,
  message: { readonly senderId: string; readonly content: string; readonly countsUnread: boolean },
): Promise<boolean> {
  return db.transaction(async (tx) => {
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
    if (told !== undefined) return false;
    await appendMessage(tx, {
      conversationId,
      senderId: message.senderId,
      kind: "event",
      content: message.content,
      metadata: { ...BY_SERVER, [RELEASE_BUILD_KEY]: build },
      // No one's turn led to it.
      wakeDepth: 0,
      countsUnread: message.countsUnread,
      // Nothing an agent must have read before it speaks.
      breaksFreshness: false,
    });
    return true;
  });
}

/**
 * Says what went live with this build, where it has not been said yet. Resolves to the conversations it wrote in,
 * and calls `onWritten` with each as soon as its message is committed: an attempt that fails later has still written
 * those, and a retry will not write them again. Does nothing without a manifest that names its build and repository,
 * or when the build added no pull requests.
 */
export async function announceRelease(
  db: DbPool,
  release: RuntimeRelease | undefined,
  onWritten: (conversationId: string) => void = () => {},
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
  }, onWritten);
}

/**
 * Tells the workroom of each Task in `batch`, and each of their Homes once, that its pull requests went live, unless
 * `build` told it already: `words.workroom` gets the Task's pull requests (`PR #4`), `words.home` the Home's Tasks
 * (`T-2 (PR #4), T-3 (PRs #5, #6)`). Resolves to the conversations it wrote in; `onWritten` is called with each as
 * soon as its message is committed.
 */
export async function tellShipped(
  db: DbPool,
  batch: readonly ReleaseAnnouncementTask[],
  build: string,
  words: { readonly workroom: (prs: string) => string; readonly home: (listed: string) => string },
  onWritten: (conversationId: string) => void = () => {},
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
  const wrote = (conversationId: string): void => {
    written.push(conversationId);
    onWritten(conversationId);
  };
  for (const row of rows) {
    const content = words.workroom(prList(prsOf.get(row.id) ?? []));
    // The Task's record: whoever follows it sees it there, and nobody is told of it as news.
    if (await tellOnce(db, row.workroomId, build, { senderId: owner.id, content, countsUnread: false })) wrote(row.workroomId);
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
    if (await tellOnce(db, homeId, build, { senderId: owner.id, content, countsUnread: true })) wrote(homeId);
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
  readonly onConversationUpdated: (conversationId: string) => void;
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
        await announceRelease(options.db, options.release, options.onConversationUpdated);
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
