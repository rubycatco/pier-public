// Which computer a new Task goes to (placement.ts, T-2503).

import { and, eq } from "drizzle-orm";
import { describe, expect, it } from "vitest";

import { AWAY_RUNS_FEATURE, type PassedOver, type TasksResponse } from "@pier/shared/protocol";

import { actors, credentialLimits, runners, runs } from "../db/schema.ts";
import { agentHandle, api, build, changeTask, database, forgetSent, give, MINUTE, now, orchestrator, runsFor, startedOn, useOrchestrator, workspace } from "./orchestratorTesting.ts";
import { agentOn, beganAway, busyAtHome, catalog, change, connect, home, mini, placed, REPO, runOf, say, shownOf, useTwoComputers, waits, worksOn } from "./placementTesting.ts";

useOrchestrator();
useTwoComputers();

const limited = async () => {
  const until = new Date(now.getTime() + 60 * MINUTE);
  await database.db.insert(credentialLimits).values({ credentialKey: `${mini.id}/claude`, runnerId: mini.id, runtime: "claude", failure: "quota", reason: "You've hit your limit", resetReported: true, limitedUntil: until, strikes: 1, since: now });
};
/** Of a Task that names the computer. */
const on = (name: string) => ({ labels: { ...REPO, computer: name } });
const teamIs = (who: string) => ({ open: true, claude_accounts: { directory: "/a", accounts: { team: { who, since: null } } } });

