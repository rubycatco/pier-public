/**
 * What went live of repositories other than the server's own (T-1305): with each round of the PR watch, a daemon
 * that can (`RELEASE_WATCH_FEATURE`) reads each followed repository's GitHub Deployments with its `gh`. The newest
 * deployment to `RELEASE_ENVIRONMENT` whose latest status is `success` is taken as live, so this holds only for a
 * repository that marks a deployment `success` once it is live everywhere, and a deployment replaced before the next
 * round is never seen. The server's own build is told by its image instead (announceRelease.ts): its rehearsals are
 * marked `success` on GitHub too.
 *
 * Each deployment seen is a row of `release_announcements` (`repo`, `deployment_id`), with `prs`: for each merged
 * pull request placed, whether it is in it. The newest by `live_at` is what is live in that repository; what it does
 * not place is not known, never "not live" (release.ts `isLive`), so a compare that failed, a pull request not
 * asked about, or a repository no longer followed shows nothing. Followed are the repositories of the merged pull
 * requests of Tasks changed in the last `FOLLOW_DAYS` days, of those the workrooms of open Tasks saw merged within as
 * long (prWatch.ts `mergedWhileOpen`), and those with one known not to be live.
 *
 * A new deployment is written once every pull request asked about is placed in it, and, for one placed in it that was
 * not known in the one before, in that one too, or once `WAIT_FOR_ALL_MS` have passed since it went live; until then
 * nothing of it is written, and the next round asks again. It then says, as a server build does, which Tasks' pull
 * requests went live with it, waking the agent of one still open (`tellShipped`): those in it that the deployment
 * before was known not to have, recorded with their Task, or said merged in its workroom, before it went live
 * (`recordedAt`; those from before T-1305 count as earlier). The first deployment seen of a
 * repository says nothing: what was live before it is not known. Like a server build's, the batch is kept with the row,
 * and each message is written once (`tellShipped`). A later round only fills in what was not placed, and says nothing.
 * When GitHub says the repository has no deployment live, what was placed is put aside (`prs` null on the newest row)
 * until a deployment is live again; one that could not be read changes nothing. Whatever changes what is live tells
 * the open pages (`onTasksChanged`), even when nothing is said.
 */

import { and, desc, eq, isNotNull, notInArray, sql } from "drizzle-orm";

import {
  RELEASE_ENVIRONMENT,
  RELEASE_WATCH_MAX_COMMITS,
  RELEASE_WATCH_MAX_REPOS,
  type ReleaseWatchFrame,
  type ReleaseWatchRequestFrame,
} from "@pier/shared/protocol";

import type { DbPool } from "../db/client.ts";
import { releaseAnnouncements, tasks, type ReleaseAnnouncementTask } from "../db/schema.ts";
import { prKey, type LiveReleaseState } from "../release.ts";
import { tellShipped, type Telling } from "./announceRelease.ts";
import { mergedWhileOpen } from "./prWatch.ts";
import type { TaskPrs } from "./taskPrs.ts";

/** How long a repository is followed after a Task with one of its pull requests last changed. */
export const FOLLOW_DAYS = 30;
/** How long a new deployment waits for every pull request asked about to be placed. */
export const WAIT_FOR_ALL_MS = 30 * 60_000;

/** What is live of one repository as last written: its newest deployment seen. */
export interface RepoDeployment {
  readonly id: number;
  readonly commit: string;
  readonly liveAt: Date;
  /**
   * By `prKey`, whether it is in it; null for one not placed in it that was known not to be in the one before, which
   * keeps it followed (`candidatesOf`) and is never taken as "not live".
   */
  readonly prs: ReadonlyMap<string, boolean | null>;
  /** The Tasks to tell that their pull requests went live with it. */
  readonly tasks: readonly ReleaseAnnouncementTask[];
}

/** A merged pull request of a Task, asked about. */
export interface Candidate {
  readonly taskId: string;
  readonly taskNumber: number;
  readonly number: number;
  readonly commit: string;
  /** When it was recorded with its Task, or said merged in the workroom of one still open; undefined for those recorded before T-1305. */
  readonly recordedAt?: Date | undefined;
}

