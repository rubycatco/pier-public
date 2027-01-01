/** Which computer a call of `pier exec` runs on, and what is said when none can (D-385 §7.2). */

import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { EXEC_FEATURE, type ExecCodeRequestFrame } from "@pier/shared/protocol";

import type { Database } from "../db/client.ts";
import { actors, runners } from "../db/schema.ts";
import { createPgliteDatabase, emptyDatabase } from "../db/testing.ts";
import { CLAUDE, CODEX, COMMIT, execWorld, GROK, offers, REPO, type ExecWorld } from "./execsTesting.ts";

let database: Database;
let world: ExecWorld;
let home: string;
beforeAll(async () => {
  database = await createPgliteDatabase();
});
afterAll(() => database.close());
beforeEach(async () => {
  await emptyDatabase(database.db);
  world = await execWorld(database.db);
  home = `laptop-${world.workspace.owner.handle}`;
});
afterEach(() => world.close());

const OPEN = { open: true };
const change = (id: string, values: Partial<typeof runners.$inferInsert>) => database.db.update(runners).set(values).where(eq(runners.id, id));
const asked = (): ExecCodeRequestFrame[] => world.sent.flatMap(({ frame }) => (frame.type === "exec:code_request" ? [frame] : []));

describe("the computer", () => {
  it("is one that can run all of them: its agent's own, or one that is open to others' Tasks", async () => {
    const { caller } = await world.atWork();
    const studio = await world.computer("studio");
    const { grok: _grok, ...others } = offers([world.channel]);
    await change(world.workspace.runnerId, { runtimeModels: others });
    const refused = await world.call(caller, { names: [CLAUDE, GROK] });
    expect(refused.status).toBe(503);
    expect(refused.error?.message).toMatch(new RegExp(`^Nobody was called\\. No computer can run ${CLAUDE} and ${GROK} on this now:\\n- ${home}: it does not offer ${GROK}\\n- studio: [^\\n]+$`));
    expect(world.sent).toEqual([]);

    await change(studio, { config: OPEN });
    expect((await world.call(caller, { names: [CLAUDE, GROK] })).body.exec.computer).toBe("studio");
    expect(world.sent.every(({ runnerId }) => runnerId === studio)).toBe(true);
  });

  it("is where the Task's worktree is, whose last commit they look at, unless the call names another", async () => {
    const { id, caller } = await world.atWork();
    const studio = await world.computer("studio");
    await world.worktree(id, { runnerId: studio, repoPath: "/there/webapp", path: "/there/trees/webapp" });
    world.at.code = () => ({ repo_path: "/there/webapp", uncommitted: 2 });
    expect((await world.call(caller)).body.exec).toMatchObject({ computer: "studio", code: { repo: REPO, commit: COMMIT, uncommitted: 2 } });
    expect(asked()[0]).toMatchObject({ repo: { path: "/there/webapp" }, worktree_path: "/there/trees/webapp", runtimes: ["claude"] });
    expect(world.of(CLAUDE).prompt).toContain("2 changed files are not committed: you do not see those changes.");

    world.at.online.delete(studio);
    expect((await world.call(caller)).error?.message).toContain(`- ${home}: the Task's worktree is on another computer: --commit or --pr names what can be had anywhere\n- studio: it is not connected`);
    const pinned = await world.call(caller, { pr: 12 });
    expect(pinned.body.exec).toMatchObject({ computer: home, code: { pr_number: 12 } });
    expect(asked().at(-1)).toMatchObject({ repo: { name: "webapp" }, pr: 12 });
    expect(asked().at(-1)?.worktree_path).toBeUndefined();
  });

  it("is the least busy of those that can, and never has more than three at work", async () => {
    const { caller } = await world.atWork();
    const studio = await world.computer("studio", { config: OPEN });
    // The agent's own session is at work at home.
    const first = await world.call(caller, { names: [CLAUDE, CODEX] });
    expect(first.body.exec.computer).toBe("studio");
    expect((await world.call(caller, { names: [CLAUDE, CODEX] })).body.exec.computer).toBe(home);
    expect((await world.call(caller, { names: [CLAUDE, CODEX] })).error?.message).toContain("studio: 2 executors are at work there, and it runs at most 3 at once");
    expect((await world.call(caller)).status).toBe(202);
    world.at.online.delete(studio);
    expect((await world.call(caller, { names: [CLAUDE, CODEX] })).status).toBe(503);
  });

  it("is refused while it is paused, has the runtime turned off, or has not the repository", async () => {
    const { caller } = await world.atWork();
    const { runnerId } = world.workspace;
    world.at.paused.add(runnerId);
    expect((await world.call(caller)).error?.message).toContain(`- ${home}: it is paused`);
    expect((await world.api.execNames(caller)).body.names).toEqual([]);
    world.at.paused.clear();
    await change(runnerId, { config: { disabled_runtimes: ["codex"] } });
    expect((await world.call(caller, { names: [CODEX] })).error?.message).toContain("the owner turned off codex there");
    expect((await world.api.execNames(caller)).body.names.map(({ name }) => name)).not.toContain(CODEX);
    await change(runnerId, { machine: { repositories: ["other"] } });
    expect((await world.call(caller)).error?.message).toContain("the repository webapp is not among those listed there");
    expect(world.sent).toEqual([]);
  });

  it("is refused while the account a model would run on is at its limit or signed out", async () => {
    const { caller } = await world.atWork();
    world.at.account = (runtime) => ({ key: runtime, ...(runtime === "codex" ? { limited: { until: new Date("2026-12-30T11:00:00.000Z") } } : {}) });
    expect((await world.call(caller, { names: [CLAUDE, CODEX] })).error?.message).toContain(`the account ${CODEX} would run on has reached its limit, until 2026-12-30 11:00 UTC`);
    expect((await world.call(caller)).status).toBe(202);
    world.at.account = () => ({ account: "team", key: "k", unavailable: "signed_out" });
    expect((await world.call(caller)).error?.message).toMatch(new RegExp(`- ${home}: .*team`));
  });

  it("is chosen by the accounts the calling agent has, and tells the daemon which", async () => {
    const { caller } = await world.atWork();
    await database.db.update(actors).set({ claudeAccounts: [{ name: "team", who: "keel" }] }).where(eq(actors.id, world.workspace.agentId));
    await change(world.workspace.runnerId, { config: { claude_accounts: { team: { status: "ok" } } } });
    world.at.account = () => ({ account: "team", key: "claude:team", ref: { name: "team", who: "keel" } });
    expect((await world.call(caller)).error?.message).toContain(`the account it would run on there does not offer ${CLAUDE}`);
  });
});