describe("a new Task", () => {
  it("goes to the less busy of the open computers, as the same agent, away and in the repository it names", async () => {
    await busyAtHome();
    const task = await give({ labels: REPO });

    expect(startedOn).toHaveLength(1);
    expect(startedOn[0]).toMatchObject({ runnerId: mini.id, frame: { agent_handle: agentHandle(), away: true, repo: "pier", task_ref: task.ref } });
    expect(await beganAway((await runOf(task)).id)).toEqual({ away: true, turnBegan: false });
    expect(await shownOf(task)).toEqual(["mini", true, { home: "no_less_busy" }]);
    const listed = async () => (await api.call<TasksResponse>(workspace.owner.token, "GET", "/api/tasks?status=all")).body.tasks.find(({ ref }) => ref === task.ref)?.computer;
    expect(await listed()).toEqual({ name: "mini", away: true, started_at: expect.any(String) });
    await changeTask(workspace.owner, task, { status: "canceled" });
    expect(await listed(), "no longer of use on the Board").toBeUndefined();
    expect(await shownOf(task)).toEqual(["mini", true, { home: "no_less_busy" }]);
  });

  it("keeps a Codex Task at home with one of two slots in use when Claude uses six of eight elsewhere", async () => {
    const codex = await agentOn(home, "codex");
    await change(home, { config: { open: true, task_slots: 2 } });
    await change(mini, { config: { open: true, task_slots: 8 } });
    await give({ assignee: codex.handle });
    for (let i = 0; i < 6; i++) await give(on("mini"));
    expect(placed()).toEqual(["home", ...Array(6).fill("mini away")]);

    const task = await give({ assignee: codex.handle, labels: REPO });
    expect(await shownOf(task)).toEqual(["home", false, { mini: "no_less_busy" }]);
  });

  it("can still choose between computers with all Claude slots taken and prefers two Tasks to three", async () => {
    const codex = await agentOn(home, "codex");
    await database.db.update(runners).set({ config: { open: true, task_slots: 2 } });
    for (const name of ["home", "home", "mini", "mini"]) await give(on(name));
    await give({ assignee: codex.handle });
    expect(placed()).toEqual(["home", "home", "mini away", "mini away", "home"]);

    const task = await give({ assignee: codex.handle, labels: REPO });
    expect(await shownOf(task)).toEqual(["mini", true, { home: "no_less_busy" }]);
  });

  it("counts a Task placed earlier in the same pass even on another runtime", async () => {
    const codex = await agentOn(home, "codex");
    await database.db.update(runners).set({ config: { open: true, task_slots: 0 } });
    await give({ labels: REPO });
    await give({ assignee: codex.handle, labels: REPO });
    expect(placed()).toEqual([]);

    await database.db.update(runners).set({ config: { open: true } });
    await orchestrator.reconcile();
    expect(placed()).toEqual(["home", "mini away"]);
  });

  it("stays at home when the computers are equally busy, and says nothing of being away", async () => {
    const task = await give({ labels: REPO });
    expect(placed()).toEqual(["home"]);
    expect(await beganAway((await runOf(task)).id)).toEqual({ away: null, turnBegan: false });
    expect(await shownOf(task)).toEqual(["home", false, { mini: "no_less_busy" }]);
  });

  it.each<[string, () => Promise<unknown>, PassedOver]>([
    ["is closed", () => change(mini, { config: {} }), "closed"],
    ["does not list the repository", () => change(mini, { machine: { repositories: ["webapp"] } }), "repository_missing"],
    ["has a daemon that names no repositories", () => change(mini, { machine: {} }), "old_daemon"],
    ["has a daemon that starts no Run away", () => connect(mini, { features: [] }), "old_daemon"],
    ["does not have the runtime", () => change(mini, { runtimeModels: { codex: catalog } }), "runtime_missing"],
    ["is not signed in to the runtime", () => change(mini, { runtimeModels: { claude: { status: "unavailable", reason: "It is not logged in.", signed_out: true } } }), "runtime_missing"],
    ["has the runtime turned off", async () => {
      await change(mini, { config: { open: true, disabled_runtimes: ["claude"] } });
      await connect(mini);
    }, "runtime_off"],
    ["is paused", () => orchestrator.pauseRunner(mini.id, { id: "p", by: "owner", reason: "" }), "runner_paused"],
    ["is not connected", async () => orchestrator.runnerDisconnected(mini.id), "runner_offline"],
    ["has no place for Tasks", () => change(mini, { config: { open: true, task_slots: 0 } }), "no_slot"],
    ["has an account that waits for a limit", limited, "usage_limit"],
  ])("does not go to a computer that %s", async (_why, spoil, said) => {
    await busyAtHome();
    await spoil();
    const task = await give({ labels: REPO });
    expect(placed()).toEqual(["home"]);
    expect(await shownOf(task)).toEqual(["home", false, { mini: said }]);
  });

  it.each<[string, Record<string, unknown>, () => Promise<unknown>]>([
    ["its agent's own computer is closed", { labels: REPO }, () => change(home, { config: {} })],
    ["its agent's own computer does not list the repository", { labels: REPO }, () => change(home, { machine: { repositories: ["webapp"] } })],
    ["it names no repository", { labels: {} }, async () => {}],
    ["its agent's runtime does not start in a worktree", { labels: REPO }, async () => {
      await database.db.update(runners).set({ runtimeModels: { grok: catalog, claude: catalog } });
      await database.db.update(actors).set({ runtime: "grok" }).where(eq(actors.id, workspace.agentId));
    }],
  ])("stays at home when %s", async (_why, body, spoil) => {
    await busyAtHome();
    await spoil();
    const task = await give(body);
    expect(placed()).toEqual(["home"]);
    expect(await shownOf(task)).toEqual(["home", false, { mini: task.labels.repo === undefined ? "no_repository" : "stays_home" }]);
  });

  it("says nothing of other computers when none of them is open", async () => {
    await change(home, { config: {} });
    await change(mini, { config: {} });
    expect(await shownOf(await give({ labels: REPO }))).toEqual(["home", false, {}]);
  });

  it("goes to the other computer while the agent's own is away, also when the server never saw that one connected", async () => {
    build();
    await connect(mini);
    await give({ labels: REPO });
    expect(placed()).toEqual(["mini away"]);
  });

  it.each<[string, () => Promise<unknown>]>([
    ["paused", () => orchestrator.pauseRunner(home.id, { id: "p", by: "owner", reason: "" })],
    ["full", () => change(home, { config: { open: true, task_slots: 0 } })],
  ])("goes to the other computer while the agent's own is %s", async (_why, spoil) => {
    await spoil();
    await give({ labels: REPO });
    expect(placed()).toEqual(["mini away"]);
  });

  it("waits at home when no computer can begin, and says what for", async () => {
    orchestrator.runnerDisconnected(home.id);
    orchestrator.runnerDisconnected(mini.id);
    await give({ labels: REPO });
    expect(placed()).toEqual([]);
    expect(await waits()).toEqual([["runner_offline", "home"]]);
  });

  it("prefers two Tasks in ten slots to one in two slots", async () => {
    await change(home, { config: { open: true, task_slots: 10 } });
    await change(mini, { config: { open: true, task_slots: 2 } });
    await busyAtHome();
    await busyAtHome();
    await give({ labels: REPO });
    expect(placed()).toEqual(["mini away"]);
    await give({ labels: REPO });
    expect(placed()).toEqual(["home"]);
  });

  it("needs an account of the agent's own to be on the computer, by its name and whose it is", async () => {
    const team = { name: "team", who: "org-1/a@example.com" };
    await database.db.update(actors).set({ claudeAccounts: [team] }).where(eq(actors.id, workspace.agentId));
    await change(home, { config: teamIs(team.who) });
    await change(mini, { config: teamIs("org-1/b@example.com") });
    const features = [AWAY_RUNS_FEATURE, "claude_accounts"];
    build();
    await connect(home, { features });
    await connect(mini, { features });
    await busyAtHome();
    const other = await give({ labels: REPO });
    expect(placed()).toEqual(["home"]);
    expect(await shownOf(other)).toEqual(["home", false, { mini: "account_unavailable" }]);

    await change(mini, { config: teamIs(team.who) });
    build();
    await connect(home, { features });
    await connect(mini, { features });
    placed();
    await give({ labels: REPO });
    expect(placed()).toEqual(["mini away"]);
  });

  it("is not chosen again as the label says when the owner closes the computer between passes", async () => {
    await busyAtHome();
    expect((await api.call(workspace.owner.token, "PATCH", `/api/runners/${mini.id}`, { body: { open: false } })).status).toBe(200);
    await give({ labels: REPO });
    expect(placed()).toEqual(["home"]);
  });
});