type RepoAnswer = ReleaseWatchFrame["repos"][number];

/** Each repository's newest deployment seen, by repository in lower case. */
export async function readDeployments(db: DbPool): Promise<Map<string, RepoDeployment>> {
  const rows = await db
    .selectDistinctOn([releaseAnnouncements.repo], {
      repo: releaseAnnouncements.repo,
      id: releaseAnnouncements.deploymentId,
      commit: releaseAnnouncements.commit,
      liveAt: releaseAnnouncements.liveAt,
      prs: releaseAnnouncements.prs,
      tasks: releaseAnnouncements.tasks,
    })
    .from(releaseAnnouncements)
    .where(and(isNotNull(releaseAnnouncements.repo), isNotNull(releaseAnnouncements.deploymentId), isNotNull(releaseAnnouncements.liveAt)))
    .orderBy(releaseAnnouncements.repo, desc(releaseAnnouncements.liveAt), desc(releaseAnnouncements.deploymentId));
  const found = new Map<string, RepoDeployment>();
  for (const row of rows) {
    if (row.repo === null || row.id === null || row.liveAt === null) continue;
    found.set(row.repo, { id: row.id, commit: row.commit, liveAt: row.liveAt, prs: new Map(Object.entries(row.prs ?? {})), tasks: row.tasks });
  }
  return found;
}

/** Hands what is now known to the index the pages read (release.ts), leaving out the server's own repository. */
export function publish(live: LiveReleaseState, deployments: ReadonlyMap<string, RepoDeployment>): void {
  const placed = (prs: RepoDeployment["prs"]) => new Map([...prs].flatMap(([key, isIn]) => (isIn === null ? [] : [[key, isIn] as const])));
  live.setOthers(new Map([...deployments].map(([repo, deployment]) => [repo, placed(deployment.prs)])));
}

/**
 * Up to `size` of `items`, from a place that moves on with each round, so that one slow to read does not take the time
 * of those after it every round. Past `size`, the next `size` each round, one further on after each time round: each
 * is asked, and comes first, in turn.
 */
export function inTurns<T>(items: readonly T[], size: number, round: number): T[] {
  const count = items.length;
  if (count === 0 || size <= 0) return [];
  const from = count <= size ? round % count : (round * size + Math.floor((round * size) / count)) % count;
  return [...items.slice(from), ...items.slice(0, from)].slice(0, size);
}

/**
 * The merged pull requests to ask about, by repository in lower case: those of Tasks changed in the last
 * `FOLLOW_DAYS` days, those said merged in the workroom of an open Task since then, and those known not to be live. Of each repository, the merge commits are counted: every one not
 * known to be live, and as many known to be live as `RELEASE_WATCH_MAX_COMMITS` leaves room for, each in turns
 * (`inTurns`), with every Task's pull request of each commit taken: one known to be live is asked only to see it leave
 * with a rollback. Past that many commits not known to be live, one left out of the round a deployment is first
 * written in stays followed and is placed in it later, but not told of.
 */
