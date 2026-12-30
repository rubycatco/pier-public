import { and, eq, sql } from "drizzle-orm";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import {
  PANEL_RUN_FEATURE,
  type ClaudeAccountRef,
  type ClaudeAccountReport,
  type PanelStartFrame,
  type PrStatusDto,
  type RuntimeCatalogDto,
  type ServerFrame,
} from "@pier/shared/protocol";

import type { Database, DbTx } from "../db/client.ts";
import { actors, panels, runners, tasks, taskWorkspaces } from "../db/schema.ts";
import {
  createActor,
  createRealPgDatabase,
  seedWorkspace,
  startRun,
  untilABackendWaitsForLock,
  type RealPgDatabase,
  type Workspace,
} from "../db/testing.ts";
import { createApp } from "../http/app.ts";
import { apiClient, type ApiClient } from "../http/testing.ts";
import { createClaudeAccounts } from "../runs/claudeAccounts.ts";
import { createPanels, type Panels } from "./service.ts";
import { trySettlePanel } from "./settlePanel.ts";

const BOTH_ISOLATED: Record<string, RuntimeCatalogDto> = {
  claude: {
    status: "ok",
    models: [{ id: "claude-opus-5-5", display_name: "Claude Opus 5.5", default: true }],
    isolated_panel: true,
  },
  codex: {
    status: "ok",
    models: [{ id: "gpt-6.2-astra", display_name: "GPT-6.2 Astra", default: true }],
    isolated_panel: true,
  },
};

const BASE_SHA = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const HEAD_SHA = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
// Fixtures write `repo_key: REPO`: gitleaks reads a `*key` field set to a long lowercase string literal as an API key.
const REPO = "rubycatco/pier";

let server: RealPgDatabase;
let database: Database;
let observer: pg.Client;
let workspace: Workspace;
let panelsSvc: Panels;
let api: ApiClient;
let startedFrames: PanelStartFrame[];

const setDefaultAccount = (tx: Database["db"] | DbTx, account: ClaudeAccountRef) =>
  tx.update(runners).set({ config: sql`${runners.config} || ${JSON.stringify({ claude_default_account: account })}::jsonb` }).where(eq(runners.id, workspace.runnerId));

function makePanelsService(dbPool: Database["db"], now = () => new Date()): Panels {
  return createPanels({
    db: dbPool,
    send: (runnerId: string, frame: ServerFrame) => {
      if (frame.type === "task:review_material_request") {
        queueMicrotask(() => {
          panelsSvc.materialAnswered(runnerId, {
            type: "task:review_material",
            request_id: frame.request_id,
            outcome: "ok",
            repo_key: REPO,
            base_ref: frame.base_ref ?? "main",
            base_commit: BASE_SHA,
            head_commit: frame.commit ?? HEAD_SHA,
            diff: "+realpg\n",
            diff_truncated: false,
          });
        });
        return true;
      }
      if (frame.type === "panel:start") {
        startedFrames.push(frame);
        return true;
      }
      return true;
    },
    isRunnerOnline: () => true,
    acceptsWork: () => true,
    knowsClaudeAccounts: () => true,
    // Every account has usage left.
    accountUsage: {
      of: () => ({ last: { readAt: now().getTime(), usage: { status: "available", rate_limited: false, windows: [{ id: "five_hour", label: "5 hours", used_ratio: 0.1 }] } } }),
      read: () => Promise.resolve(),
    },
    wakeDepthLimit: 4,
    now,
    sweepEveryMs: 0,
  });
}

beforeAll(async () => {
  server = await createRealPgDatabase();
  database = server.connect();
  observer = new pg.Client({ connectionString: server.url });
  await observer.connect();
  workspace = await database.db.transaction(seedWorkspace);
  await database.db
    .update(runners)
    .set({ runtimeModels: BOTH_ISOLATED })
    .where(eq(runners.id, workspace.runnerId));

  startedFrames = [];
  panelsSvc = makePanelsService(database.db);
  await panelsSvc.ready(workspace.runnerId, [PANEL_RUN_FEATURE], []);
  api = apiClient(
    createApp({
      db: database.db,
      isDraining: () => false,
      panels: panelsSvc,
    }),
  );
});

