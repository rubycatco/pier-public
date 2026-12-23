import { asc, desc, eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { RELEASE_WATCH_MAX_COMMITS, RELEASE_WATCH_MAX_REPOS, type ReleaseWatchFrame, type ReleaseWatchRequestFrame, type TaskMergedPrDto } from "@pier/shared/protocol";

import type { Database, DbPool } from "../db/client.ts";
import { messages, releaseAnnouncements, tasks } from "../db/schema.ts";
import { createConversation, createPgliteDatabase, seedWorkspace, type Workspace } from "../db/testing.ts";
import { createApp } from "../http/app.ts";
import { apiClient } from "../http/testing.ts";
import { findOwed } from "../obligations/owed.ts";
import { createLiveReleases, prKey, type LiveReleaseState, type RuntimeRelease } from "../release.ts";
import { recordPrResults, startPrWatch } from "./prWatch.ts";
import {
  FOLLOW_DAYS,
  inTurns,
  outcomeOf,
  recordAnswer,
  releaseRounds,
  WAIT_FOR_ALL_MS,
  watchReleasesOnce,
  type Candidate,
  type RepoDeployment,
} from "./releaseWatch.ts";
import type { TaskPrs } from "./taskPrs.ts";

const REPO = "acme/shop";
const sha = (digit: string): string => digit.repeat(40);
const OLD = sha("a");
const NEW = sha("b");
const M1 = sha("1");
const M2 = sha("2");
const M3 = sha("3");

const at = (iso: string): Date => new Date(iso);
const DEPLOYED_AT = "2026-12-19T11:30:00.000Z";
/** A merged pull request of any repository. */
const pull = (repo: string, n: number, commit: string): TaskMergedPrDto => ({ repo, number: n, url: `https://github.com/${repo}/pull/${n}`, merge_commit: commit });
/** A merged pull request as a Task records it; the repository's case differs on purpose. */
const merged = (number: number, commit: string, recordedAt?: string): TaskMergedPrDto & { recorded_at?: string } => ({
  repo: "Acme/Shop",
  number,
  url: `https://github.com/acme/shop/pull/${number}`,
  merge_commit: commit,
  ...(recordedAt === undefined ? {} : { recorded_at: recordedAt }),
});

describe("what an answer changes", () => {
  const candidate = (number: number, commit: string, recordedAt?: string): Candidate => ({
    taskId: `task-${number}`,
    taskNumber: number,
    number,
    commit,
    ...(recordedAt === undefined ? {} : { recordedAt: at(recordedAt) }),
  });
  const known = (prs: Record<string, boolean>): RepoDeployment => ({ id: 7, commit: OLD, liveAt: at("2026-12-19T10:00:00.000Z"), prs: new Map(Object.entries(prs)), tasks: [] });
  const deployment = { id: 8, commit: NEW, live_at: DEPLOYED_AT };
  const soon = at("2026-12-19T11:32:00.000Z");

  it("takes the first deployment seen as where it starts, telling no one", () => {
    const outcome = outcomeOf({ repo: REPO, deployment, commits: [{ commit: M1, live: true }] }, [candidate(1, M1)], undefined, soon);
    expect(outcome).toEqual({ kind: "new", deployment: { id: 8, commit: NEW, liveAt: at(DEPLOYED_AT) }, prs: { [prKey(1, M1)]: true }, batch: [] });
  });

  it("tells of a pull request known not to be in the one before, recorded before this one went live", () => {
    const outcome = outcomeOf(
      { repo: REPO, deployment, forward: true, commits: [{ commit: M1, live: true }, { commit: M2, live: true }, { commit: M3, live: false }] },
      // 11:30 live, 11:31 done, 11:32 read: only placed.
      [candidate(1, M1, "2026-12-19T11:00:00.000Z"), candidate(2, M2, "2026-12-19T11:31:00.000Z"), candidate(3, M3)],
      known({ [prKey(1, M1)]: false, [prKey(2, M2)]: false, [prKey(9, sha("9"))]: true }),
      soon,
    );
    expect(outcome).toMatchObject({
      kind: "new",
      // What the one before had stays, since it is in this one.
      prs: { [prKey(1, M1)]: true, [prKey(2, M2)]: true, [prKey(3, M3)]: false, [prKey(9, sha("9"))]: true },
      batch: [{ task_id: "task-1", prs: [1] }],
    });
  });

  it("asks of the one before for a pull request not known in it, and tells of it only when it was not there", () => {
    const before = known({});
    const answer = (was: boolean | undefined): ReleaseWatchFrame["repos"][number] => ({
      repo: REPO,
      deployment,
      forward: true,
      commits: [{ commit: M1, live: true, ...(was === undefined ? {} : { was }) }],
    });
    expect(outcomeOf(answer(true), [candidate(1, M1)], before, soon)).toMatchObject({ kind: "new", batch: [] });
    expect(outcomeOf(answer(false), [candidate(1, M1)], before, soon)).toMatchObject({ kind: "new", batch: [{ task_id: "task-1", prs: [1] }] });
    // Not known in the one before: it waits for that, and after the wait tells no one of it.
    expect(outcomeOf(answer(undefined), [candidate(1, M1)], before, soon)).toEqual({ kind: "none" });
    const late = new Date(at(DEPLOYED_AT).getTime() + WAIT_FOR_ALL_MS);
    expect(outcomeOf(answer(undefined), [candidate(1, M1)], before, late)).toMatchObject({ kind: "new", prs: { [prKey(1, M1)]: true }, batch: [] });
  });

  it("writes nothing of a new deployment until every pull request asked about is placed in it", () => {
    const before = known({ [prKey(1, M1)]: false, [prKey(2, M2)]: false });
    const some = [candidate(1, M1), candidate(2, M2)];
    expect(outcomeOf({ repo: REPO, deployment, forward: true, commits: [{ commit: M1, live: true }, { commit: M2 }] }, some, before, soon)).toEqual({ kind: "none" });
    expect(outcomeOf({ repo: REPO, deployment, forward: true, commits: [{ commit: M1, live: true }, { commit: M2, live: true }] }, some, before, soon)).toMatchObject({
      kind: "new",
      batch: [{ task_id: "task-1", prs: [1] }, { task_id: "task-2", prs: [2] }],
    });
  });

  it("fills in, of the deployment known, only what it did not know, and nothing of what could not be read", () => {
    const same = { id: 7, commit: OLD, live_at: "2026-12-19T10:00:00.000Z" };
    const before = known({ [prKey(1, M1)]: false });
    expect(outcomeOf({ repo: REPO, deployment: same, commits: [{ commit: M1, live: true }, { commit: M2, live: false }, { commit: M3 }] }, [candidate(1, M1), candidate(2, M2), candidate(3, M3)], before, soon)).toEqual({
      kind: "filled",
      prs: { [prKey(2, M2)]: false },
    });
    expect(outcomeOf({ repo: REPO, commits: [], error: "gh said: no" }, [candidate(1, M1)], before, soon)).toEqual({ kind: "none" });
    // No deployment live puts aside what was known, once; a read that failed does not.
    expect(outcomeOf({ repo: REPO, deployment: null, commits: [] }, [candidate(1, M1)], before, soon)).toEqual({ kind: "gone" });
    expect(outcomeOf({ repo: REPO, deployment: null, commits: [] }, [candidate(1, M1)], known({}), soon)).toEqual({ kind: "none" });
  });
});

describe("taking turns", () => {
  it("starts each round one further on, and past the cap gives each its place in a window and first in it", () => {
    const items = Array.from({ length: 40 }, (_, n) => n);
    const rounds = Array.from({ length: 200 }, (_, round) => inTurns(items, 20, round));
    expect(rounds.every((each) => each.length === 20)).toBe(true);
    expect(new Set(rounds.map((each) => each[0]))).toEqual(new Set(items));
    expect(new Set(rounds.slice(0, 3).flat())).toEqual(new Set(items));
    expect([0, 1, 2, 3].map((round) => inTurns(["a", "b", "c"], 20, round)[0])).toEqual(["a", "b", "c", "a"]);
    expect(inTurns(items, 0, 3)).toEqual([]);
  });
});

describe("following another repository's deployments", () => {
  let database: Database;
  let db: DbPool;
  let workspace: Workspace;
  /** What the daemon finds on GitHub for the next round: the live deployment, and which commits are in which. */
  let github: { deployment: { id: number; commit: string; live_at: string } | null; inside: Map<string, Set<string>>; unreadable: Set<string>; failing?: boolean };
  let asked: ReleaseWatchRequestFrame["repos"][];
  let live: LiveReleaseState;
  let told: Set<string>;
  let tasksChanged: number;

  const placed = (commit: string, deployed: string): boolean | undefined =>
    github.unreadable.has(commit) ? undefined : commit === deployed || (github.inside.get(deployed)?.has(commit) ?? false);
  /** Answers as the daemon's releaseWatch.ts does, from `github`. */
  const daemon: TaskPrs = {
    ask: () => Promise.reject(new Error("not asked")),
    canAsk: () => true,
    watch: () => Promise.reject(new Error("not asked")),
    canWatch: () => false,
    ready: () => {},
    answered: () => {},
    disconnected: () => {},
    releaseWatchers: () => ["runner"],
    watchReleases: async (_runnerId, request) => {
      asked.push(request.repos);
      const frame: ReleaseWatchFrame = {
        type: "release:watch",
        request_id: "r",
        repos: request.repos.map((repo) => {
          const now = github.deployment;
          if (github.failing === true) return { repo: repo.repo, commits: [], error: "gh said: no" };
          if (now === null) return { repo: repo.repo, deployment: null, commits: [] };
          if (repo.known?.id === now.id) {
            return { repo: repo.repo, deployment: now, commits: repo.commits.filter((each) => each.live === undefined).map(({ commit }) => ({ commit, live: placed(commit, now.commit) })) };
          }
          const forward = repo.known === undefined ? undefined : placed(repo.known.commit, now.commit);
          return {
            repo: repo.repo,
            deployment: now,
            ...(forward === undefined ? {} : { forward }),
            commits: repo.commits.map(({ commit, live: before }) => {
              const inNew = before === true && forward === true ? true : placed(commit, now.commit);
              const inOld = repo.known !== undefined && before === undefined && inNew === true ? placed(commit, repo.known.commit) : undefined;
              return { commit, ...(inNew === undefined ? {} : { live: inNew }), ...(inOld === undefined ? {} : { was: inOld }) };
            }),
          };
        }),
      };
      return frame;
    },
  };

  const round = (now = "2026-12-19T12:00:00.000Z", own?: string) =>
    watchReleasesOnce({ db, taskPrs: daemon, live, own, now: () => at(now), told, wakeDepthLimit: 4, onWritten: () => {}, onTasksChanged: () => (tasksChanged += 1) });

  async function task(homeId: string, mergedPrs: readonly (TaskMergedPrDto & { recorded_at?: string })[]): Promise<{ id: string; ref: string; workroomId: string }> {
    return db.transaction(async (tx) => {
      const workroom = await createConversation(tx, { kind: "task", parentConversationId: homeId });
      const [row] = await tx
        .insert(tasks)
        .values({ workroomConversationId: workroom.id, title: "Work", status: "done", createdBy: workspace.ownerId, mergedPrs: [...mergedPrs], updatedAt: at("2026-12-19T09:00:00.000Z") })
        .returning({ id: tasks.id, number: tasks.taskNumber });
      return { id: row!.id, ref: `T-${row!.number}`, workroomId: workroom.id };
    });
  }

  /** The agent's Task, still open, whose workroom was told at `saidAt` that `number` was merged as `commit`. */
  async function openTask(number: number, commit: string, saidAt: string): Promise<{ id: string; ref: string; workroomId: string }> {
    const open = await task(workspace.channelId, []);
    await db.update(tasks).set({ status: "in_progress", assigneeId: workspace.agentId }).where(eq(tasks.id, open.id));
    const url = `https://github.com/acme/shop/pull/${number}`;
    await recordPrResults(db, { taskId: open.id, prs: [{ repo: "Acme/Shop", number, url, state: "merged", head: sha("f"), merge_commit: commit }], askedAt: at(saidAt), wakeDepthLimit: 4 });
    await db.update(messages).set({ createdAt: at(saidAt) }).where(eq(messages.conversationId, open.workroomId));
    return open;
  }

  const said = async (conversationId: string) =>
    (await db.select({ content: messages.content }).from(messages).where(eq(messages.conversationId, conversationId)).orderBy(asc(messages.convSeq))).map((row) => row.content);

  const notLive = async (release?: RuntimeRelease) => {
    const api = apiClient(createApp({ db, isDraining: () => false, release, liveReleases: live.current }));
    const answer = (await api.tasks(workspace.owner, "?status=done&undeployed=true")).body;
    return { tracked: answer.release_tracked, refs: answer.tasks.map((each) => each.ref), prs: answer.tasks.flatMap((each) => each.merged_prs ?? []) };
  };

  beforeEach(async () => {
    database = await createPgliteDatabase();
    db = database.db;
    workspace = await db.transaction((tx) => seedWorkspace(tx));
    github = { deployment: null, inside: new Map(), unreadable: new Set() };
    asked = [];
    live = createLiveReleases(undefined);
    told = new Set();
    tasksChanged = 0;
  });
  afterEach(async () => {
    await database.close();
  });

  it("says in the Task's Home and workroom when its pull request goes live, and keeps the Board's not-live list, with no manifest of its own", async () => {
    const shipped = await task(workspace.channelId, [merged(12, M1, "2026-12-19T09:00:00.000Z")]);
    const quiet = await task(workspace.channelId, [merged(13, M2, "2026-12-19T09:00:00.000Z")]);

    // The first deployment seen: where it starts. Nothing is said, and the open pages are told what is live.
    github.deployment = { id: 7, commit: OLD, live_at: "2026-12-19T10:00:00.000Z" };
    await round();
    expect(asked[0]).toEqual([{ repo: "acme/shop", commits: [{ commit: M2 }, { commit: M1 }] }]);
    expect(tasksChanged).toBe(1);
    expect(await notLive()).toMatchObject({ tracked: true, refs: [quiet.ref, shipped.ref] });
    expect(await said(workspace.channelId)).toEqual([]);

    // M1 goes live with the next one; M2 does not.
    github.deployment = { id: 8, commit: NEW, live_at: DEPLOYED_AT };
    github.inside.set(NEW, new Set([OLD, M1]));
    await round();
    expect(asked[1]).toEqual([{ repo: "acme/shop", known: { id: 7, commit: OLD }, commits: [{ commit: M2, live: false }, { commit: M1, live: false }] }]);
    expect(await said(shipped.workroomId)).toEqual([`sees acme/shop live at bbbbbbb (production), with PR #12 of this Task.`]);
    expect(await said(workspace.channelId)).toEqual([`sees acme/shop live at bbbbbbb (production). From Tasks here: ${shipped.ref} (PR #12).`]);
    expect(await said(quiet.workroomId)).toEqual([]);
    const board = await notLive();
    expect(board.refs).toEqual([quiet.ref]);
    expect(board.prs).toEqual([{ ...merged(13, M2), deployed: false }]);

    // Read again, and after a restart (nothing told yet in this process): nothing is said twice.
    await round();
    told = new Set();
    await round();
    expect(await said(workspace.channelId)).toHaveLength(1);
    expect(await said(shipped.workroomId)).toHaveLength(1);
    expect(asked[3]).toEqual([{ repo: "acme/shop", known: { id: 8, commit: NEW }, commits: [{ commit: M2, live: false }, { commit: M1, live: true }] }]);

    // Rolled back: a new deployment of the old commit. Nothing is said; the Board has both again, and is told so.
    const before = tasksChanged;
    github.deployment = { id: 9, commit: OLD, live_at: "2026-12-19T13:00:00.000Z" };
    await round("2026-12-19T13:02:00.000Z");
    expect(tasksChanged).toBe(before + 1);
    expect((await notLive()).refs).toEqual([quiet.ref, shipped.ref]);
    expect(await said(workspace.channelId)).toHaveLength(1);
  });

  it("tells an open Task of the pull request its workroom saw merged, and wakes its agent", async () => {
    const open = await openTask(12, M1, "2026-12-19T10:30:00.000Z");
    github.deployment = { id: 7, commit: OLD, live_at: "2026-12-19T10:00:00.000Z" };
    await round("2026-12-19T10:31:00.000Z");
    expect(asked[0]).toEqual([{ repo: "acme/shop", commits: [{ commit: M1 }] }]);
    expect(await said(open.workroomId)).toHaveLength(1);

    github.deployment = { id: 8, commit: NEW, live_at: DEPLOYED_AT };
    github.inside.set(NEW, new Set([OLD, M1]));
    const written: [string, boolean][] = [];
    const next = () =>
      watchReleasesOnce({ db, taskPrs: daemon, live, now: () => at("2026-12-19T11:32:00.000Z"), told, wakeDepthLimit: 4, onWritten: (id, wakes) => written.push([id, wakes]), onTasksChanged: () => {} });
    await next();
    expect((await said(open.workroomId)).at(-1)).toBe("sees acme/shop live at bbbbbbb (production), with PR #12 of this Task.");
    expect(await said(workspace.channelId)).toEqual([`sees acme/shop live at bbbbbbb (production). From Tasks here: ${open.ref} (PR #12).`]);
    expect(written).toEqual([[open.workroomId, true], [workspace.channelId, false]]);
    const [last] = await db.select().from(messages).where(eq(messages.conversationId, open.workroomId)).orderBy(desc(messages.convSeq)).limit(1);
    expect((await findOwed(db, 4)).find((owed) => owed.conversationId === open.workroomId)?.causes.map((cause) => cause.id)).toContain(last!.id);

    // Read again, and after a restart: the same deployment is told of once.
    await next();
    told = new Set();
    await next();
    expect(written).toHaveLength(2);
  });

  it("says nothing to an open Task told of its merge only after the deployment that has it", async () => {
    github.deployment = { id: 7, commit: OLD, live_at: "2026-12-19T10:00:00.000Z" };
    await openTask(13, M2, "2026-12-19T10:30:00.000Z");
    await round("2026-12-19T10:31:00.000Z");
    // 11:30 live, the merge told 11:31, read 11:32: only placed, as for a Task done then.
    const late = await openTask(12, M1, "2026-12-19T11:31:00.000Z");
    github.deployment = { id: 8, commit: NEW, live_at: DEPLOYED_AT };
    github.inside.set(NEW, new Set([OLD, M1]));
    await round("2026-12-19T11:32:00.000Z");
    expect(await said(late.workroomId)).toHaveLength(1);
    expect(await said(workspace.channelId)).toEqual([]);
    expect(live.current().get("acme/shop")?.prs.get(prKey(12, M1))).toBe(true);
  });

  it("says nothing it cannot tell: an unplaced pull request is not 'not live', and one done after the deployment is only placed", async () => {
    github.deployment = { id: 7, commit: OLD, live_at: "2026-12-19T10:00:00.000Z" };
    const unknown = await task(workspace.channelId, [merged(12, M1)]);
    const out = await task(workspace.channelId, [merged(14, M3)]);
    github.unreadable.add(M1);
    // The first deployment waits for every answer, then is written without the one it could not place.
    await round("2026-12-19T10:01:00.000Z");
    expect(await db.select().from(releaseAnnouncements)).toHaveLength(0);
    await round("2026-12-19T10:31:00.000Z");
    expect((await notLive()).refs).toEqual([out.ref]);
    const api = apiClient(createApp({ db, isDraining: () => false, liveReleases: live.current }));
    expect((await api.task(workspace.owner, unknown.ref)).body.task.merged_prs).toEqual([merged(12, M1)]);

    // 11:30 live, the Task done 11:31, read 11:32: placed, and nothing said.
    github.unreadable.clear();
    github.deployment = { id: 8, commit: NEW, live_at: DEPLOYED_AT };
    github.inside.set(NEW, new Set([OLD, M2]));
    const late = await task(workspace.channelId, [merged(13, M2, "2026-12-19T11:31:00.000Z")]);
    await round("2026-12-19T11:32:00.000Z");
    expect(asked.at(-1)).toEqual([{ repo: "acme/shop", known: { id: 7, commit: OLD }, commits: [{ commit: M2 }, { commit: M3, live: false }, { commit: M1 }] }]);
    expect(await said(late.workroomId)).toEqual([]);
    expect(await said(workspace.channelId)).toEqual([]);
    expect((await notLive()).refs).toEqual([out.ref, unknown.ref]);
    expect((await api.task(workspace.owner, late.ref)).body.task.merged_prs).toEqual([{ ...merged(13, M2), deployed: true }]);
  });

  it("waits for every pull request of a new deployment, then says it once in full", async () => {
    github.deployment = { id: 7, commit: OLD, live_at: "2026-12-19T10:00:00.000Z" };
    const one = await task(workspace.channelId, [merged(12, M1)]);
    const two = await task(workspace.channelId, [merged(13, M2)]);
    await round("2026-12-19T10:01:00.000Z");

    github.deployment = { id: 8, commit: NEW, live_at: DEPLOYED_AT };
    github.inside.set(NEW, new Set([OLD, M1, M2]));
    github.unreadable.add(M2);
    await round("2026-12-19T11:32:00.000Z");
    expect(await said(workspace.channelId)).toEqual([]);
    expect(await db.select().from(releaseAnnouncements)).toHaveLength(1);

    github.unreadable.clear();
    await round("2026-12-19T11:34:00.000Z");
    expect(await said(workspace.channelId)).toEqual([`sees acme/shop live at bbbbbbb (production). From Tasks here: ${one.ref} (PR #12), ${two.ref} (PR #13).`]);
  });

  it("follows only other repositories, and those of Tasks changed lately or with a pull request not live", async () => {
    const own: RuntimeRelease = {
      build: { version: "v1.0.0", commit: OLD, built_at: "2026-12-19T09:00:00.000Z" },
      repo: "Acme/Shop",
      previous_commit: null,
      added_pr_count: 0,
      pull_requests: [{ number: 12, commit: M1, notes: [] }],
      checkpoints: {},
    };
    live = createLiveReleases(own);
    await task(workspace.channelId, [merged(12, M1), { repo: "acme/blog", number: 3, url: "https://github.com/acme/blog/pull/3", merge_commit: M3 }]);
    github.deployment = { id: 7, commit: OLD, live_at: "2026-12-19T10:00:00.000Z" };
    await round("2026-12-19T10:01:00.000Z", "acme/shop");
    expect(asked[0]).toEqual([{ repo: "acme/blog", commits: [{ commit: M3 }] }]);
    // Its own repository's pull request is live by its image; the other's is not live.
    expect((await notLive(own)).prs).toEqual([{ ...merged(12, M1), deployed: true }, { repo: "acme/blog", number: 3, url: "https://github.com/acme/blog/pull/3", merge_commit: M3, deployed: false }]);

    // Long after the Task last changed, the repository is followed only while one of its pull requests is not live.
    const later = new Date(at("2026-12-19T10:00:00.000Z").getTime() + (FOLLOW_DAYS + 1) * 24 * 60 * 60_000).toISOString();
    await round(later, "acme/shop");
    expect(asked[1]).toEqual([{ repo: "acme/blog", known: { id: 7, commit: OLD }, commits: [{ commit: M3, live: false }] }]);
    github.inside.set(NEW, new Set([OLD, M3]));
    github.deployment = { id: 8, commit: NEW, live_at: later };
    await round(later, "acme/shop");
    await round(later, "acme/shop");
    expect(asked).toHaveLength(3);
  });

  it("takes repositories and pull requests in turns, so a slow one is not always first and none past the cap is left out", async () => {
    const options = { db, taskPrs: daemon, live, now: () => at("2026-12-19T10:00:00.000Z"), told, wakeDepthLimit: 4, onWritten: () => {}, onTasksChanged: () => {} };
    await task(workspace.channelId, [pull("acme/b", 1, M1), pull("acme/a", 2, M2)]);
    await watchReleasesOnce({ ...options, round: 0 });
    await watchReleasesOnce({ ...options, round: 1 });
    expect(asked.map((each) => each.map(({ repo }) => repo))).toEqual([["acme/a", "acme/b"], ["acme/b", "acme/a"]]);

    asked = [];
    const repos = Array.from({ length: RELEASE_WATCH_MAX_REPOS + 5 }, (_, n) => `acme/r${String(n).padStart(2, "0")}`);
    const commits = Array.from({ length: RELEASE_WATCH_MAX_COMMITS + 5 }, (_, n) => (n + 1).toString(16).padStart(40, "0"));
    await task(workspace.channelId, [...repos.map((repo, n) => pull(repo, n + 1, M1)), ...commits.map((commit, n) => pull("acme/many", n + 1, commit))]);
    await watchReleasesOnce({ ...options, round: 0 });
    await watchReleasesOnce({ ...options, round: 1 });
    expect(asked.map((each) => each.length)).toEqual([RELEASE_WATCH_MAX_REPOS, RELEASE_WATCH_MAX_REPOS]);
    expect(new Set(asked.flat().map((each) => each.repo))).toEqual(new Set([...repos, "acme/a", "acme/b", "acme/many"]));
    const many = asked.flat().filter((each) => each.repo === "acme/many");
    expect(many.every((each) => each.commits.length <= RELEASE_WATCH_MAX_COMMITS)).toBe(true);
    expect(new Set(many.flatMap((each) => each.commits.map(({ commit }) => commit)))).toEqual(new Set(commits));
  });

  it("asks of every pull request not known to be live whatever the round, so a new deployment tells of it", async () => {
    const commits = Array.from({ length: 2 * RELEASE_WATCH_MAX_COMMITS - 1 }, (_, n) => (n + 1).toString(16).padStart(40, "0"));
    const waiting = await task(workspace.channelId, [merged(1, M1)]);
    await task(workspace.channelId, commits.map((commit, n) => merged(n + 2, commit)));
    const prs = Object.fromEntries([[prKey(1, M1), false], ...commits.map((commit, n) => [prKey(n + 2, commit), true] as const)]);
    await db.insert(releaseAnnouncements).values({ commit: OLD, builtAt: "2026-12-19T10:00:00.000Z", tasks: [], repo: "acme/shop", deploymentId: 7, liveAt: at("2026-12-19T10:00:00.000Z"), prs });
    github.deployment = { id: 8, commit: NEW, live_at: DEPLOYED_AT };
    github.inside.set(NEW, new Set([OLD, M1]));
    await watchReleasesOnce({ db, taskPrs: daemon, live, now: () => at("2026-12-19T12:00:00.000Z"), round: 1, told, wakeDepthLimit: 4, onWritten: () => {}, onTasksChanged: () => {} });
    expect(asked[0]?.[0]?.commits).toHaveLength(RELEASE_WATCH_MAX_COMMITS);
    expect(asked[0]?.[0]?.commits).toContainEqual({ commit: M1, live: false });
    expect(await said(waiting.workroomId)).toEqual([`sees acme/shop live at bbbbbbb (production), with PR #1 of this Task.`]);
  });

  it("keeps two deployments of one commit at one second apart, in one repository or two, and beside a server build", async () => {
    const outcome = (id: number) => ({ kind: "new", deployment: { id, commit: OLD, liveAt: at(DEPLOYED_AT) }, prs: {}, batch: [] }) as const;
    await db.insert(releaseAnnouncements).values({ commit: OLD, builtAt: DEPLOYED_AT, tasks: [] });
    expect(await recordAnswer(db, "acme/shop", outcome(7), undefined)).toBe(true);
    expect(await recordAnswer(db, "acme/fork", outcome(7), undefined)).toBe(true);
    expect(await recordAnswer(db, "acme/shop", outcome(8), undefined)).toBe(true);
    const rows = await db.select({ repo: releaseAnnouncements.repo, id: releaseAnnouncements.deploymentId }).from(releaseAnnouncements);
    expect(rows.map((row) => `${row.repo} ${row.id}`).toSorted()).toEqual(["acme/fork 7", "acme/shop 7", "acme/shop 8", "null null"]);
  });

  it("puts aside what it knew when GitHub has no deployment live, and says nothing again when one is back", async () => {
    const pending = await task(workspace.channelId, [merged(12, M1, "2026-12-19T09:00:00.000Z")]);
    github.deployment = { id: 7, commit: OLD, live_at: "2026-12-19T10:00:00.000Z" };
    await round();
    expect((await notLive()).refs).toEqual([pending.ref]);

    // A read that fails changes nothing; GitHub saying there is none live takes the Task off the list, and says so.
    github.failing = true;
    let before = tasksChanged;
    await round();
    expect(tasksChanged).toBe(before);
    expect((await notLive()).refs).toEqual([pending.ref]);
    github.failing = false;
    github.deployment = null;
    await round();
    expect(tasksChanged).toBe(before + 1);
    expect((await notLive()).refs).toEqual([]);
    await round();
    expect(tasksChanged).toBe(before + 1);

    // The same deployment back: placed again, and nothing said.
    github.deployment = { id: 7, commit: OLD, live_at: "2026-12-19T10:00:00.000Z" };
    before = tasksChanged;
    await round();
    expect(tasksChanged).toBe(before + 1);
    expect((await notLive()).refs).toEqual([pending.ref]);
    expect(await said(pending.workroomId)).toEqual([]);

    // Gone again, then a new one with it: told once, as it was not in the one before.
    github.deployment = null;
    await round();
    github.deployment = { id: 8, commit: NEW, live_at: DEPLOYED_AT };
    github.inside.set(NEW, new Set([OLD, M1]));
    await round();
    await round();
    expect((await notLive()).refs).toEqual([]);
    expect(await said(pending.workroomId)).toEqual([`sees acme/shop live at bbbbbbb (production), with PR #12 of this Task.`]);
    expect(await said(workspace.channelId)).toHaveLength(1);
  });

  it("gives up an answer still awaited when the watch stops, and writes nothing after", async () => {
    await task(workspace.channelId, [merged(12, M1)]);
    const called = Promise.withResolvers<void>();
    const never = Promise.withResolvers<ReleaseWatchFrame>();
    const stalled: TaskPrs = {
      ...daemon,
      watchReleases: () => {
        called.resolve();
        return never.promise;
      },
    };
    const rounds = releaseRounds({ db, taskPrs: stalled, live, now: () => at("2026-12-19T10:01:00.000Z"), wakeDepthLimit: 4, onWritten: () => {}, onTasksChanged: () => {} });
    const watching = startPrWatch({ db, taskPrs: stalled, wakeDepthLimit: 4, now: () => new Date(), onWritten: () => {}, intervalMs: 5, alsoEachRound: rounds });
    await called.promise;
    // Stopping does not wait for the answer, which comes only after.
    await watching.stop();
    never.resolve({ type: "release:watch", request_id: "r", repos: [{ repo: "acme/shop", deployment: { id: 7, commit: OLD, live_at: "2026-12-19T10:00:00.000Z" }, commits: [{ commit: M1, live: false }] }] });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(await db.select().from(releaseAnnouncements)).toEqual([]);
  }, 20_000);

  it("asks of every Task's pull request of a commit it asks of, so an older Task sharing one is told too", async () => {
    const commits = Array.from({ length: RELEASE_WATCH_MAX_COMMITS }, (_, n) => (n + 1).toString(16).padStart(40, "0"));
    const older = await task(workspace.channelId, [merged(1, commits[0]!)]);
    const newer = await task(workspace.channelId, commits.map((commit, n) => merged(n + 1, commit)));
    const prs = Object.fromEntries(commits.map((commit, n) => [prKey(n + 1, commit), false]));
    await db.insert(releaseAnnouncements).values({ commit: OLD, builtAt: "2026-12-19T10:00:00.000Z", tasks: [], repo: "acme/shop", deploymentId: 7, liveAt: at("2026-12-19T10:00:00.000Z"), prs });
    github.deployment = { id: 8, commit: NEW, live_at: DEPLOYED_AT };
    github.inside.set(NEW, new Set([OLD, commits[0]!]));
    await round();
    expect(asked[0]?.[0]?.commits).toHaveLength(RELEASE_WATCH_MAX_COMMITS);
    expect(await said(older.workroomId)).toEqual([`sees acme/shop live at bbbbbbb (production), with PR #1 of this Task.`]);
    expect(await said(newer.workroomId)).toEqual([`sees acme/shop live at bbbbbbb (production), with PR #1 of this Task.`]);
  });

  it("keeps following a pull request left out of a new deployment's round, without saying it is not live", async () => {
    const commits = Array.from({ length: RELEASE_WATCH_MAX_COMMITS + 1 }, (_, n) => (n + 1).toString(16).padStart(40, "0"));
    const keys = commits.map((commit, n) => prKey(n + 1, commit));
    await task(workspace.channelId, commits.map((commit, n) => merged(n + 1, commit)));
    await db.insert(releaseAnnouncements).values({ commit: OLD, builtAt: "2026-12-19T10:00:00.000Z", tasks: [], repo: "acme/shop", deploymentId: 7, liveAt: at("2026-12-19T10:00:00.000Z"), prs: Object.fromEntries(keys.map((key) => [key, false])) });
    // Long after the Task last changed: it is followed only for what is not known to be live.
    const later = new Date(at("2026-12-19T09:00:00.000Z").getTime() + (FOLLOW_DAYS + 1) * 24 * 60 * 60_000);
    github.deployment = { id: 8, commit: NEW, live_at: later.toISOString() };
    github.inside.set(NEW, new Set([OLD]));
    const options = { db, taskPrs: daemon, live, now: () => later, told, wakeDepthLimit: 4, onWritten: () => {}, onTasksChanged: () => {} };
    const placedIn8 = async () => (await db.select({ prs: releaseAnnouncements.prs }).from(releaseAnnouncements).where(eq(releaseAnnouncements.deploymentId, 8)))[0]?.prs ?? {};
    await watchReleasesOnce({ ...options, round: 0 });
    const left = Object.entries(await placedIn8()).filter(([, value]) => value === null).map(([key]) => key);
    expect(left).toHaveLength(1);
    expect(Object.keys(await placedIn8())).toHaveLength(keys.length);
    // Not live yet for the Board only where placed.
    expect((await notLive()).prs.filter((pr) => pr.deployed === false)).toHaveLength(RELEASE_WATCH_MAX_COMMITS);
    await watchReleasesOnce({ ...options, round: 1 });
    expect(asked[1]?.[0]?.commits.map(({ commit }) => commit)).toContain(commits[keys.indexOf(left[0]!)]);
    expect(Object.values(await placedIn8()).filter((value) => value === null)).toHaveLength(0);
  });

  it.each(["in a newer Task", "after it in the same Task"])("places a merge commit again when another pull request of it comes in later, %s", async (where) => {
    // T-1305:34: one placed, the other not; the commit was asked about as placed, and the other was never placed.
    github.deployment = { id: 7, commit: OLD, live_at: "2026-12-19T10:00:00.000Z" };
    github.inside.set(OLD, new Set([M1]));
    const first = await task(workspace.channelId, [merged(1, M1)]);
    await round();
    if (where === "in a newer Task") await task(workspace.channelId, [merged(2, M1)]);
    else await db.update(tasks).set({ mergedPrs: [merged(1, M1), merged(2, M1)] }).where(eq(tasks.id, first.id));
    await round();
    expect(asked[1]).toEqual([{ repo: "acme/shop", known: { id: 7, commit: OLD }, commits: [{ commit: M1 }] }]);
    const [row] = await db.select({ prs: releaseAnnouncements.prs }).from(releaseAnnouncements);
    expect(row?.prs).toEqual({ [prKey(1, M1)]: true, [prKey(2, M1)]: true });
    await round();
    expect(asked[2]).toEqual([{ repo: "acme/shop", known: { id: 7, commit: OLD }, commits: [{ commit: M1, live: true }] }]);
  });
});