describe("the label computer", () => {
  it("takes the named one of the computers that would do, however busy", async () => {
    await give(on("mini"));
    expect(placed()).toEqual(["mini away"]);
    await give(on("mini"));
    expect(placed()).toEqual(["mini away"]);
    await give(on("home"));
    await give(on("home"));
    expect(placed()).toEqual(["home", "home"]);
  });

  it.each<[string, Record<string, unknown>, () => Promise<unknown>, string]>([
    ["closed", on("mini"), () => change(mini, { config: {} }), "closed"],
    ["without the repository", on("mini"), () => change(mini, { machine: { repositories: [] } }), "repository_missing"],
    ["without the runtime", on("mini"), () => change(mini, { runtimeModels: {} }), "runtime_missing"],
    ["with the runtime turned off", on("mini"), () => change(mini, { config: { open: true, disabled_runtimes: ["claude"] } }), "runtime_off"],
    ["with an old daemon", on("mini"), () => connect(mini, { features: [] }), "old_daemon"],
    ["named by a Task without a repository", { labels: { computer: "mini" } }, async () => {}, "no_repository"],
    ["named for an agent whose own is closed", on("mini"), () => change(home, { config: {} }), "stays_home"],
    ["that there is none of", on("nimi"), async () => {}, "unknown"],
  ])("does not let a Task onto a computer %s: it waits, and says so", async (_what, body, spoil, obstacle) => {
    await spoil();
    await give(body);
    expect(placed()).toEqual([]);
    expect(await waits()).toEqual([["computer_unfit", obstacle === "unknown" ? "nimi" : "mini", obstacle]]);
  });

  it("waits for the named one while that only passes", async () => {
    orchestrator.runnerDisconnected(mini.id);
    await give(on("mini"));
    expect(placed()).toEqual([]);
    expect(await waits()).toEqual([["runner_offline", "mini"]]);
  });

  it("does not move a Task that was begun", async () => {
    const task = await give({ labels: REPO });
    await worksOn(task, home);
    await changeTask(workspace.owner, task, { labels: { computer: "mini" } });
    await say(task);
    expect(placed()).toEqual(["home"]);
  });
});

it("keeps the agent's other conversations on its own computer", async () => {
  await busyAtHome();
  await api.send(workspace.owner, `@${agentHandle()}`, { content: "Morning.", force: true });
  await orchestrator.reconcile();
  expect(placed()).toEqual(["home"]);
  expect(await database.db.select({ id: runs.id }).from(runs).where(and(eq(runs.runnerId, mini.id)))).toEqual([]);
  forgetSent();
  expect(await runsFor(await give({ labels: REPO }))).toHaveLength(1);
});