export async function candidatesOf(
  db: DbPool,
  deployments: ReadonlyMap<string, RepoDeployment>,
  { now, own, round = 0 }: { readonly now: Date; readonly own?: string | undefined; readonly round?: number | undefined },
): Promise<Map<string, Candidate[]>> {
  const notLive = Object.fromEntries(
    [...deployments].flatMap(([repo, deployment]) => [...deployment.prs].flatMap(([key, live]) => (live ? [] : [[`${repo}#${key}`, 1] as const]))),
  );
  const since = new Date(now.getTime() - FOLLOW_DAYS * 24 * 60 * 60_000);
  // Before what is recorded: a Task that closes in between is then in both, and never in neither.
  const seen = await mergedWhileOpen(db);
  const rows = await db
    .select({ id: tasks.id, number: tasks.taskNumber, updatedAt: tasks.updatedAt, mergedPrs: tasks.mergedPrs })
    .from(tasks)
    .where(sql`${tasks.mergedPrs} <> '[]'::jsonb AND (${tasks.updatedAt} > ${since} OR EXISTS (
      SELECT 1 FROM jsonb_array_elements(${tasks.mergedPrs}) AS pr
      WHERE (${JSON.stringify(notLive)}::jsonb -> (lower(pr->>'repo') || '#' || (pr->>'number') || ':' || (pr->>'merge_commit'))) IS NOT NULL
    ))`)
    .orderBy(desc(tasks.taskNumber));
  const byRepo = new Map<string, Candidate[]>();
  for (const row of rows) {
    for (const pr of row.mergedPrs) {
      const repo = pr.repo.toLowerCase();
      if (repo === own || !/^[0-9a-f]{40,64}$/.test(pr.merge_commit)) continue;
      const key = prKey(pr.number, pr.merge_commit);
      if (row.updatedAt <= since && notLive[`${repo}#${key}`] === undefined) continue;
      const recordedAt = pr.recorded_at === undefined ? undefined : new Date(pr.recorded_at);
      const candidate = { taskId: row.id, taskNumber: row.number, number: pr.number, commit: pr.merge_commit, recordedAt };
      byRepo.set(repo, [...(byRepo.get(repo) ?? []), candidate]);
    }
  }
  for (const { taskId, taskNumber, repo, number, merge_commit: commit, saidAt } of seen) {
    const some = byRepo.get(repo) ?? [];
    if (repo === own || !/^[0-9a-f]{40,64}$/.test(commit)) continue;
    if (saidAt <= since && notLive[`${repo}#${prKey(number, commit)}`] === undefined) continue;
    // Recorded too: of a Task opened again, or one that closed just now.
    if (some.some((each) => each.taskId === taskId && each.number === number)) continue;
    byRepo.set(repo, [...some, { taskId, taskNumber, number, commit, recordedAt: saidAt }]);
  }
  for (const [repo, candidates] of byRepo) {
    const known = deployments.get(repo)?.prs;
    const byCommit = new Map<string, Candidate[]>();
    for (const each of candidates) byCommit.set(each.commit, [...(byCommit.get(each.commit) ?? []), each]);
    const isLive = (some: readonly Candidate[]): boolean => some.every((each) => known?.get(prKey(each.number, each.commit)) === true);
    const waiting = [...byCommit.values()].filter((some) => !isLive(some));
    const live = [...byCommit.values()].filter(isLive);
    const chosen = [...inTurns(waiting, RELEASE_WATCH_MAX_COMMITS, round), ...inTurns(live, RELEASE_WATCH_MAX_COMMITS - waiting.length, round)];
    byRepo.set(repo, chosen.flat());
  }
  return byRepo;
}

/**
 * What one repository is asked: the deployment known as live, and each candidate commit's place in it. A commit that
 * several pull requests share is said placed only when all of them are placed alike, else not known, so it is placed.
 */
export function askedOf(repo: string, candidates: readonly Candidate[], known: RepoDeployment | undefined): ReleaseWatchRequestFrame["repos"][number] {
  const commits = new Map<string, (boolean | undefined)[]>();
  for (const each of candidates) commits.set(each.commit, [...(commits.get(each.commit) ?? []), known?.prs.get(prKey(each.number, each.commit)) ?? undefined]);
  return {
    repo,
    ...(known === undefined ? {} : { known: { id: known.id, commit: known.commit } }),
    commits: [...commits].map(([commit, all]) => {
      const live = all.every((each) => each === all[0]) ? all[0] : undefined;
      return { commit, ...(live === undefined ? {} : { live }) };
    }),
  };
}

