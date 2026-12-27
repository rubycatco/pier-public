import { QueryClient, QueryObserver } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { BackgroundOrigin, ConversationBackgroundDto, RunsResponse, TaskDto, TasksResponse } from "@pier/shared/protocol";

import { currentFetchCause } from "../api/fetchCause.ts";
import { backgroundTaskLinksUnchanged, syncBackgroundLinksAfterTaskUpdate } from "./backgroundLinks.ts";
import { createQueryRefresher, LIVE_RUNS, queryPrefix } from "./queryRefresh.ts";

const bg = (origin?: Omit<BackgroundOrigin, "home_id">): ConversationBackgroundDto => ({
  id: "bg-1",
  name: "dev",
  agent_handle: "sam",
  runner_name: "mac",
  conversation_id: "c-bg",
  origin: origin === undefined ? undefined : { home_id: null, ...origin },
  started_at: "2026-12-23T00:00:00Z",
  end: null,
  online: true,
});

const taskDto = (ref: string, title: string, status: TaskDto["status"] = "in_progress"): TaskDto => ({
  id: `id-${ref}`,
  ref,
  title,
  status,
  waiting_on: null,
  waiting_note: null,
  waiting_for: null,
  waiting_for_kind: null,
  waiting_event_id: null,
  waiting_since: null,
  decisions: [],
  assignee: "sam",
  created_by: "luo",
  home: null,
  workroom_conversation_id: `w-${ref}`,
  origin_message_id: null,
  labels: {},
  result: null,
  depends_on: [],
  blocked: false,
  workspaces: [],
  created_at: "2026-12-23T00:00:00Z",
  updated_at: "2026-12-23T00:00:00Z",
});

const watching: (() => void)[] = [];
const settle = async (): Promise<void> => {
  for (let i = 0; i < 6; i += 1) await vi.advanceTimersByTimeAsync(0);
};

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  for (const stop of watching.splice(0)) stop();
  vi.useRealTimers();
});

function setupCache(initialRuns: RunsResponse, initialTasks: readonly TaskDto[]) {
  const queries = new QueryClient();
  let runsData = initialRuns;
  let tasksData: TasksResponse = { tasks: [...initialTasks], truncated: false };
  let failTasks = false;
  const runsFetches: string[] = [];
  const taskFetches: string[] = [];

  const runsObs = new QueryObserver<RunsResponse>(queries, {
    queryKey: LIVE_RUNS.queryKey,
    queryFn: async () => {
      runsFetches.push(currentFetchCause() ?? "-");
      return runsData;
    },
    staleTime: Infinity,
    retry: false,
  });
  const openObs = new QueryObserver<TasksResponse>(queries, {
    queryKey: ["tasks", "open"],
    queryFn: async () => {
      taskFetches.push(currentFetchCause() ?? "-");
      if (failTasks) throw new Error("503");
      return tasksData;
    },
    staleTime: Infinity,
    retry: false,
  });
  watching.push(runsObs.subscribe(() => undefined), openObs.subscribe(() => undefined));

  const refresher = createQueryRefresher(queries);
  const refreshTasks = (waitForFollowUp: boolean) =>
    refresher.refresh({ ...queryPrefix("tasks"), ...(waitForFollowUp ? { waitForFollowUp: true } : {}) }).then(() => true);

  return {
    queries,
    refresher,
    refreshTasks,
    runsFetches,
    taskFetches,
    setRuns: (next: RunsResponse) => {
      runsData = next;
    },
    setTasks: (next: readonly TaskDto[]) => {
      tasksData = { tasks: [...next], truncated: false };
    },
    setFailTasks: (fail: boolean) => {
      failTasks = fail;
    },
  };
}

