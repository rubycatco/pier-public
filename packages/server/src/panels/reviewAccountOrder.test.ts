// Reviews by an agent of another runtime than its Task's assignee, paid from the assignee's order of Claude accounts
// (T-2322): asked for by hand and begun by a pull request. One account alone is in panels.test.ts.

import { eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { panelAnswerFrameSchema } from "@pier/shared/core";
import { PANEL_RUN_FEATURE, type ClaudeAccountRef, type ClaudeAccountReport, type PanelStartFrame, type RuntimeCatalogDto } from "@pier/shared/protocol";

import { generateToken, hashToken } from "../auth/tokens.ts";
import type { Database } from "../db/client.ts";
import { actors, credentialLimits, runners, taskWorkspaces } from "../db/schema.ts";
import { createActor, createPgliteDatabase, emptyDatabase, seedWorkspace, startRun, type Workspace } from "../db/testing.ts";
import { createApp } from "../http/app.ts";
import { apiClient, type ApiClient } from "../http/testing.ts";
import type { AccountReading } from "../runs/accountOrder.ts";
import { createAccountUsages } from "../runs/accountUsage.ts";
import { createClaudeAccounts } from "../runs/claudeAccounts.ts";
import { credentialKeyOf, recordLimit } from "../runs/credentialLimits.ts";
import { createPanels, type Panels } from "./service.ts";

const NOW = new Date("2026-12-19T07:00:00.000Z");
const RESET = "2026-12-19T09:00:00.000Z";
const SHA = "2222222222222222222222222222222222222222";
const REPO = "rubycatco/pier";
const OFFERS: RuntimeCatalogDto = { status: "ok", models: [{ id: "claude-sonnet-5-6", default: true }], isolated_panel: true };
const [ONE, TWO]: readonly ClaudeAccountRef[] = [{ name: "one", who: "keel" }, { name: "two", who: "alice" }];
const signedIn = (account: ClaudeAccountRef): ClaudeAccountReport => ({ ...account, catalog: OFFERS });

let database: Database;
let workspace: Workspace;
let panels: Panels;
let api: ApiClient;
let started: { runnerId: string; frame: PanelStartFrame }[];
/** What a read of an account brings, by its computer and name: how much of its five hours is used; not there: the read fails. */
let has: Map<string, number>;
/** What is known of an account before a review asks. */
let known: Map<string, AccountReading>;
let reads: string[];

beforeAll(async () => {
  database = await createPgliteDatabase();
});
afterAll(async () => {
  panels?.close();
  await database.close();
});

const reading = (ratio: number): AccountReading => ({
  readAt: NOW.getTime(),
  usage: { status: "available", rate_limited: false, windows: [{ id: "five_hour", label: "5 hours", used_ratio: ratio, resets_at: RESET }] },
});

const signIn = (runnerId: string, ...accounts: ClaudeAccountRef[]) => createClaudeAccounts(database.db).reported(runnerId, { directory: "/accounts", accounts: accounts.map(signedIn) }, NOW);

beforeEach(async () => {
  panels?.close();
  await emptyDatabase(database.db);
  workspace = await database.db.transaction(seedWorkspace);
  await database.db.update(runners).set({ name: "busy" }).where(eq(runners.id, workspace.runnerId));
  [started, has, reads] = [[], new Map(), []];
  known = new Map();
  const names = new Map([[workspace.runnerId, "busy"]]);
  const keyOf = (runnerId: string, account = ""): string => `${names.get(runnerId) ?? "idle"} ${account}`;
  panels = createPanels({
    db: database.db,
    send: (runnerId, frame) => {
      if (frame.type === "panel:start") started.push({ runnerId, frame });
      if (frame.type === "task:review_material_request") {
        const { request_id, base_ref = "main" } = frame;
        const built = { outcome: "ok", repo_key: REPO, base_ref, base_commit: SHA, head_commit: SHA, diff: "diff --git a/a.ts b/a.ts\n", diff_truncated: false } as const;
        queueMicrotask(() => panels.materialAnswered(runnerId, { type: "task:review_material", request_id, ...built }));
      }
      return true;
    },
    isRunnerOnline: () => true,
    acceptsWork: () => true,
    knowsClaudeAccounts: () => true,
    accountUsage: createAccountUsages({
      usage: {
        claudeReading: (runnerId, account) => known.get(keyOf(runnerId, account)),
        loadClaudeReading: async () => false,
        readClaude: async (runnerId, { name }) => {
          reads.push(keyOf(runnerId, name));
          const ratio = has.get(keyOf(runnerId, name));
          if (ratio === undefined) return undefined;
          known.set(keyOf(runnerId, name), reading(ratio));
          return reading(ratio).usage;
        },
      },
      isRunnerOnline: () => true,
      onRead: () => undefined,
      now: () => NOW.getTime(),
      wait: () => Promise.resolve(),
    }),
    wakeDepthLimit: 4,
    now: () => NOW,
    sweepEveryMs: 0,
  });
  await panels.ready(workspace.runnerId, [PANEL_RUN_FEATURE], []);
  api = apiClient(createApp({ db: database.db, isDraining: () => false, now: () => NOW, panels, isRunnerOnline: () => true }));
});

/** A Task of a Codex agent whose Claude reviews are paid by the first, then the second. */
async function reviewed() {
  await signIn(workspace.runnerId, ONE!, TWO!);
  const agent = await database.db.transaction((tx) => createActor(tx, "agent", { defaultRunnerId: workspace.runnerId, runtime: "codex" }));
  await database.db.update(actors).set({ claudeAccounts: [ONE!, TWO!] }).where(eq(actors.id, agent.id));
  const { task } = (await api.createTask(workspace.owner, { title: "Review me", assignee: agent.handle, labels: { review: "pr" } })).body;
  await database.db.insert(taskWorkspaces).values({ taskId: task.id, runnerId: workspace.runnerId, repoPath: "/src/pier", path: "/trees/pier", branch: "pier/T-1", madeBy: agent.id });
  const plan = (await api.send(workspace.owner, task.ref, "Plan v1")).body.message;
  return {
    byHand: async () => (await api.reviewTask(workspace.owner, task.ref, { plan: `${task.ref}:${plan.conv_seq}` })).error?.message,
    byPr: async () => {
      await panels.reviewOpenPrs(task.id, [{ repo: REPO, number: 99, url: `https://github.com/${REPO}/pull/99`, state: "open", head: SHA, base_ref: "main", checks: { signature: "pass", total: 1, failed: [] } }]);
      return undefined;
    },
  };
}
async function holdBackTheFirst(): Promise<void> {
  const held = { key: credentialKeyOf(workspace.runnerId, "claude", "one"), runnerId: workspace.runnerId, runtime: "claude" };
  await database.db.transaction((tx) => recordLimit(tx, held, { failure: "rate_limited", reason: "Slow down" }, { limitBackoffBaseMs: 60_000, limitBackoffMaxMs: 3_600_000 }, NOW));
}
const begunOn = () => started.map(({ frame }) => frame.claude_account?.name);

describe.each(["byHand", "byPr"] as const)("a review %s", (path) => {
  it("runs on the first account with usage left, read right before, and none after it is read", async () => {
    has = new Map([["busy one", 0.2], ["busy two", 0.2]]);
    expect(await (await reviewed())[path]()).toBeUndefined();
    expect([begunOn(), reads]).toEqual([["one"], ["busy one"]]);
  });

  it("goes to the next when the first is as good as used up", async () => {
    has = new Map([["busy one", 0.95], ["busy two", 0.2]]);
    const review = (await reviewed())[path];
    await review();
    expect([begunOn(), reads]).toEqual([["two"], ["busy one", "busy two"]]);
  });

  it("passes over one that cannot be read, and writes a limit down for the one it ran on", async () => {
    has = new Map([["busy two", 0.2]]);
    await (await reviewed())[path]();
    expect([begunOn(), reads]).toEqual([["two"], ["busy one", "busy one", "busy two"]]);

    const key = credentialKeyOf(workspace.runnerId, "claude", "two");
    await panels.answered(workspace.runnerId, panelAnswerFrameSchema.parse({ type: "panel:answer", panel_run_id: started[0]!.frame.panel_run_id, outcome: "failed", error_class: "quota", reason: "Out" }));
    expect((await database.db.select({ key: credentialLimits.credentialKey }).from(credentialLimits)).map((row) => row.key)).toEqual([key]);
  });

  it("begins on none when all are used up, and on none outside the order", async () => {
    has = new Map([["busy one", 1], ["busy two", 0.96]]);
    const why = await (await reviewed())[path]();
    if (path === "byHand") expect(why).toContain(`the Claude account "one" on busy is as good as used up until ${RESET}; the Claude account "two" on busy`);
    expect([begunOn(), reads]).toEqual([[], ["busy one", "busy two"]]);
  });

  it("waits for the first while it is only held back for a moment", async () => {
    has = new Map([["busy one", 0.1], ["busy two", 0.1]]);
    const review = (await reviewed())[path];
    await holdBackTheFirst();
    await review();
    expect([begunOn(), reads]).toEqual([[], []]);
  });

  it("begins at once on one far from used up by an old reading, which is read meanwhile", async () => {
    const { usage } = reading(0.2);
    if (usage.status !== "available") throw new Error("It says what was used.");
    known.set("busy one", { readAt: NOW.getTime() - 20 * 60_000, usage: { ...usage, windows: [...usage.windows, { id: "seven_day", label: "Week", used_ratio: 0.3 }] } });
    // Nor does it matter that this read fails.
    has = new Map([["busy two", 0.2]]);
    await (await reviewed())[path]();
    expect([begunOn(), reads[0]]).toEqual([["one"], "busy one"]);
    expect(reads).not.toContain("busy two");
  });

  it("goes to the next when the first is held back and known to be used up", async () => {
    known.set("busy one", reading(0.96));
    has = new Map([["busy two", 0.2]]);
    const review = (await reviewed())[path];
    await holdBackTheFirst();
    await review();
    expect([begunOn(), reads]).toEqual([["two"], ["busy two"]]);
  });
});

it("reads no account when Codex can review", async () => {
  has = new Map([["busy one", 0.2]]);
  const { byHand } = await reviewed();
  await database.db.update(actors).set({ runtime: "grok" }).where(eq(actors.runtime, "codex"));
  await database.db.update(runners).set({ runtimeModels: { codex: { ...OFFERS, models: [{ id: "gpt-6.2-astra", default: true }] } } });
  await byHand();
  expect([started.map(({ frame }) => frame.runtime), reads]).toEqual([["codex"], []]);
});

it("keeps to the order before it looks for the least busy computer", async () => {
  const [idle] = await database.db
    .insert(runners)
    .values({ name: "idle", kind: "local_daemon", tokenHash: hashToken(generateToken("pier_rnr")), ownerActorId: workspace.ownerId })
    .returning({ id: runners.id });
  await panels.ready(idle!.id, [PANEL_RUN_FEATURE], []);
  has = new Map([["busy one", 0.2], ["busy two", 0.2], ["idle two", 0.2]]);
  const { byHand } = await reviewed();
  // Both have the second account, only the one with a Run at work has the first.
  await signIn(idle!.id, TWO!);
  await database.db.transaction((tx) => startRun(tx, workspace));
  await byHand();
  await database.db.update(actors).set({ claudeAccounts: [TWO!] }).where(eq(actors.runtime, "codex"));
  await panels.answered(workspace.runnerId, panelAnswerFrameSchema.parse({ type: "panel:answer", panel_run_id: started[0]!.frame.panel_run_id, outcome: "failed", error_class: "other", reason: "No" }));
  await byHand();
  expect(started.map(({ runnerId, frame }) => [runnerId, frame.claude_account?.name])).toEqual([[workspace.runnerId, "one"], [idle!.id, "two"]]);
});