afterAll(async () => {
  panelsSvc?.close();
  await observer.end();
  await server.drop();
});

describe("real Postgres concurrency, lock ordering, and restart recovery for panels", () => {
  it("serializes Task close against panel settlement under tasks -> panels -> conversations without posting after close", async () => {
    startedFrames = [];
    const task = (
      await api.createTask(workspace.owner, {
        title: "Lock-order race test",
        assignee: workspace.agent.handle,
      })
    ).body.task;
    await database.db.insert(taskWorkspaces).values({
      taskId: task.id,
      runnerId: workspace.runnerId,
      repoPath: "/Users/test/space/pier",
      path: "/Users/test/.pier/worktrees/T-race/pier",
      branch: "pier/T-race",
      madeBy: workspace.agentId,
    });

    const created = (await api.reviewTask(workspace.owner, task.ref)).body.panel;
    const frame = startedFrames[0]!;

    // Hold the Task row lock (as updateTask closing the Task does) while the runtime answer arrives and tries to settle.
    const holding = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const closingTx = database.db.transaction(async (tx) => {
      await tx.select({ id: tasks.id }).from(tasks).where(eq(tasks.id, task.id)).for("no key update");
      holding.resolve();
      await release.promise;
      await tx.update(tasks).set({ status: "canceled" }).where(eq(tasks.id, task.id));
    });
    await holding.promise;

    const settling = panelsSvc.answered(workspace.runnerId, {
      type: "panel:answer",
      panel_run_id: frame.panel_run_id,
      outcome: "completed",
      model: "gpt-6.2-astra",
      output: JSON.stringify({
        verdict: "pass",
        summary: "Clean.",
        body: "Clean.",
        prior_findings: [],
        new_findings: [],
      }),
    });

    try {
      // trySettlePanel blocks on `tasks FOR SHARE` until closingTx commits!
      await untilABackendWaitsForLock(observer, "transactionid");
    } finally {
      release.resolve();
      await closingTx;
    }
    await settling;

    // Also race two direct trySettlePanel calls after close: zero cards are posted!
    await Promise.all([
      trySettlePanel(database.db, created.id, { wakeDepthLimit: 4, now: new Date() }),
      trySettlePanel(database.db, created.id, { wakeDepthLimit: 4, now: new Date() }),
    ]);

    const [row] = await database.db.select().from(panels).where(eq(panels.id, created.id));
    expect(row?.status).toBe("canceled");
    expect(row?.settledMessageId).toBeNull();
  });

  it("deduplicates concurrent automatic review=pr triggers to at most one panel and recovers orphaned panels across server restart", async () => {
    startedFrames = [];
    const task = (
      await api.createTask(workspace.owner, {
        title: "Concurrent auto PR review + restart recovery",
        assignee: workspace.agent.handle,
      })
    ).body.task;
    const taskRun = await database.db.transaction((tx) =>
      startRun(tx, workspace, { taskId: task.id, targetConversationId: task.workroom_conversation_id }),
    );
    await api.updateTask(taskRun.asRun, task.ref, { status: "in_progress", labels: { review: "pr" } });
    await database.db.insert(taskWorkspaces).values({
      taskId: task.id,
      runnerId: workspace.runnerId,
      repoPath: "/Users/test/space/pier",
      path: "/Users/test/.pier/worktrees/T-auto/pier",
      branch: "pier/T-auto",
      madeBy: workspace.agentId,
    });

    const pr: PrStatusDto = {
      repo: "RubyCatCo/Pier",
      number: 301,
      url: "https://github.com/RubyCatCo/Pier/pull/301",
      state: "open",
      head: HEAD_SHA,
      base_ref: "main",
    };

    await Promise.all([
      panelsSvc.reviewOpenPrs(task.id, [pr]),
      panelsSvc.reviewOpenPrs(task.id, [pr]),
      panelsSvc.reviewOpenPrs(task.id, [pr]),
    ]);

    const autoPanels = await database.db
      .select()
      .from(panels)
      .where(and(eq(panels.taskId, task.id), eq(panels.trigger, "pr")));
    expect(autoPanels).toHaveLength(1);
    expect(autoPanels[0]!.status).toBe("running");

    // Simulate server restart: close panelsSvc, create a fresh service on the same DB, and have the runner reconnect with active_panel_run_ids: [] (daemon restarted too).
    panelsSvc.close();
    panelsSvc = makePanelsService(database.db);
    await panelsSvc.ready(workspace.runnerId, [PANEL_RUN_FEATURE], []);

    const [recovered] = await database.db.select().from(panels).where(eq(panels.id, autoPanels[0]!.id));
    expect(recovered?.status).toBe("failed");
    expect(recovered?.settledMessageId).not.toBeNull();

    // Concurrent manual review requests on real Postgres serialize via `FOR NO KEY UPDATE` without HTTP 500:
    // duplicate idempotency_key replays (`202` + `200`), and distinct keys return `202` + `409 TASK_CONFLICT`.
    api = apiClient(
      createApp({
        db: database.db,
        isDraining: () => false,
        panels: panelsSvc,
      }),
    );
    const planMsg = (await api.send(workspace.owner, task.ref, "Plan under real Postgres concurrency")).body.message;
    const [same1, same2] = await Promise.all([
      api.reviewTask(workspace.owner, task.ref, { plan: `${task.ref}:${planMsg.conv_seq}`, idempotency_key: "pg-same" }),
      api.reviewTask(workspace.owner, task.ref, { plan: `${task.ref}:${planMsg.conv_seq}`, idempotency_key: "pg-same" }),
    ]);
    expect([same1.status, same2.status].toSorted()).toEqual([200, 202]);
    expect(same1.body.panel.id).toBe(same2.body.panel.id);
  });

  describe("asked for while the owner changes which Claude account pays (T-2321)", () => {
    const [TEAM, SPARE]: readonly ClaudeAccountRef[] = [{ name: "team", who: "keel" }, { name: "spare", who: "alice" }] as const;

    it.each(["by hand, the assignee's own", "for a pull request, its computer's default"])("%s: it waits for the change and is on the new one", async (which) => {
      const byHand = which.startsWith("by hand");
      const accounts = [TEAM!, SPARE!].map((account): ClaudeAccountReport => ({ ...account, email: `${account.who}@example.com`, catalog: BOTH_ISOLATED.claude! }));
      await createClaudeAccounts(database.db).reported(workspace.runnerId, { directory: "/Users/ada/.pier/runtimes/claude", accounts }, new Date());
      await setDefaultAccount(database.db, TEAM!);
      const agent = await database.db.transaction((tx) => createActor(tx, "agent", { defaultRunnerId: workspace.runnerId, runtime: "codex" }));
      if (byHand) await database.db.update(actors).set({ claudeAccounts: [TEAM!] }).where(eq(actors.id, agent.id));
      const task = (await api.createTask(workspace.owner, { title: "Whose account", assignee: agent.handle, labels: { review: "pr" } })).body.task;
      await database.db.insert(taskWorkspaces).values({
        taskId: task.id,
        runnerId: workspace.runnerId,
        repoPath: "/Users/test/space/pier",
        path: `/Users/test/.pier/worktrees/${task.ref}/pier`,
        branch: `pier/${task.ref}`,
        madeBy: agent.id,
      });
      const plan = (await api.send(workspace.owner, task.ref, "Plan")).body.message;
      const pr: PrStatusDto = { repo: REPO, number: 302, url: `https://github.com/${REPO}/pull/302`, state: "open", head: HEAD_SHA, base_ref: "main" };
      startedFrames = [];

      let review: Promise<unknown> | undefined;
      await database.db.transaction(async (tx) => {
        await (byHand ? tx.update(actors).set({ claudeAccounts: [SPARE!] }).where(eq(actors.id, agent.id)) : setDefaultAccount(tx, SPARE!));
        review = byHand ? api.reviewTask(workspace.owner, task.ref, { plan: `${task.ref}:${plan.conv_seq}` }) : panelsSvc.reviewOpenPrs(task.id, [pr]);
        await untilABackendWaitsForLock(observer, "transactionid");
      });
      await review;
      expect(startedFrames).toMatchObject([{ claude_account: SPARE }]);
    });
  });
});