/** What a repository's answer changes. */
export type Outcome =
  /** Nothing: it could not be read, nothing of it was known, or a new one waits for the rest of its answers. */
  | { readonly kind: "none" }
  /** GitHub has no deployment live there now: nothing of it is known to be live or not, until one is again. */
  | { readonly kind: "gone" }
  /** Pull requests placed in the deployment known already. */
  | { readonly kind: "filled"; readonly prs: Readonly<Record<string, boolean>> }
  /** A deployment not seen before, what is known of it, and the Tasks to tell. */
  | {
      readonly kind: "new";
      readonly deployment: { readonly id: number; readonly commit: string; readonly liveAt: Date };
      readonly prs: Readonly<Record<string, boolean | null>>;
      readonly batch: readonly ReleaseAnnouncementTask[];
    };

/** Decides what an answer changes. Pure: written by `recordAnswer`. */
export function outcomeOf(
  answer: RepoAnswer,
  candidates: readonly Candidate[],
  known: RepoDeployment | undefined,
  now: Date,
): Outcome {
  const deployment = answer.deployment;
  if (answer.error !== undefined || deployment === undefined) return { kind: "none" };
  if (deployment === null) return known !== undefined && known.prs.size > 0 ? { kind: "gone" } : { kind: "none" };
  const placed = new Map(answer.commits.map((each) => [each.commit, each]));
  const prs: Record<string, boolean | null> = {};

  if (known?.id === deployment.id) {
    const filled: Record<string, boolean> = {};
    for (const each of candidates) {
      const key = prKey(each.number, each.commit);
      const live = placed.get(each.commit)?.live;
      if (live !== undefined && (known.prs.get(key) ?? undefined) === undefined) filled[key] = live;
    }
    return Object.keys(filled).length === 0 ? { kind: "none" } : { kind: "filled", prs: filled };
  }

  const liveAt = new Date(deployment.live_at);
  const all = candidates.every((each) => {
    const answered = placed.get(each.commit);
    if (answered?.live === undefined) return false;
    const before = known?.prs.get(prKey(each.number, each.commit)) ?? undefined;
    return known === undefined || before !== undefined || answered.live === false || answered.was !== undefined;
  });
  if (!all && now.getTime() - liveAt.getTime() < WAIT_FOR_ALL_MS) return { kind: "none" };

  for (const [key, live] of known?.prs ?? []) {
    // What was live in the one before stays live when that one is in this one.
    if (live === true && answer.forward === true) prs[key] = true;
    // What was not known to be live there, and is not placed below, stays followed, never said not to be live.
    else if (live !== true) prs[key] = null;
  }
  const shipped = new Map<string, { taskNumber: number; prs: number[] }>();
  for (const each of candidates) {
    const key = prKey(each.number, each.commit);
    const answered = placed.get(each.commit);
    if (answered?.live === undefined) continue;
    prs[key] = answered.live;
    if (known === undefined || !answered.live) continue;
    if (each.recordedAt !== undefined && each.recordedAt.getTime() >= liveAt.getTime()) continue;
    const before = known.prs.get(key) ?? answered.was;
    if (before !== false) continue;
    const task = shipped.get(each.taskId) ?? { taskNumber: each.taskNumber, prs: [] };
    if (!task.prs.includes(each.number)) task.prs.push(each.number);
    shipped.set(each.taskId, task);
  }
  const batch = [...shipped]
    .toSorted(([, a], [, b]) => a.taskNumber - b.taskNumber)
    .map(([taskId, task]) => ({ task_id: taskId, prs: task.prs.toSorted((a, b) => a - b) }));
  return { kind: "new", deployment: { id: deployment.id, commit: deployment.commit, liveAt }, prs, batch };
}

/** The deployments of a repository whose `prs` are kept: its newest two. */
const PRS_KEPT = 2;

/**
 * Writes what an outcome changes; resolves to whether what is live changed. A deployment written before keeps the
 * batch it was written with, so that each Task is told of the same deployment once (`tellDeployment`).
 */