describe("background process Task links after task:updated", () => {
  it("skips LIVE_RUNS off-Board and marks dirty so mounting Board refreshes once", async () => {
    const task = taskDto("T-10", "Build cache");
    const env = setupCache(
      { runs: [], background: [bg({ target: "T-10", tasks: [{ ref: "T-10", title: "Build cache" }] })] },
      [task],
    );
    await settle();
    env.runsFetches.length = 0;
    env.taskFetches.length = 0;

    let dirty = 0;
    env.setTasks([taskDto("T-10", "Renamed cache")]);
    await syncBackgroundLinksAfterTaskUpdate(env.queries, env.refresher, env.refreshTasks, {
      isBoardVisible: () => false,
      onBackgroundLinksDirty: () => {
        dirty += 1;
      },
    });
    await settle();

    expect(dirty).toBe(1);
    expect(env.runsFetches).toEqual([]);
    expect(env.taskFetches).toHaveLength(1);
  });

  it("refreshes LIVE_RUNS on-Board when the Tasks held could not be brought up to date, as they may be renamed (T-2122)", async () => {
    const env = setupCache(
      { runs: [], background: [bg({ target: "T-10", tasks: [{ ref: "T-10", title: "Build cache" }] })] },
      [taskDto("T-10", "Build cache")],
    );
    await settle();
    env.runsFetches.length = 0;
    await syncBackgroundLinksAfterTaskUpdate(env.queries, env.refresher, () => Promise.resolve(false), { isBoardVisible: () => true });
    await settle();
    expect(env.runsFetches).toEqual(["task"]);
  });

  it("skips LIVE_RUNS on-Board when non-thread background Task titles are unchanged, without fetching extra Tasks", async () => {
    const task = taskDto("T-10", "Build cache");
    const env = setupCache(
      { runs: [], background: [bg({ target: "T-10", tasks: [{ ref: "T-10", title: "Build cache" }] })] },
      [task],
    );
    await settle();
    env.runsFetches.length = 0;
    env.taskFetches.length = 0;

    // Status changed, title did not.
    env.setTasks([taskDto("T-10", "Build cache", "waiting")]);
    await syncBackgroundLinksAfterTaskUpdate(env.queries, env.refresher, env.refreshTasks, {
      isBoardVisible: () => true,
    });
    await settle();

    expect(env.runsFetches).toEqual([]);
    expect(env.taskFetches).toHaveLength(1);
  });

  it("refreshes LIVE_RUNS on-Board when a linked Task is renamed, closed past the cache, or its Task list fails", async () => {
    const task = taskDto("T-10", "Old title");
    const env = setupCache(
      { runs: [], background: [bg({ target: "T-10", tasks: [{ ref: "T-10", title: "Old title" }] })] },
      [task],
    );
    await settle();
    env.runsFetches.length = 0;

    // 1. Renamed Task.
    env.setTasks([taskDto("T-10", "New title")]);
    await syncBackgroundLinksAfterTaskUpdate(env.queries, env.refresher, env.refreshTasks, {
      isBoardVisible: () => true,
    });
    await settle();
    expect(env.runsFetches).toEqual(["task"]);
    env.runsFetches.length = 0;

    // 2. Closed / missing from cached open Task list (past list cap or closed immediately).
    env.setTasks([]);
    await syncBackgroundLinksAfterTaskUpdate(env.queries, env.refresher, env.refreshTasks, {
      isBoardVisible: () => true,
    });
    await settle();
    expect(env.runsFetches).toEqual(["task"]);
    env.runsFetches.length = 0;

    // 3. Task list refresh failed -> cannot prove links unchanged.
    env.setFailTasks(true);
    await syncBackgroundLinksAfterTaskUpdate(env.queries, env.refresher, env.refreshTasks, {
      isBoardVisible: () => true,
    });
    await settle();
    expect(env.runsFetches).toEqual(["task"]);
  });

  it("refreshes LIVE_RUNS on-Board for thread-origin background processes (root or reply Tasks can be added anytime)", async () => {
    const task = taskDto("T-10", "Same title");
    const env = setupCache(
      { runs: [], background: [bg({ target: "#dev:12", tasks: [{ ref: "T-10", title: "Same title" }] })] },
      [task],
    );
    await settle();
    env.runsFetches.length = 0;

    // Even when T-10's title didn't change, another Task could have been created from the root post or a reply.
    await syncBackgroundLinksAfterTaskUpdate(env.queries, env.refresher, env.refreshTasks, {
      isBoardVisible: () => true,
    });
    await settle();

    expect(env.runsFetches).toEqual(["task"]);
    expect(backgroundTaskLinksUnchanged(env.queries, [bg({ target: "#dev:12", tasks: [] })])).toBe(false);
  });

  it("waits for an in-flight initial LIVE_RUNS read and refreshes only if settled background cannot be ruled out", async () => {
    const queries = new QueryClient();
    const firstRuns = Promise.withResolvers<RunsResponse>();
    let runsResponse: RunsResponse = { runs: [] };
    const runsFetches: string[] = [];

    const runsObs = new QueryObserver<RunsResponse>(queries, {
      queryKey: LIVE_RUNS.queryKey,
      queryFn: () => {
        runsFetches.push(currentFetchCause() ?? "-");
        return runsFetches.length === 1 ? firstRuns.promise : Promise.resolve(runsResponse);
      },
      staleTime: Infinity,
      retry: false,
    });
    const openObs = new QueryObserver<TasksResponse>(queries, {
      queryKey: ["tasks", "open"],
      queryFn: async () => ({ tasks: [taskDto("T-10", "Renamed")], truncated: false }),
      staleTime: Infinity,
      retry: false,
    });
    watching.push(runsObs.subscribe(() => undefined), openObs.subscribe(() => undefined));
    const refresher = createQueryRefresher(queries);

    // task:updated arrives while the very first /api/runs fetch is still in flight.
    await syncBackgroundLinksAfterTaskUpdate(
      queries,
      refresher,
      () => refresher.refresh(queryPrefix("tasks")).then(() => true),
      { isBoardVisible: () => true },
    );
    expect(runsFetches).toEqual(["-"]);

    // First /api/runs settles WITH a background process whose title differs -> triggers coalesced follow-up.
    runsResponse = {
      runs: [],
      background: [bg({ target: "T-10", tasks: [{ ref: "T-10", title: "Renamed" }] })],
    };
    firstRuns.resolve({
      runs: [],
      background: [bg({ target: "T-10", tasks: [{ ref: "T-10", title: "Old title" }] })],
    });
    await settle();
    expect(runsFetches).toEqual(["-", "task"]);
  });

  it("does not follow up an in-flight initial LIVE_RUNS read when it settles with no background processes", async () => {
    const queries = new QueryClient();
    const firstRuns = Promise.withResolvers<RunsResponse>();
    const runsFetches: string[] = [];

    const runsObs = new QueryObserver<RunsResponse>(queries, {
      queryKey: LIVE_RUNS.queryKey,
      queryFn: () => {
        runsFetches.push(currentFetchCause() ?? "-");
        return runsFetches.length === 1 ? firstRuns.promise : Promise.resolve({ runs: [] });
      },
      staleTime: Infinity,
      retry: false,
    });
    watching.push(runsObs.subscribe(() => undefined));
    const refresher = createQueryRefresher(queries);

    await syncBackgroundLinksAfterTaskUpdate(
      queries,
      refresher,
      () => refresher.refresh(queryPrefix("tasks")).then(() => true),
      { isBoardVisible: () => true },
    );
    firstRuns.resolve({ runs: [] });
    await settle();
    expect(runsFetches).toEqual(["-"]);
  });
});