describe("the code", () => {
  it("is not looked at when the computer says that one of them may not, or finds no such commit", async () => {
    const { caller, room } = await world.atWork();
    world.at.code = () => ({ outcome: "refused", reason: "What is there is acme/loans, which grok may not see." });
    expect((await world.call(caller, { names: [CLAUDE, GROK] })).error?.message).toBe("Nobody was called. What is there is acme/loans, which grok may not see.");
    // Whatever the daemon says: the label is webapp, and the remote is another's.
    world.at.code = () => ({ repo_key: "acme/loans" });
    expect((await world.call(caller, { names: [CLAUDE, GROK] })).error?.message).toBe(`Nobody was called. grok may not see the code of acme/loans, which is what they were to look at.`);
    world.at.code = () => ({ outcome: "missing_commit" });
    expect((await world.call(caller, { commit: "abc" })).error?.message).toBe(`Nobody was called. The code of webapp could not be read on ${home}.`);
    expect(world.started()).toEqual([]);
    expect(await world.said(room)).toEqual([]);
  });

  it("is waited for only while its computer is there", async () => {
    const { caller } = await world.atWork();
    world.at.code = () => undefined;
    const waiting = world.call(caller);
    await expect.poll(() => asked()).toHaveLength(1);
    // Another computer's answer is none.
    world.execs.codeAnswered("another", { type: "exec:code", request_id: asked()[0]!.request_id, outcome: "ok", repo_key: REPO, repo_path: "/x", commit: COMMIT });
    world.execs.disconnected(world.workspace.runnerId);
    expect((await waiting).error?.message).toBe("Nobody was called. The computer with the code went away.");
    expect(world.started()).toEqual([]);

    // Back, it is called once it said again what may run there: until then only what was stored before is known.
    await world.execs.ready(world.workspace.runnerId, [EXEC_FEATURE]);
    expect((await world.call(caller)).error?.message).toContain(`- ${home}: it has only just connected, and has yet to say what may run there: call again in a minute`);
    expect((await world.api.execNames(caller)).body.names).toEqual([]);
    world.says(world.workspace.runnerId);

    // Paused while it was asked: what was chosen does not stand any more.
    world.at.code = () => {
      world.at.paused.add(world.workspace.runnerId);
      return {};
    };
    expect((await world.call(caller)).error?.message).toBe(`Nobody was called. ${home}: it is paused.`);
  });

  it("has to be named where the Task does not say which", async () => {
    const { id, caller } = await world.atWork({ repo: null });
    expect((await world.call(caller, { pr: 3 })).error?.message).toContain("Name the repository that commit or pull request is in with --repo.");
    expect((await world.call(caller)).body.exec.code).toBeUndefined();
    await world.worktree(id);
    await world.worktree(id, { repoPath: "/work/site", path: "/trees/site" });
    expect((await world.call(caller)).error?.message).toMatch(/The Task has worktrees of (webapp, site|site, webapp): name one with --repo\./);
    expect((await world.call(caller, { repo: "webapp" })).body.exec.code?.repo).toBe(REPO);
  });

  it("ends one whose runtime was turned off, or whose computer went, as it was to begin", async () => {
    const { caller, room } = await world.atWork();
    world.at.off.add("codex");
    expect((await world.call(caller, { names: [CLAUDE, CODEX] })).status).toBe(202);
    expect(world.started().map(({ runtime }) => runtime)).toEqual(["claude"]);
    await world.answer(world.of(CLAUDE));
    expect((await world.said(room)).at(-1)?.content).toContain(`Not checked: codex was turned off on ${home} before it began.`);

    // Paused after it was looked at for the last time.
    world.at.off.clear();
    let looks = 0;
    world.at.account = (runtime) => {
      looks += 1;
      if (looks === 2) world.at.paused.add(world.workspace.runnerId);
      return { key: runtime };
    };
    expect((await world.call(caller)).status).toBe(202);
    expect(world.started()).toHaveLength(1);
    expect((await world.said(room)).at(-1)?.content).toContain(`Not checked: ${home} was paused before it began.`);
  });

  it("is told to stop only after it was told to begin, however soon the call is over", async () => {
    const { ref, caller } = await world.atWork();
    const called = world.call(caller, { names: [CLAUDE, CODEX] });
    // As soon as the line can be seen.
    await expect.poll(async () => (await world.api.read(world.workspace.owner, ref)).body.messages.length, { interval: 1 }).toBe(1);
    await world.api.updateTask(world.workspace.owner, ref, { status: "canceled", result: "Dropped" });
    await called;
    expect(world.sent.map(({ frame }) => frame.type)).toEqual(["exec:code_request", "exec:start", "exec:start", "panel:stop", "panel:stop"]);
  });
});