export async function recordAnswer(db: DbPool, repo: string, outcome: Outcome, known: RepoDeployment | undefined): Promise<boolean> {
  if (outcome.kind === "none") return false;
  if (outcome.kind === "gone") {
    if (known === undefined) return false;
    // The row stays, with its batch: a deployment seen again is not told of again.
    await db
      .update(releaseAnnouncements)
      .set({ prs: null })
      .where(and(eq(releaseAnnouncements.repo, repo), eq(releaseAnnouncements.deploymentId, known.id)));
    return true;
  }
  if (outcome.kind === "filled") {
    if (known === undefined) return false;
    await db
      .update(releaseAnnouncements)
      .set({ prs: sql`coalesce(${releaseAnnouncements.prs}, '{}'::jsonb) || ${JSON.stringify(outcome.prs)}::jsonb` })
      .where(and(eq(releaseAnnouncements.repo, repo), eq(releaseAnnouncements.deploymentId, known.id)));
    return true;
  }

  const { deployment } = outcome;
  // A deployment taken as live again after a newer one comes after it: what is live is the newest by `live_at`.
  const liveAt = known !== undefined && known.liveAt.getTime() >= deployment.liveAt.getTime() ? new Date(known.liveAt.getTime() + 1) : deployment.liveAt;
  await db.transaction(async (tx) => {
    await tx
      .insert(releaseAnnouncements)
      .values({
        commit: deployment.commit,
        builtAt: deployment.liveAt.toISOString(),
        tasks: [...outcome.batch],
        repo,
        deploymentId: deployment.id,
        liveAt,
        prs: outcome.prs,
      })
      .onConflictDoUpdate({
        target: [releaseAnnouncements.repo, releaseAnnouncements.deploymentId],
        set: {
          liveAt: sql`greatest(${releaseAnnouncements.liveAt}, ${liveAt})`,
          prs: sql`coalesce(${releaseAnnouncements.prs}, '{}'::jsonb) || ${JSON.stringify(outcome.prs)}::jsonb`,
        },
      });
    const newest = tx
      .select({ id: releaseAnnouncements.deploymentId })
      .from(releaseAnnouncements)
      .where(eq(releaseAnnouncements.repo, repo))
      .orderBy(desc(releaseAnnouncements.liveAt))
      .limit(PRS_KEPT);
    const keptIds = (await newest).flatMap((each) => (each.id === null ? [] : [each.id]));
    await tx
      .update(releaseAnnouncements)
      .set({ prs: null })
      .where(and(eq(releaseAnnouncements.repo, repo), isNotNull(releaseAnnouncements.prs), notInArray(releaseAnnouncements.deploymentId, keptIds)));
  });
  return true;
}

/** Tells the Tasks of a deployment's batch, and their Homes, where it has not been told yet (`tellShipped`). */
export async function tellDeployment(db: DbPool, repo: string, deployment: RepoDeployment, telling: Telling): Promise<void> {
  const at = deployment.commit.slice(0, 7);
  await tellShipped(db, deployment.tasks, `${repo} deployment ${deployment.id}`, {
    workroom: (prs) => `sees ${repo} live at ${at} (${RELEASE_ENVIRONMENT}), with ${prs} of this Task.`,
    home: (listed) => `sees ${repo} live at ${at} (${RELEASE_ENVIRONMENT}). From Tasks here: ${listed}.`,
  }, telling);
}

/**
 * One round: asks a daemon about every followed repository, writes what changed, tells the Tasks of each newest
 * deployment not told yet by this process (`told`: a failure, or one written before a restart, is told again, and
 * `tellShipped` writes each message once), and hands what is live to the pages. A daemon that fails is passed over
 * in the rounds after (`turn`), until each has had its turn. A deployment whose telling failed and that is replaced
 * before the next round is not told.
 */
export async function watchReleasesOnce(options: {
  readonly db: DbPool;
  readonly taskPrs: TaskPrs;
  readonly live: LiveReleaseState;
  /** The server's own repository in lower case, which its image tells. */
  readonly own?: string | undefined;
  readonly now: () => Date;
  /** Which daemon to ask: the turn of the round, counted on by the caller. */
  readonly turn?: number | undefined;
  /** The round's number, counted on by the caller: which repository and pull request is asked of first (`inTurns`). */
  readonly round?: number | undefined;
  /** The deployments (`repo deployment id`) this process has told of. */
  readonly told: Set<string>;
  /** Resolves when the server stops: an answer still awaited is given up, and nothing more is written. */
  readonly halted?: Promise<void> | undefined;
  readonly wakeDepthLimit: number;
  readonly onWritten: (conversationId: string, wakes: boolean) => void;
  readonly onTasksChanged: () => void;
}): Promise<{ readonly failed: boolean }> {
  let stopped = false;
  void options.halted?.then(() => {
    stopped = true;
  });
  let deployments = await readDeployments(options.db);
  publish(options.live, deployments);
  const round = await askAndRecord(options, deployments, () => stopped);
  if (stopped) return { failed: false };
  if (round.changed) {
    deployments = await readDeployments(options.db);
    publish(options.live, deployments);
    options.onTasksChanged();
  }
  for (const [repo, deployment] of deployments) {
    const build = `${repo} deployment ${deployment.id}`;
    if (stopped) break;
    if (options.told.has(build)) continue;
    try {
      // oxlint-disable-next-line no-await-in-loop -- one deployment after the other, each message in a transaction of its own.
      await tellDeployment(options.db, repo, deployment, options);
      options.told.add(build);
    } catch (error) {
      console.error(`Saying what went live of ${repo} failed; the next round tries again:`, error);
    }
  }
  return { failed: round.failed };
}

/** The rounds' own state: which daemon's turn it is, and which deployments were told. One per server process. */
export function releaseRounds(
  options: Omit<Parameters<typeof watchReleasesOnce>[0], "turn" | "round" | "told" | "halted">,
): (halted?: Promise<void>) => Promise<void> {
  let turn = 0;
  let round = 0;
  const told = new Set<string>();
  return async (halted) => {
    const { failed } = await watchReleasesOnce({ ...options, turn, round, told, halted });
    round += 1;
    if (failed) turn += 1;
  };
}

/** The repositories one round asks of, by name in turns: the daemon reads them in this order until its time is up. */
function inThisRound<T>(candidates: ReadonlyMap<string, T>, round: number): [string, T][] {
  return inTurns([...candidates].toSorted(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)), RELEASE_WATCH_MAX_REPOS, round);
}

async function askAndRecord(
  options: Parameters<typeof watchReleasesOnce>[0],
  deployments: ReadonlyMap<string, RepoDeployment>,
  stopped: () => boolean,
): Promise<{ readonly failed: boolean; readonly changed: boolean }> {
  const watchers = options.taskPrs.releaseWatchers?.() ?? [];
  if (watchers.length === 0 || options.taskPrs.watchReleases === undefined) return { failed: false, changed: false };
  const round = options.round ?? 0;
  const candidates = inThisRound(await candidatesOf(options.db, deployments, { now: options.now(), own: options.own, round }), round);
  if (candidates.length === 0) return { failed: false, changed: false };

  const runnerId = watchers[(options.turn ?? 0) % watchers.length]!;
  let answer: ReleaseWatchFrame | undefined;
  try {
    const answering = options.taskPrs.watchReleases(runnerId, { repos: candidates.map(([repo, some]) => askedOf(repo, some, deployments.get(repo))) });
    answer = await (options.halted === undefined ? answering : Promise.race([answering, options.halted.then(() => undefined)]));
  } catch {
    return { failed: true, changed: false };
  }
  if (answer === undefined || stopped()) return { failed: false, changed: false };
  const asked = new Map(candidates);
  let changed = false;
  let failed = false;
  for (const each of answer.repos) {
    const repo = each.repo.toLowerCase();
    const some = asked.get(repo);
    if (some === undefined) continue;
    asked.delete(repo);
    if (each.error !== undefined) failed = true;
    const known = deployments.get(repo);
    if (stopped()) break;
    try {
      // oxlint-disable-next-line no-await-in-loop -- one repository after the other, each in transactions of its own.
      if (await recordAnswer(options.db, repo, outcomeOf(each, some, known, options.now()), known)) changed = true;
    } catch (error) {
      console.error(`Recording what is live of ${repo} failed:`, error);
    }
  }
  return { failed, changed };
}
