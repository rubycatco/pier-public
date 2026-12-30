import { and, eq, inArray } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import {
  CHECK_IN_AFTER_MS,
  OWN_CLAUDE_ACCOUNT,
  PANEL_LIMITS,
  PANEL_RUN_FEATURE,
  type ChannelsResponse,
  type ClaudeAccountReport,
  type PanelStartFrame,
  type PanelSubjectDto,
  type PanelStopFrame,
  type PrStatusDto,
  type RuntimeCatalogDto,
  type ServerFrame,
  type TaskReviewMaterialFrame,
  type TaskReviewMaterialRequestFrame,
} from "@pier/shared/protocol";
import { panelAnswerFrameSchema, panelStartFrameSchema, REVIEW_OUTPUT_JSON_SCHEMA } from "@pier/shared/core";

import { generateToken, hashToken } from "../auth/tokens.ts";
import type { Database } from "../db/client.ts";
import {
  actors,
  credentialLimits,
  messages,
  panelRuns,
  panels,
  runners,
  runs,
  taskWorkspaces,
} from "../db/schema.ts";
import {
  createActor,
  createConversation,
  createPgliteDatabase,
  emptyDatabase,
  firstRow,
  seedWorkspace,
  startRun,
  type Workspace,
} from "../db/testing.ts";
import { createApp } from "../http/app.ts";
import { apiClient, type ApiClient } from "../http/testing.ts";
import { createClaudeAccounts } from "../runs/claudeAccounts.ts";
import { clearLimit, credentialKeyOf, recordLimit } from "../runs/credentialLimits.ts";
import { createRunLogs } from "../runs/runLogs.ts";
import { findOwed } from "../obligations/owed.ts";
import { checkInOnQuietTasks } from "../tasks/checkIn.ts";
import { watchOnce } from "../tasks/prWatch.ts";
import type { TaskPrs } from "../tasks/taskPrs.ts";
import { getConversationUsage, getConversationUsageSummary } from "../usage/conversationUsage.ts";
import { getWorkspaceUsage, HEADLESS_PANELS_SERIES_KEY } from "../usage/workspaceUsage.ts";
import { appendMessage } from "../messages/appendMessage.ts";
import { BY_SERVER } from "../messages/byServer.ts";
import { clipMaterial, composeReviewPrompt, PANEL_CONCLUSION_KEY, REVIEW_SYSTEM_PROMPT } from "./materials.ts";
import { createPanels, type Panels } from "./service.ts";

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

const CLAUDE_ONLY_ISOLATED: Record<string, RuntimeCatalogDto> = {
  claude: BOTH_ISOLATED.claude!,
  codex: {
    status: "ok",
    models: [{ id: "gpt-6.2-astra", display_name: "GPT-6.2 Astra", default: true }],
    isolated_panel_reason: "Codex 0.177.0 or later is required for isolated headless panels (0.168.0 installed).",
  },
};

const BASE_SHA = "1111111111111111111111111111111111111111";
const HEAD_SHA_1 = "2222222222222222222222222222222222222222";
const HEAD_SHA_2 = "3333333333333333333333333333333333333333";
// Fixtures write `repo_key: REPO`: gitleaks reads a `*key` field set to a long lowercase string literal as an API key.
const REPO = "rubycatco/pier";
const SAMPLE_USAGE = { input: 1_500, input_new: 500, cache_read: 1_000, cache_write: 0, output: 250 } as const;

let database: Database;
let workspace: Workspace;
let panelsSvc: Panels;
let api: ApiClient;
let clock: { now: Date };
let onlineRunners: Set<string>;
let pausedRunners: Set<string>;
/** Those whose daemon cannot be told which Claude account to use. */
let olderDaemons: Set<string>;
/** What browsers would be told of Runs. */
let runAnnouncements: unknown[];
let startedFrames: { runnerId: string; frame: PanelStartFrame }[];
let stoppedFrames: { runnerId: string; frame: PanelStopFrame }[];
let materialHandler: (
  runnerId: string,
  req: TaskReviewMaterialRequestFrame,
) => Omit<TaskReviewMaterialFrame, "type" | "request_id">;
let watchedPrsByRunner: Map<string, PrStatusDto[]>;

beforeAll(async () => {
  database = await createPgliteDatabase();
});

afterAll(async () => {
  panelsSvc?.close();
  await database.close();
});

beforeEach(async () => {
  panelsSvc?.close();
  await emptyDatabase(database.db);
  workspace = await database.db.transaction(seedWorkspace);
  await database.db
    .update(runners)
    .set({ runtimeModels: BOTH_ISOLATED })
    .where(eq(runners.id, workspace.runnerId));

  clock = { now: new Date("2026-12-19T07:00:00.000Z") };
  onlineRunners = new Set([workspace.runnerId]);
  pausedRunners = new Set();
  olderDaemons = new Set();
  startedFrames = [];
  stoppedFrames = [];
  watchedPrsByRunner = new Map();
  materialHandler = (_runnerId, req) => ({
    outcome: "ok",
    repo_key: REPO,
    base_ref: req.base_ref ?? "main",
    base_commit: BASE_SHA,
    head_commit: req.commit ?? HEAD_SHA_1,
    diff: "diff --git a/src/a.ts b/src/a.ts\n--- a/src/a.ts\n+++ b/src/a.ts\n@@ -1 +1 @@\n-const a = 1;\n+const a = 2;\n",
    diff_truncated: false,
    ...(req.prior_commit === undefined
      ? {}
      : {
          incremental_diff: "diff --git a/src/a.ts b/src/a.ts\n+const a = 3;\n",
          incremental_truncated: false,
        }),
  });

  const taskPrs: TaskPrs = {
    canAsk: (runnerId) => (onlineRunners.has(runnerId) ? true : undefined),
    ask: async () => ({ type: "task:prs", request_id: "pr-ask", open_prs: [] }),
    canWatch: (runnerId) => onlineRunners.has(runnerId),
    watch: async (runnerId, req) => ({
      type: "task:pr_watch",
      request_id: "pr-req",
      tasks: req.tasks.map((t) => ({
        task_ref: t.task_ref,
        prs: watchedPrsByRunner.get(runnerId) ?? [],
      })),
    }),
    answered: () => {},
    ready: () => {},
    disconnected: () => {},
  };

  const runLogs = createRunLogs({
    db: database.db,
    send: (runnerId, frame) => {
      if (!onlineRunners.has(runnerId) || frame.type !== "run:logs_request") return false;
      queueMicrotask(() => {
        runLogs.answered(runnerId, {
          type: "run:logs",
          request_id: frame.request_id,
          first: 0,
          total: 1,
          entries: [{ at: clock.now.toISOString(), kind: "text", text: "isolated panel transcript" }],
        });
      });
      return true;
    },
  });

  runAnnouncements = [];
  panelsSvc = createPanels({
    db: database.db,
    onRunsChanged: () => runAnnouncements.push("runs"),
    onRunActivity: (run) => runAnnouncements.push(run),
    send: (runnerId: string, frame: ServerFrame) => {
      if (!onlineRunners.has(runnerId)) return false;
      if (frame.type === "task:review_material_request") {
        const built = materialHandler(runnerId, frame);
        queueMicrotask(() => {
          panelsSvc.materialAnswered(runnerId, {
            type: "task:review_material",
            request_id: frame.request_id,
            ...built,
          });
        });
        return true;
      }
      if (frame.type === "panel:start") {
        startedFrames.push({ runnerId, frame });
        return true;
      }
      if (frame.type === "panel:stop") {
        stoppedFrames.push({ runnerId, frame });
        return true;
      }
      return true;
    },
    isRunnerOnline: (runnerId) => onlineRunners.has(runnerId),
    acceptsWork: (runnerId) => onlineRunners.has(runnerId) && !pausedRunners.has(runnerId),
    knowsClaudeAccounts: (runnerId) => !olderDaemons.has(runnerId),
    taskPrs,
    wakeDepthLimit: 4,
    now: () => clock.now,
    sweepEveryMs: 0,
  });

  await panelsSvc.ready(workspace.runnerId, [PANEL_RUN_FEATURE], []);

  const app = createApp({
    db: database.db,
    isDraining: () => false,
    now: () => clock.now,
    panels: panelsSvc,
    runLogs,
    taskPrs,
    isRunnerOnline: (runnerId) => onlineRunners.has(runnerId),
    onTaskChanged: (change) => {
      if (change.stoppedPanelRuns !== undefined) {
        panelsSvc.stopRuns(change.stoppedPanelRuns, "ended");
      }
    },
  });
  api = apiClient(app);
});

/** The agents a message calls on now: those with a row for it that may be handed over (T-1136, obligations/owed.ts). */
async function actuallyWokenAgents(messageId: string, wakeDepthLimit = 4): Promise<string[]> {
  const owed = await findOwed(database.db, wakeDepthLimit);
  return owed.filter((each) => each.causes.some((cause) => cause.id === messageId)).map((each) => each.agentId).toSorted();
}

async function addTaskWorkspace(
  taskId: string,
  repoPath = "/Users/test/space/pier",
  worktreePath = "/Users/test/.pier/worktrees/T-1/pier",
  runnerId = workspace.runnerId,
): Promise<void> {
  await database.db.insert(taskWorkspaces).values({
    taskId,
    runnerId,
    repoPath,
    path: worktreePath,
    branch: "pier/T-test",
    madeBy: workspace.agentId,
  });
}

/** A panel written straight into the database, as one from before an upgrade may be, with one run per runtime. */
async function insertPanel(
  values: {
    readonly kind: "discuss" | "consult";
    readonly status: "running" | "completed";
    readonly conversationId: string;
    readonly subject: PanelSubjectDto;
  },
  models: readonly { readonly runtime: "claude" | "codex"; readonly position?: string; readonly flipCondition?: string; readonly body?: string }[],
): Promise<{ readonly panelId: string; readonly runIds: string[] }> {
  const ended = values.status === "running" ? null : clock.now;
  const [panel] = await database.db
    .insert(panels)
    .values({
      kind: values.kind,
      status: values.status,
      conversationId: values.conversationId,
      requestedBy: workspace.ownerId,
      subjectKind: values.subject.kind,
      subject: values.subject,
      createdAt: clock.now,
      deadlineAt: new Date(clock.now.getTime() + PANEL_LIMITS.runtimeTimeoutMs),
      settledAt: ended,
    })
    .returning({ id: panels.id });
  const rows = await database.db
    .insert(panelRuns)
    .values(
      models.map((run, ordinal) => ({
        panelId: panel!.id,
        runnerId: workspace.runnerId,
        ordinal,
        runtime: run.runtime,
        model: run.runtime === "claude" ? "claude-opus-5-5" : "gpt-6.2-astra",
        status: values.status,
        position: run.position ?? null,
        flipCondition: run.flipCondition ?? null,
        body: run.body ?? null,
        startedAt: clock.now,
        endedAt: ended,
      })),
    )
    .returning({ id: panelRuns.id });
  return { panelId: panel!.id, runIds: rows.map((row) => row.id) };
}

describe("retired pier discuss (T-1397)", () => {
  it("answers its route with 404, and still shows a discussion's card and panel from before", async () => {
    const asked = (await api.send(workspace.owner, `#${workspace.channelName}`, "Ship now or wait?")).body.message;
    const target = `#${workspace.channelName}:${asked.conv_seq}`;
    const retired = await api.call<unknown>(workspace.owner.token, "POST", `/api/conversations/${encodeURIComponent(target)}/discuss`, {
      body: {},
    });
    expect([retired.status, retired.error?.code]).toEqual([404, "NOT_FOUND"]);
    expect(await database.db.select({ id: panels.id }).from(panels)).toEqual([]);

    // A discussion that settled before the retirement: its rows, and the card settling wrote in the thread.
    const reply = (await api.send(workspace.owner, target, "Weigh both sides.")).body.message;
    const thread = (await api.read(workspace.owner, target)).body.conversation;
    const subject: PanelSubjectDto = { kind: "message", source_target: target, source_seq: asked.conv_seq };
    const { panelId, runIds } = await insertPanel({ kind: "discuss", status: "completed", conversationId: thread.id, subject }, [
      { runtime: "claude", position: "Wait for the review.", flipCondition: "A dry run passes.", body: "The migration rewrites two tables." },
      { runtime: "codex", position: "Ship now.", flipCondition: "Any write fails.", body: "The change is small." },
    ]);
    const shown = (await api.panel(workspace.owner, panelId)).body.panel;
    expect([shown.kind, shown.status, shown.subject]).toEqual(["discuss", "completed", subject]);
    expect(shown.models.map((run) => [run.runtime, run.position, run.flip_condition])).toEqual([
      ["claude", "Wait for the review.", "A dry run passes."],
      ["codex", "Ship now.", "Any write fails."],
    ]);
    const conclusion = { panel_id: panelId, kind: "discuss" as const, trigger: "manual" as const, status: "completed" as const, subject, summary: "claude: Wait for the review. · codex: Ship now.", models: shown.models };
    await database.db.transaction((tx) =>
      appendMessage(tx, {
        conversationId: thread.id,
        senderId: workspace.ownerId,
        kind: "event",
        content: `TL;DR: ${conclusion.summary}`,
        metadata: { ...BY_SERVER, [PANEL_CONCLUSION_KEY]: conclusion },
        countsUnread: true,
        breaksFreshness: false,
      }),
    );
    const card = (await api.read(workspace.owner, target)).body.messages.find((message) => message.conv_seq > reply.conv_seq);
    expect(card?.panel).toMatchObject({ panel_id: panelId, kind: "discuss", status: "completed" });
    expect(card?.panel?.models.map((run) => [run.id, run.position])).toEqual([
      [runIds[0], "Wait for the review."],
      [runIds[1], "Ship now."],
    ]);
  });

  it("cancels a discussion still running from before the retirement, stopping its runs and writing no card", async () => {
    const asked = (await api.send(workspace.owner, `#${workspace.channelName}`, "Still discussing?")).body.message;
    const target = `#${workspace.channelName}:${asked.conv_seq}`;
    expect((await api.send(workspace.owner, target, "Reply")).status).toBe(201);
    const thread = (await api.read(workspace.owner, target)).body.conversation;
    const { panelId, runIds } = await insertPanel(
      { kind: "discuss", status: "running", conversationId: thread.id, subject: { kind: "message", source_target: target, source_seq: asked.conv_seq } },
      [{ runtime: "claude" }, { runtime: "codex" }],
    );

    // One model answers: the other still runs, so nothing settles yet.
    await panelsSvc.answered(workspace.runnerId, {
      type: "panel:answer",
      panel_run_id: runIds[0]!,
      outcome: "completed",
      model: "claude-opus-5-5",
      output: JSON.stringify({ position: "Wait.", flip_condition: "None.", body: "Late answer." }),
    });
    expect((await api.panel(workspace.owner, panelId)).body.panel.status).toBe("running");

    // Past its deadline the sweep ends it: canceled, the other run stopped, and no card in the thread.
    clock.now = new Date(clock.now.getTime() + PANEL_LIMITS.runtimeTimeoutMs + 1_000);
    await panelsSvc.sweep();
    expect((await api.panel(workspace.owner, panelId)).body.panel.status).toBe("canceled");
    expect(stoppedFrames).toEqual([{ runnerId: workspace.runnerId, frame: { type: "panel:stop", panel_run_id: runIds[1], reason: "ended" } }]);
    const inThread = await database.db.select({ metadata: messages.metadata }).from(messages).where(eq(messages.conversationId, thread.id));
    expect(inThread.filter((message) => Object.hasOwn(message.metadata, PANEL_CONCLUSION_KEY))).toEqual([]);
  });
});

describe("retired pier consult (T-1554)", () => {
  const question: PanelSubjectDto = {
    kind: "question",
    channel: "#ops",
    question: "Is this sound?",
    files: [{ name: "plan.md", length: 1_200 }],
    advisors: [{ id: "a1", name: "astra", runtime: "codex", model: "gpt-6.2-astra", effort: "high" }],
  };

  it("answers its route with 404, and a channel neither has nor takes advisors", async () => {
    const asked = await api.call<unknown>(workspace.agent.token, "POST", "/api/consult", { body: { question: "Is this sound?" } });
    expect([asked.status, asked.error?.code]).toEqual([404, "NOT_FOUND"]);
    expect(await database.db.select({ id: panels.id }).from(panels)).toEqual([]);

    const set = await api.call<unknown>(workspace.owner.token, "PATCH", `/api/channels/${encodeURIComponent(workspace.channelName)}`, {
      body: { advisors: [{ runtime: "codex" }] },
    });
    expect([set.status, set.error?.code]).toEqual([400, "INVALID_REQUEST"]);
    const listed = await api.call<ChannelsResponse>(workspace.owner.token, "GET", "/api/channels");
    expect(listed.body.channels.map((channel) => Object.hasOwn(channel, "advisors"))).toEqual([false]);
  });

  it("still shows the card of a consult from before, with each answer's advisor, session and tokens", async () => {
    const asked = (await api.send(workspace.owner, `#${workspace.channelName}`, "Sound?")).body.message;
    const { panelId, runIds } = await insertPanel(
      { kind: "consult", status: "completed", conversationId: workspace.channelId, subject: question },
      [{ runtime: "codex", body: "It holds." }],
    );
    const shown = (await api.panel(workspace.owner, panelId)).body.panel;
    expect([shown.kind, shown.status, shown.subject]).toEqual(["consult", "completed", question]);
    expect(shown.models.map((run) => [run.id, run.body])).toEqual([[runIds[0], "It holds."]]);

    // What settling wrote then: the card holds the session and the tokens itself, so it needs no column for them.
    const model = { ...shown.models[0]!, advisor: "astra", effort: "high", session: { turn: 2 }, tokens: { input: 41_234, cache_read: 39_800, output: 1_300 } };
    const conclusion = { panel_id: panelId, kind: "consult" as const, trigger: "manual" as const, status: "completed" as const, subject: question, summary: "astra answered.", models: [model] };
    await database.db.transaction((tx) =>
      appendMessage(tx, {
        conversationId: workspace.channelId,
        senderId: workspace.agent.id,
        kind: "event",
        content: conclusion.summary,
        metadata: { ...BY_SERVER, [PANEL_CONCLUSION_KEY]: conclusion },
        countsUnread: false,
        breaksFreshness: false,
      }),
    );
    const card = (await api.read(workspace.owner, `#${workspace.channelName}`)).body.messages.find((message) => message.conv_seq > asked.conv_seq);
    expect(card?.panel).toMatchObject({ panel_id: panelId, kind: "consult", status: "completed", subject: question, models: [model] });
  });

  it("cancels a consult still running from before the retirement when its answer comes, writing no card", async () => {
    const { panelId, runIds } = await insertPanel(
      { kind: "consult", status: "running", conversationId: workspace.channelId, subject: question },
      [{ runtime: "codex" }],
    );
    // As an older daemon answers it: with the session's turn, which nothing reads now.
    const answer = panelAnswerFrameSchema.parse({
      type: "panel:answer",
      panel_run_id: runIds[0]!,
      outcome: "completed",
      model: "gpt-6.2-astra",
      output: "It holds.",
      session_turn: 1,
    });
    await panelsSvc.answered(workspace.runnerId, answer);
    expect((await api.panel(workspace.owner, panelId)).body.panel.status).toBe("canceled");
    const inChannel = await database.db.select({ metadata: messages.metadata }).from(messages).where(eq(messages.conversationId, workspace.channelId));
    expect(inChannel.filter((message) => Object.hasOwn(message.metadata, PANEL_CONCLUSION_KEY))).toEqual([]);
  });
});

describe("pier task review bare defaults, permissions, and heterogeneous model selection", () => {
  it("handles bare review across no workspace, dirty/no-commit worktree, multi-repo, no heterogeneous model, and fenced/bystander callers", async () => {
    const task = (
      await api.createTask(workspace.owner, {
        title: "Implement isolated review",
        assignee: workspace.agent.handle,
      })
    ).body.task;
    const taskRun = await database.db.transaction((tx) =>
      startRun(tx, workspace, { taskId: task.id, targetConversationId: task.workroom_conversation_id }),
    );
    await api.updateTask(taskRun.asRun, task.ref, { status: "in_progress" });

    // Bystander agent (and even the same agent's coordinator Run outside the Task) is forbidden from starting review or setting review=pr!
    const bystander = await database.db.transaction((tx) =>
      createActor(tx, "agent", { defaultRunnerId: workspace.runnerId, runtime: "codex" }),
    );
    const coordinatorRun = await database.db.transaction((tx) => startRun(tx, workspace));
    expect((await api.reviewTask(bystander, task.ref)).status).toBe(403);
    expect((await api.reviewTask(coordinatorRun.asRun, task.ref)).status).toBe(403);
    expect((await api.updateTask(bystander, task.ref, { labels: { review: "pr" } })).status).toBe(403);
    expect((await api.updateTask(coordinatorRun.asRun, task.ref, { labels: { review: "pr" } })).status).toBe(403);

    // 1. Bare review with NO workspace -> 400 INVALID_REQUEST telling how to create a workspace or pass --plan.
    const noWs = await api.reviewTask(taskRun.asRun, task.ref);
    expect(noWs.status).toBe(400);
    expect(noWs.error?.code).toBe("INVALID_REQUEST");

    // 2. Multi-repo without --repo -> 400 INVALID_REQUEST naming both repositories.
    await addTaskWorkspace(task.id, "/Users/test/space/pier", "/Users/test/.pier/worktrees/T-1/pier");
    await addTaskWorkspace(task.id, "/Users/test/space/oar", "/Users/test/.pier/worktrees/T-1/oar");
    const multiRepo = await api.reviewTask(taskRun.asRun, task.ref);
    expect(multiRepo.status).toBe(400);
    expect(multiRepo.error?.message).toContain("multiple git workspaces");

    // 3. Dirty worktree or 0 commits -> 409 TASK_CONFLICT.
    materialHandler = () => ({ outcome: "dirty_worktree", repo_key: REPO, reason: "Uncommitted changes." });
    expect((await api.reviewTask(taskRun.asRun, task.ref, { repo: "pier" })).status).toBe(409);
    materialHandler = () => ({ outcome: "no_commits", repo_key: REPO, reason: "No commits ahead of main." });
    expect((await api.reviewTask(taskRun.asRun, task.ref, { repo: "pier" })).status).toBe(409);

    // 4. No heterogeneous isolated model (assignee is claude, only claude is isolated-capable) -> 503 RUNNER_UNAVAILABLE (never self-family!).
    await database.db
      .update(runners)
      .set({ runtimeModels: CLAUDE_ONLY_ISOLATED })
      .where(eq(runners.id, workspace.runnerId));
    materialHandler = () => ({
      outcome: "ok",
      repo_key: REPO,
      base_ref: "main",
      base_commit: BASE_SHA,
      head_commit: HEAD_SHA_1,
      diff: "+ok\n",
      diff_truncated: false,
    });
    const noHetero = await api.reviewTask(taskRun.asRun, task.ref, { repo: "pier" });
    expect(noHetero.status).toBe(503);
    expect(noHetero.error?.code).toBe("RUNNER_UNAVAILABLE");

    // Restore codex isolated support -> dispatches to codex (heterogeneous to claude assignee)!
    await database.db
      .update(runners)
      .set({ runtimeModels: BOTH_ISOLATED })
      .where(eq(runners.id, workspace.runnerId));
    await database.db.update(runners).set({ config: { disabled_runtimes: ["codex"] } }).where(eq(runners.id, workspace.runnerId));
    const off = await api.reviewTask(taskRun.asRun, task.ref, { repo: "pier" });
    expect(off.status).toBe(503);
    expect(off.error?.message).toContain("codex is turned off");
    expect(startedFrames).toHaveLength(0);
    await database.db.update(runners).set({ config: {} }).where(eq(runners.id, workspace.runnerId));
    const okReview = await api.reviewTask(taskRun.asRun, task.ref, { repo: "pier" });
    expect(okReview.status).toBe(202);
    expect(startedFrames).toHaveLength(1);
    expect(startedFrames[0]!.frame.runtime).toBe("codex");

    // TaskDto.active_panel and RunsResponse.panels reflect the live panel; transcript logs enforce visibleTo even for admin agents!
    const shownTask = (await api.task(workspace.owner, task.ref)).body.task;
    expect(shownTask.active_panel).toMatchObject({ id: okReview.body.panel.id, runtime: "codex", trigger: "manual" });
    const liveRuns = (await api.runs(workspace.owner)).body;
    expect(liveRuns.panels).toHaveLength(1);
    const panelRunId = startedFrames[0]!.frame.panel_run_id;
    expect((await api.runLogs(workspace.owner, panelRunId)).status).toBe(200);

    // Owner stops the in-flight panel run via POST /api/runs/:id/stop -> cancels without posting a card.
    const stopped = await api.stopRun(workspace.owner, panelRunId);
    expect(stopped.status).toBe(200);
    expect((await api.panel(workspace.owner, okReview.body.panel.id)).body.panel.status).toBe("canceled");
    expect((await api.task(workspace.owner, task.ref)).body.task.active_panel).toBeNull();

    // Fenced Run is rejected with 409 LEASE_FENCED per DESIGN.md §6 rule 4.
    await database.db.update(runs).set({ status: "fenced" }).where(eq(runs.id, taskRun.id));
    const fencedCall = await api.reviewTask(taskRun.asRun, task.ref, { repo: "pier" });
    expect(fencedCall.status).toBe(409);
    expect(fencedCall.error?.code).toBe("LEASE_FENCED");
  });

  it("denies admin agents outside a private channel from reading panel_run transcripts in that private channel", async () => {
    const adminAgent = await database.db.transaction((tx) =>
      createActor(tx, "agent", { role: "admin", defaultRunnerId: workspace.runnerId, runtime: "claude" }),
    );
    const privateChannel = await database.db.transaction((tx) =>
      createConversation(tx, { kind: "private", name: "exec-only" }, [workspace.ownerId]),
    );
    const advisor = { id: "00000000-0000-4000-8000-000000000001", name: "opus", runtime: "claude" as const, model: null, effort: null };
    const { panelId, runIds } = await insertPanel(
      {
        kind: "consult",
        status: "running",
        conversationId: privateChannel.id,
        subject: { kind: "question", channel: `#${privateChannel.name}`, question: "Private architecture question", advisors: [advisor] },
      },
      [{ runtime: "claude" }],
    );
    const panelRunId = runIds[0]!;

    expect((await api.runLogs(workspace.owner, panelRunId)).status).toBe(200);
    expect((await api.runLogs(adminAgent, panelRunId)).status).toBe(404);
    expect((await api.panel(workspace.owner, panelId)).status).toBe(200);
    expect((await api.panel(adminAgent, panelId)).status).toBe(404);
    // GET /api/runs redacts private conversation details for non-members.
    const seenByAdmin = (await api.runs(adminAgent)).body.panels ?? [];
    expect(seenByAdmin.find((p) => p.id === panelRunId)?.conversation).toBeNull();
  });
});

describe("automatic review=pr deduplication, base_ref locking, and at-most-once failure rule", () => {
  it("stays off by default, locks diff to PR base_ref across machines, retries when undispatched, and does NOT re-trigger after a failed/timed-out/stopped dispatch", async () => {
    // Add a second runner holding a clone of the same repo at a DIFFERENT local path to prove cross-machine repo_key deduplication.
    const runner2Id = await database.db.transaction(async (tx) => {
      const row = firstRow(
        await tx
          .insert(runners)
          .values({
            name: "mini-2",
            kind: "local_daemon",
            tokenHash: hashToken(generateToken("pier_rnr")),
            ownerActorId: workspace.ownerId,
            runtimeModels: BOTH_ISOLATED,
          })
          .returning({ id: runners.id }),
      );
      return row.id;
    });
    onlineRunners.add(runner2Id);
    await panelsSvc.ready(runner2Id, [PANEL_RUN_FEATURE], []);

    const task = (
      await api.createTask(workspace.owner, {
        title: "Ship feature on release branch",
        assignee: workspace.agent.handle,
      })
    ).body.task;
    const taskRun = await database.db.transaction((tx) =>
      startRun(tx, workspace, { taskId: task.id, targetConversationId: task.workroom_conversation_id }),
    );
    await api.updateTask(taskRun.asRun, task.ref, { status: "in_progress" });
    await addTaskWorkspace(task.id, "/Users/mac/space/pier", "/Users/mac/.pier/worktrees/T-2/pier", workspace.runnerId);
    await addTaskWorkspace(task.id, "/home/mini/repos/pier", "/home/mini/.pier/worktrees/T-2/pier", runner2Id);

    const openPr: PrStatusDto = {
      repo: "RubyCatCo/Pier",
      number: 99,
      url: "https://github.com/RubyCatCo/Pier/pull/99",
      state: "open",
      head: HEAD_SHA_1,
      base_ref: "release/2026-12",
      checks: { signature: "pass", total: 4, failed: [] },
    };
    watchedPrsByRunner.set(workspace.runnerId, [openPr]);
    watchedPrsByRunner.set(runner2Id, [openPr]);

    let capturedBaseRef: string | undefined;
    materialHandler = (_runnerId, req) => {
      capturedBaseRef = req.base_ref;
      return {
        outcome: "ok",
        repo_key: REPO,
        base_ref: req.base_ref ?? "main",
        base_commit: BASE_SHA,
        head_commit: req.commit ?? HEAD_SHA_1,
        diff: "+feature\n",
        diff_truncated: false,
      };
    };

    const runWatchRound = () =>
      watchOnce({
        db: database.db,
        taskPrs: {
          canAsk: (id) => (onlineRunners.has(id) ? true : undefined),
          ask: async () => ({ type: "task:prs", request_id: "r-ask", open_prs: [] }),
          canWatch: (id) => onlineRunners.has(id),
          watch: async (id, req) => ({
            type: "task:pr_watch",
            request_id: "r",
            tasks: req.tasks.map((t) => ({ task_ref: t.task_ref, prs: watchedPrsByRunner.get(id) ?? [] })),
          }),
          answered: () => {},
          ready: () => {},
          disconnected: () => {},
        },
        wakeDepthLimit: 4,
        now: () => clock.now,
        onWritten: () => {},
        onOpenPrs: (taskId, prs) => panelsSvc.reviewOpenPrs(taskId, prs),
      });

    // Default off: watch round posts PR events but starts 0 panels.
    await runWatchRound();
    expect(startedFrames).toHaveLength(0);

    // Assigned Task's own Run enables review=pr in 1 step.
    expect((await api.updateTask(taskRun.asRun, task.ref, { labels: { review: "pr" } })).status).toBe(200);

    // If runners are paused/undispatchable, no panel row is created yet so the next round CAN dispatch once unpaused.
    pausedRunners.add(workspace.runnerId);
    pausedRunners.add(runner2Id);
    await runWatchRound();
    expect(startedFrames).toHaveLength(0);

    pausedRunners.clear();
    // Neither can run Codex. Enable only the busier machine and check where the next round sends it.
    await database.db.update(runners).set({ config: { disabled_runtimes: ["codex"] } })
      .where(inArray(runners.id, [workspace.runnerId, runner2Id]));
    await runWatchRound();
    expect(startedFrames).toHaveLength(0);
    await database.db.update(runners).set({ config: {} }).where(eq(runners.id, workspace.runnerId));
    await runWatchRound();
    expect(startedFrames).toMatchObject([{ runnerId: workspace.runnerId, frame: { runtime: "codex" } }]);
    await database.db.update(runners).set({ config: {} }).where(eq(runners.id, runner2Id));
    expect(capturedBaseRef).toBe("release/2026-12");

    // Simulate runtime timeout/failure on this dispatched auto-review.
    await panelsSvc.answered(startedFrames[0]!.runnerId, {
      type: "panel:answer",
      panel_run_id: startedFrames[0]!.frame.panel_run_id,
      outcome: "timed_out",
      reason: "Timed out.",
    });

    // Next 2-minute poll with the SAME (repo_key, base_commit, head_commit) MUST NOT re-trigger!
    startedFrames = [];
    clock.now = new Date(clock.now.getTime() + 120_000);
    await runWatchRound();
    expect(startedFrames).toHaveLength(0);

    // Explicit manual `pier task review` retry IS allowed on the same SHA!
    const manualRetry = await api.reviewTask(taskRun.asRun, task.ref, { repo: "/Users/mac/space/pier", pr: 99 });
    expect(manualRetry.status).toBe(202);
    expect(startedFrames).toHaveLength(1);
    await panelsSvc.answered(startedFrames[0]!.runnerId, {
      type: "panel:answer",
      panel_run_id: startedFrames[0]!.frame.panel_run_id,
      outcome: "timed_out",
      reason: "Timed out again.",
    });

    // If the target branch advances so merge-base `base_commit` changes WITHOUT changing `pr.head` or `pr.base_ref`,
    // `review=pr` resolves the new merge-base and dispatches one automatic review for the new `(base_commit, head_commit)` range!
    const advancedBaseSha = "9".repeat(40);
    materialHandler = (_runnerId, req) => ({
      outcome: "ok",
      repo_key: REPO,
      base_ref: req.base_ref ?? "main",
      base_commit: advancedBaseSha,
      head_commit: req.commit ?? HEAD_SHA_1,
      diff: "+smaller diff after target branch advance\n",
      diff_truncated: false,
    });
    startedFrames = [];
    clock.now = new Date(clock.now.getTime() + 120_000);
    await runWatchRound();
    expect(startedFrames).toHaveLength(1);
    const [newRangePanel] = await database.db
      .select()
      .from(panels)
      .where(and(eq(panels.taskId, task.id), eq(panels.baseCommit, advancedBaseSha)));
    expect(newRangePanel?.headCommit).toBe(HEAD_SHA_1);
    await panelsSvc.answered(startedFrames[0]!.runnerId, {
      type: "panel:answer",
      panel_run_id: startedFrames[0]!.frame.panel_run_id,
      outcome: "timed_out",
      reason: "Done.",
    });

    // Multi-repo Task where `org/backend` is cloned under `/code/service` (different basename) after `/code/app` (`org/frontend`):
    // `review=pr` probes past `/code/app` (`missing_commit` / wrong `repo_key`) and selects `/code/service` by `repo_key`!
    await addTaskWorkspace(task.id, "/code/app", "/code/.pier/T-2/app", workspace.runnerId);
    await addTaskWorkspace(task.id, "/code/service", "/code/.pier/T-2/service", workspace.runnerId);
    const backendPr: PrStatusDto = {
      repo: "org/backend",
      number: 105,
      url: "https://github.com/org/backend/pull/105",
      state: "open",
      head: HEAD_SHA_2,
      base_ref: "main",
      checks: { signature: "pass", total: 2, failed: [] },
    };
    watchedPrsByRunner.set(workspace.runnerId, [openPr, backendPr]);
    watchedPrsByRunner.set(runner2Id, []);

    materialHandler = (_runnerId, req) => {
      if (req.repo_path === "/code/service") {
        return {
          outcome: "ok",
          repo_key: "org/backend",
          base_ref: "main",
          base_commit: BASE_SHA,
          head_commit: HEAD_SHA_2,
          diff: "+backend service change\n",
          diff_truncated: false,
        };
      }
      if (req.repo_path === "/code/app") {
        return {
          outcome: "missing_commit",
          repo_key: "org/frontend",
          reason: "Commit not in frontend repo.",
        };
      }
      return {
        outcome: "ok",
        repo_key: REPO,
        base_ref: req.base_ref ?? "main",
        base_commit: advancedBaseSha,
        head_commit: HEAD_SHA_1,
        diff: "+already handled\n",
        diff_truncated: false,
      };
    };

    startedFrames = [];
    clock.now = new Date(clock.now.getTime() + 120_000);
    await runWatchRound();
    expect(startedFrames).toHaveLength(1);
    const [backendPanel] = await database.db
      .select()
      .from(panels)
      .where(and(eq(panels.taskId, task.id), eq(panels.repoKey, "org/backend")));
    expect(backendPanel?.repoPath).toBe("/code/service");
    expect(backendPanel?.headCommit).toBe(HEAD_SHA_2);
  });
});

describe("hop limits (14->15 vs 15->16 ahead of SELF_WAKE) and Task lifecycle", () => {
  it.each(["in_progress", "waiting_external"] as const)(
    "wakes the assignee at hop 14->15 and withholds wake with not_woken at hop 15->16 when Task is %s",
    async (mode) => {
      for (const [runDepth, shouldWake] of [
        [14, true],
        [15, false],
      ] as const) {
        const task = (
          await api.createTask(workspace.owner, {
            title: `Hop check ${mode} d=${runDepth}`,
            assignee: workspace.agent.handle,
          })
        ).body.task;
        await addTaskWorkspace(task.id);
        const taskRun = await database.db.transaction((tx) =>
          startRun(tx, workspace, {
            taskId: task.id,
            targetConversationId: task.workroom_conversation_id,
            wakeDepth: runDepth,
          }),
        );
        await api.updateTask(taskRun.asRun, task.ref, { status: "in_progress" });
        if (mode === "waiting_external") {
          await api.updateTask(taskRun.asRun, task.ref, {
            status: "waiting",
            waiting_on: "external",
            waiting_note: "Waiting for CI checks",
          });
        }

        startedFrames = [];
        const started = await api.reviewTask(taskRun.asRun, task.ref);
        expect(started.status).toBe(202);
        await panelsSvc.answered(workspace.runnerId, {
          type: "panel:answer",
          panel_run_id: startedFrames[0]!.frame.panel_run_id,
          outcome: "completed",
          model: "gpt-6.2-astra",
          output: JSON.stringify({
            verdict: "pass",
            summary: "Looks good.",
            body: "No issues.",
            prior_findings: [],
            new_findings: [],
          }),
        });

        const settled = (await api.panel(workspace.owner, started.body.panel.id)).body.panel;
        expect(settled.status).toBe("completed");
        const roomMsgs = (await api.read(workspace.owner, task.ref)).body.messages;
        const cardMsg = roomMsgs.find((m) => m.panel?.panel_id === settled.id)!;
        expect(cardMsg).toBeDefined();

        const woken = await actuallyWokenAgents(cardMsg.id);
        if (shouldWake) {
          expect(woken).toEqual([workspace.agentId]);
          expect(settled.not_woken).toBeUndefined();
        } else {
          // Even in waiting_on='external', hop 15->16 MUST NOT attach SELF_WAKE or wake the agent!
          expect(woken).toEqual([]);
          expect(settled.not_woken).toEqual({
            handles: [workspace.agent.handle],
            hop: 16,
            limit: 16,
            task_limit: 16,
          });
          expect(roomMsgs.some((m) => m.content.includes(`did not wake @${workspace.agent.handle}`))).toBe(true);
        }
      }
    },
  );

  it("refuses starting a review at hop >= 16, suppresses quiet-Task check-in while a panel runs, wakes a new assignee on handover, and cancels on Task close", async () => {
    const task = (
      await api.createTask(workspace.owner, {
        title: "Lifecycle & check-in",
        assignee: workspace.agent.handle,
      })
    ).body.task;
    await addTaskWorkspace(task.id);
    const hop16Run = await database.db.transaction((tx) =>
      startRun(tx, workspace, {
        taskId: task.id,
        targetConversationId: task.workroom_conversation_id,
        wakeDepth: 16,
      }),
    );
    await api.updateTask(hop16Run.asRun, task.ref, { status: "in_progress" });
    const refused = await api.reviewTask(hop16Run.asRun, task.ref);
    expect(refused.status).toBe(409);
    expect(refused.error?.code).toBe("WAKE_REFUSED");

    // End the agent's Run cleanly 40 minutes ago so checkIn.ts would normally check in, then start a review panel.
    const endedAt = new Date(clock.now.getTime() - CHECK_IN_AFTER_MS - 10 * 60_000);
    await database.db
      .update(runs)
      .set({ status: "stopped", endedAt, lastTurnEndedAt: endedAt, wakeDepth: 2 })
      .where(eq(runs.id, hop16Run.id));

    const started = await api.reviewTask(workspace.owner, task.ref);
    expect(started.status).toBe(202);

    // While the review panel is running, checkInOnQuietTasks MUST skip this Task!
    expect(await checkInOnQuietTasks(database.db, clock.now, 4)).toEqual([]);

    // Hand over the Task mid-flight to a second agent -> settlement wakes the NEW assignee!
    const newAgent = await database.db.transaction((tx) =>
      createActor(tx, "agent", { defaultRunnerId: workspace.runnerId, runtime: "codex" }),
    );
    await api.updateTask(workspace.owner, task.ref, { assignee: newAgent.handle });

    await panelsSvc.answered(workspace.runnerId, {
      type: "panel:answer",
      panel_run_id: startedFrames[0]!.frame.panel_run_id,
      outcome: "completed",
      model: "gpt-6.2-astra",
      output: JSON.stringify({
        verdict: "findings",
        summary: "One edge case.",
        body: "Check null.",
        prior_findings: [],
        new_findings: [{ summary: "Null deref", repro: "test --seed 7" }],
      }),
    });
    const roomMsgs = (await api.read(workspace.owner, task.ref)).body.messages;
    const cardMsg = roomMsgs.find((m) => m.panel?.panel_id === started.body.panel.id)!;
    expect(await actuallyWokenAgents(cardMsg.id)).toEqual([newAgent.id]);

    // Start another review, then close (cancel) the Task mid-flight -> cancels panel and sends panel:stop!
    startedFrames = [];
    stoppedFrames = [];
    const second = await api.reviewTask(workspace.owner, task.ref);
    expect(second.status).toBe(202);
    expect((await api.updateTask(workspace.owner, task.ref, { status: "canceled", result: "Dropped" })).status).toBe(200);
    expect(stoppedFrames).toContainEqual({
      runnerId: workspace.runnerId,
      frame: { type: "panel:stop", panel_run_id: startedFrames[0]!.frame.panel_run_id, reason: "ended" },
    });
    expect((await api.panel(workspace.owner, second.body.panel.id)).body.panel.status).toBe("canceled");
  });
});

describe("carry-forward (T-881:20 seed 13326), plan vs code resolution, deadline sweep, and late usage accounting", () => {
  it("resolves plan findings against complete pinned Doc versions without git diffs, while protecting code F1 seed 13326 against truncation/omission/failure and backfilling late usage once", async () => {
    const task = (
      await api.createTask(workspace.owner, {
        title: "Fix property-test failure",
        assignee: workspace.agent.handle,
      })
    ).body.task;
    await addTaskWorkspace(task.id);

    // --- Part A: Plan review carry-forward & resolution (pinned Doc version, zero git diff required) ---
    const planDoc = (
      await api.createDoc(workspace.owner, {
        title: "Migration plan",
        home: `#${workspace.channelName}`,
        content: "Step 1: add column without lock order.",
      })
    ).body.doc;

    const planR1 = (await api.reviewTask(workspace.owner, task.ref, { plan: planDoc.ref })).body.panel;
    await panelsSvc.answered(workspace.runnerId, {
      type: "panel:answer",
      panel_run_id: startedFrames[0]!.frame.panel_run_id,
      outcome: "completed",
      model: "gpt-6.2-astra",
      output: JSON.stringify({
        verdict: "findings",
        summary: "Lock order missing.",
        body: "Specify lock order.",
        prior_findings: [],
        new_findings: [{ summary: "Document tasks -> panels -> conversations lock order", repro: null }],
      }),
    });
    expect((await api.panel(workspace.owner, planR1.id)).body.panel.open_findings).toEqual([
      expect.objectContaining({ id: "F1", status: "open" }),
    ]);

    await api.submitDoc(workspace.owner, planDoc.ref, {
      base_version: 1,
      content: "Step 1: enforce tasks -> panels -> conversations lock order.",
    });
    startedFrames = [];
    const planR2 = (await api.reviewTask(workspace.owner, task.ref, { plan: planDoc.ref })).body.panel;
    expect(planR2.subject).toMatchObject({ kind: "plan_doc", doc_ref: planDoc.ref, doc_version: 2 });
    expect(startedFrames[0]!.frame.prompt).toContain("F1");
    await panelsSvc.answered(workspace.runnerId, {
      type: "panel:answer",
      panel_run_id: startedFrames[0]!.frame.panel_run_id,
      outcome: "completed",
      model: "gpt-6.2-astra",
      output: JSON.stringify({
        verdict: "pass",
        summary: "Lock order documented in v2.",
        body: "Verified in v2.",
        prior_findings: [{ id: "F1", status: "resolved", evidence: "v2 Step 1 specifies tasks -> panels -> conversations." }],
        new_findings: [],
      }),
    });
    const settledPlanR2 = (await api.panel(workspace.owner, planR2.id)).body.panel;
    expect(settledPlanR2.verdict).toBe("pass");
    expect(settledPlanR2.open_findings).toEqual([]);
    expect(settledPlanR2.resolved_findings).toEqual([expect.objectContaining({ id: "F1", status: "resolved" })]);

    // --- Part B: Code review T-881:20 seed 13326 carry-forward, truncation guard, deadline sweep, and late old-head answer ---
    startedFrames = [];
    const codeR1 = (await api.reviewTask(workspace.owner, task.ref)).body.panel;
    expect(codeR1.subject).toMatchObject({ kind: "code", tests_executed: false, head_commit: HEAD_SHA_1 });
    await panelsSvc.answered(workspace.runnerId, {
      type: "panel:answer",
      panel_run_id: startedFrames[0]!.frame.panel_run_id,
      outcome: "completed",
      model: "gpt-6.2-astra",
      output: JSON.stringify({
        verdict: "findings",
        summary: "Counterexample seed 13326 still reachable.",
        body: "Boundary off by one.",
        prior_findings: [],
        new_findings: [
          {
            summary: "Off-by-one under seed 13326",
            repro: "pnpm --filter @pier/server test -- --seed 13326",
          },
        ],
      }),
      usage: SAMPLE_USAGE,
    });
    const settledCodeR1 = (await api.panel(workspace.owner, codeR1.id)).body.panel;
    expect(settledCodeR1.open_findings).toEqual([
      expect.objectContaining({
        id: "F1",
        repro: "pnpm --filter @pier/server test -- --seed 13326",
        status: "open",
      }),
    ]);
    const r1Card = (await api.read(workspace.owner, task.ref)).body.messages.find((m) => m.panel?.panel_id === codeR1.id)!;
    expect(r1Card.content).toContain("Tests not executed");
    expect(r1Card.panel?.advisory_only).toBe(true);

    // Round 2 on truncated diff: even if the model claims F1 is resolved, server keeps F1 OPEN and verdict 'findings'!
    startedFrames = [];
    materialHandler = () => ({
      outcome: "ok",
      repo_key: REPO,
      base_ref: "main",
      base_commit: BASE_SHA,
      head_commit: HEAD_SHA_2,
      diff: "+partial\n",
      diff_truncated: true,
    });
    const codeR2Trunc = (await api.reviewTask(workspace.owner, task.ref)).body.panel;
    expect(startedFrames[0]!.frame.prompt).toContain("seed 13326");
    await panelsSvc.answered(workspace.runnerId, {
      type: "panel:answer",
      panel_run_id: startedFrames[0]!.frame.panel_run_id,
      outcome: "completed",
      model: "gpt-6.2-astra",
      output: JSON.stringify({
        verdict: "pass",
        summary: "Looks fixed.",
        body: "Checked visible hunk.",
        prior_findings: [{ id: "F1", status: "resolved", evidence: "Fixed in visible hunk." }],
        new_findings: [],
      }),
    });
    const settledR2Trunc = (await api.panel(workspace.owner, codeR2Trunc.id)).body.panel;
    expect(settledR2Trunc.verdict).toBe("findings");
    expect(settledR2Trunc.open_findings).toEqual([expect.objectContaining({ id: "F1", status: "open" })]);

    // Round 3 times out via deadline_at sweep; then Round 4 completes cleanly on untruncated HEAD_SHA_2; THEN Round 3's late answer arrives!
    startedFrames = [];
    materialHandler = () => ({
      outcome: "ok",
      repo_key: REPO,
      base_ref: "main",
      base_commit: BASE_SHA,
      head_commit: HEAD_SHA_1,
      diff: "+old\n",
      diff_truncated: false,
    });
    const codeR3TimedOut = (await api.reviewTask(workspace.owner, task.ref, { commit: HEAD_SHA_1 })).body.panel;
    const r3RunId = startedFrames[0]!.frame.panel_run_id;

    // Advance clock past deadline_at and run sweep -> settles R3 once as failed, preserving F1.
    clock.now = new Date(Date.parse(codeR3TimedOut.deadline_at) + 1_000);
    await panelsSvc.sweep();
    expect((await api.panel(workspace.owner, codeR3TimedOut.id)).body.panel.status).toBe("failed");

    // Round 4 on untruncated HEAD_SHA_2 resolves F1 cleanly.
    startedFrames = [];
    materialHandler = () => ({
      outcome: "ok",
      repo_key: REPO,
      base_ref: "main",
      base_commit: BASE_SHA,
      head_commit: HEAD_SHA_2,
      diff: "+fixed boundary for seed 13326\n",
      diff_truncated: false,
    });
    const codeR4Clean = (await api.reviewTask(workspace.owner, task.ref, { commit: HEAD_SHA_2 })).body.panel;
    await panelsSvc.answered(workspace.runnerId, {
      type: "panel:answer",
      panel_run_id: startedFrames[0]!.frame.panel_run_id,
      outcome: "completed",
      model: "gpt-6.2-astra",
      output: JSON.stringify({
        verdict: "pass",
        summary: "Seed 13326 fixed.",
        body: "Verified full diff.",
        prior_findings: [{ id: "F1", status: "resolved", evidence: "Boundary condition fixed in full base..head diff." }],
        new_findings: [],
      }),
      usage: SAMPLE_USAGE,
    });
    expect((await api.panel(workspace.owner, codeR4Clean.id)).body.panel.open_findings).toEqual([]);

    const beforeLateMsgCount = (await api.read(workspace.owner, task.ref)).body.messages.length;

    // Late answer from old Round 3 (HEAD_SHA_1) arrives now with token usage -> backfills usage once, posts ZERO new cards, and does NOT reopen F1!
    await panelsSvc.answered(workspace.runnerId, {
      type: "panel:answer",
      panel_run_id: r3RunId,
      outcome: "completed",
      model: "gpt-6.2-astra",
      output: JSON.stringify({
        verdict: "findings",
        summary: "Stale finding.",
        body: "Old head.",
        prior_findings: [],
        new_findings: [{ summary: "Stale new finding", repro: null }],
      }),
      usage: SAMPLE_USAGE,
    });
    // Duplicate late answer is ignored so usage is never double-counted.
    await panelsSvc.answered(workspace.runnerId, {
      type: "panel:answer",
      panel_run_id: r3RunId,
      outcome: "completed",
      model: "gpt-6.2-astra",
      output: "{}",
      usage: { input: 99_999, input_new: 99_999, cache_read: 0, cache_write: 0, output: 99_999 },
    });

    expect((await api.read(workspace.owner, task.ref)).body.messages).toHaveLength(beforeLateMsgCount);
    const [r3RunRow] = await database.db.select().from(panelRuns).where(eq(panelRuns.id, r3RunId));
    expect(r3RunRow?.status).toBe("timed_out");
    expect(r3RunRow?.inputNewTokens).toBe(SAMPLE_USAGE.input_new);

    // Next Round 5 starts with 0 carried findings (Round 3's late answer did NOT overwrite Round 4!).
    startedFrames = [];
    await api.reviewTask(workspace.owner, task.ref, { commit: HEAD_SHA_2 });
    expect(startedFrames[0]!.frame.prompt).not.toContain("<carried-findings>");

    // Workspace and conversation usage include the 3 priced panel_runs (R1 + R4 + late R3 = 3 * 1750 tokens).
    const ownerActor = { id: workspace.ownerId, kind: "human" as const, handle: workspace.owner.handle, role: "owner" as const };
    const wsUsage = await getWorkspaceUsage(database.db, ownerActor, { period: "7d" }, clock.now);
    expect(wsUsage.total.runs).toBe(3);
    expect(wsUsage.total.tokens.input.value).toBe(3 * SAMPLE_USAGE.input);
    expect(wsUsage.total.tokens.output.value).toBe(3 * SAMPLE_USAGE.output);
    expect(wsUsage.by_agent.find((s) => s.key === HEADLESS_PANELS_SERIES_KEY)?.summary.runs).toBe(3);

    const convSummary = await getConversationUsageSummary(database.db, ownerActor, task.ref);
    expect(convSummary.total.runs).toBe(3);
    const convUsage = await getConversationUsage(database.db, ownerActor, task.ref);
    expect(convUsage.total.runs).toBe(3);
  });

  it("applies credential-limit side effects only once per live slot and processes reconnected panel:answer before runner:ready", async () => {
    const credKey = credentialKeyOf(workspace.runnerId, "claude");
    const policy = { limitBackoffBaseMs: 60_000, limitBackoffMaxMs: 3_600_000 };

    // Two plan reviews in flight at once: a Codex assignee's runs on Claude, a Claude assignee's on Codex.
    const codexAgent = await database.db.transaction((tx) =>
      createActor(tx, "agent", { defaultRunnerId: workspace.runnerId, runtime: "codex" }),
    );
    const reviewFor = async (assignee: string, title: string) => {
      const task = (await api.createTask(workspace.owner, { title, assignee })).body.task;
      const plan = (await api.send(workspace.owner, task.ref, "Plan v1")).body.message;
      return (await api.reviewTask(workspace.owner, task.ref, { plan: `${task.ref}:${plan.conv_seq}` })).body.panel;
    };
    const startReviews = async (topic: string) => ({
      claudePanel: await reviewFor(codexAgent.handle, `${topic}, reviewed by Claude`),
      codexPanel: await reviewFor(workspace.agent.handle, `${topic}, reviewed by Codex`),
    });
    const reviewOutput = JSON.stringify({ verdict: "pass", summary: "Looks good.", body: "No issues.", prior_findings: [], new_findings: [] });

    const { claudePanel, codexPanel } = await startReviews("Check reconnect replay");
    const claudeFrame = startedFrames.find((f) => f.frame.panel_id === claudePanel.id)!;
    const codexFrame = startedFrames.find((f) => f.frame.panel_id === codexPanel.id)!;
    expect([claudeFrame.frame.runtime, codexFrame.frame.runtime]).toEqual(["claude", "codex"]);

    // Claude had reached a limit, and that wait ran out before this review was let through: its first completion clears it.
    await database.db.transaction((tx) =>
      recordLimit(
        tx,
        { key: credKey, runnerId: workspace.runnerId, runtime: "claude" },
        { failure: "quota", reason: "Earlier quota hit" },
        policy,
        new Date(clock.now.getTime() - 10 * 60_000),
      ),
    );
    expect(await database.db.select().from(credentialLimits).where(eq(credentialLimits.credentialKey, credKey))).toHaveLength(1);

    const claudeCompleted = {
      type: "panel:answer" as const,
      panel_run_id: claudeFrame.frame.panel_run_id,
      outcome: "completed" as const,
      model: "claude-opus-5-5",
      output: reviewOutput,
    };
    const codexQuotaFailed = {
      type: "panel:answer" as const,
      panel_run_id: codexFrame.frame.panel_run_id,
      outcome: "failed" as const,
      error_class: "quota",
      reason: "Codex usage limit reached",
    };

    // Simulate reconnect burst: buffered answers arrive on the socket immediately before runner:ready([], active=[]).
    await Promise.all([
      panelsSvc.answered(workspace.runnerId, claudeCompleted),
      panelsSvc.answered(workspace.runnerId, codexQuotaFailed),
      panelsSvc.ready(workspace.runnerId, [PANEL_RUN_FEATURE], []),
    ]);

    const claudeSettled = (await api.panel(workspace.owner, claudePanel.id)).body.panel;
    expect([claudeSettled.status, claudeSettled.models[0]?.status]).toEqual(["completed", "completed"]);
    const codexSettled = (await api.panel(workspace.owner, codexPanel.id)).body.panel;
    expect([codexSettled.status, codexSettled.models[0]?.reason]).toEqual(["failed", "Codex usage limit reached"]);

    // Claude's initial completion cleared its old quota wait; Codex's initial quota failure recorded one.
    expect(await database.db.select().from(credentialLimits).where(eq(credentialLimits.credentialKey, credKey))).toHaveLength(0);
    const codexCredKey = credentialKeyOf(workspace.runnerId, "codex");
    expect(await database.db.select().from(credentialLimits).where(eq(credentialLimits.credentialKey, codexCredKey))).toHaveLength(1);

    // Now another Run hits a fresh quota wait on Claude, while Codex's wait expires / clears.
    const newerTime = new Date(clock.now.getTime() + 5_000);
    await database.db.transaction(async (tx) => {
      await recordLimit(
        tx,
        { key: credKey, runnerId: workspace.runnerId, runtime: "claude" },
        { failure: "quota", reason: "Newer quota hit from another Run" },
        policy,
        newerTime,
      );
      await clearLimit(tx, codexCredKey);
    });

    // Replaying both terminal panel answers across a reconnect MUST NOT delete Claude's newer wait or re-add Codex's old wait!
    await panelsSvc.answered(workspace.runnerId, { ...claudeCompleted, usage: SAMPLE_USAGE });
    await panelsSvc.answered(workspace.runnerId, codexQuotaFailed);

    const claudeLimitsAfterReplay = await database.db
      .select()
      .from(credentialLimits)
      .where(eq(credentialLimits.credentialKey, credKey));
    expect(claudeLimitsAfterReplay).toHaveLength(1);
    expect(claudeLimitsAfterReplay[0]?.reason).toBe("Newer quota hit from another Run");
    expect(await database.db.select().from(credentialLimits).where(eq(credentialLimits.credentialKey, codexCredKey))).toHaveLength(0);

    // Late token usage on the replayed frame WAS still backfilled onto the terminal row!
    const [claudeRow] = await database.db.select().from(panelRuns).where(eq(panelRuns.id, claudeFrame.frame.panel_run_id));
    expect(claudeRow?.inputNewTokens).toBe(SAMPLE_USAGE.input_new);

    // A rejected DB operation inside the per-runner queue must reject to the caller without leaving any dangling
    // unhandled rejection, and must keep the runner's queue usable for subsequent frames.
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown): void => {
      unhandled.push(reason);
    };
    process.on("unhandledRejection", onUnhandled);
    try {
      await expect(
        panelsSvc.eventReported(workspace.runnerId, {
          type: "panel:event",
          panel_run_id: "not-a-uuid",
          summary: "bad uuid",
        }),
      ).rejects.toThrow();
      await new Promise<void>((resolve) => setTimeout(resolve, 25));
      expect(unhandled).toEqual([]);
      await expect(
        panelsSvc.eventReported(workspace.runnerId, {
          type: "panel:event",
          panel_run_id: claudeFrame.frame.panel_run_id,
          summary: "recovered",
        }),
      ).resolves.toBeUndefined();
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }

    // Account-switch fencing: answers marked `account_switched: true` neither clear the new account's quota wait nor
    // record an old-account quota failure onto the new account!
    await database.db.transaction((tx) => clearLimit(tx, credKey));
    startedFrames = [];
    const switched = await startReviews("Check account switch");
    const claudeSwitchedFrame = startedFrames.find((f) => f.frame.panel_id === switched.claudePanel.id)!;
    const codexSwitchedFrame = startedFrames.find((f) => f.frame.panel_id === switched.codexPanel.id)!;

    // What a live one is doing is told by itself, as stored and with where its panel is: no one reads every Run again (T-1742).
    runAnnouncements = [];
    const doing = { type: "panel:event", panel_run_id: claudeSwitchedFrame.frame.panel_run_id, summary: "Reading a.ts", last_activity_at: clock.now.toISOString() } as const;
    await panelsSvc.eventReported(workspace.runnerId, doing);
    // Not one that has ended, nor one another machine runs.
    await panelsSvc.eventReported(workspace.runnerId, { ...doing, panel_run_id: claudeFrame.frame.panel_run_id });
    await panelsSvc.eventReported("00000000-0000-4000-8000-000000000999", doing);
    expect(runAnnouncements).toEqual([
      {
        id: claudeSwitchedFrame.frame.panel_run_id,
        conversationId: switched.claudePanel.conversation.id,
        activity: { summary: "Reading a.ts", lastActivityAt: clock.now.toISOString() },
      },
    ]);

    await database.db.transaction((tx) =>
      recordLimit(
        tx,
        { key: credKey, runnerId: workspace.runnerId, runtime: "claude" },
        { failure: "quota", reason: "New account quota wait" },
        policy,
        new Date(clock.now.getTime() + 10_000),
      ),
    );
    await panelsSvc.answered(workspace.runnerId, {
      type: "panel:answer",
      panel_run_id: claudeSwitchedFrame.frame.panel_run_id,
      outcome: "completed",
      account_switched: true,
      model: "claude-opus-5-5",
      output: reviewOutput,
    });
    await panelsSvc.answered(workspace.runnerId, {
      type: "panel:answer",
      panel_run_id: codexSwitchedFrame.frame.panel_run_id,
      outcome: "failed",
      account_switched: true,
      error_class: "quota",
      reason: "Old codex account hit quota",
    });

    expect((await api.panel(workspace.owner, switched.claudePanel.id)).body.panel.status).toBe("completed");
    expect(
      (await database.db.select().from(credentialLimits).where(eq(credentialLimits.credentialKey, credKey)))[0]?.reason,
    ).toBe("New account quota wait");
    expect(await database.db.select().from(credentialLimits).where(eq(credentialLimits.credentialKey, codexCredKey))).toHaveLength(0);

    // Concurrent manual `reviewTask` requests serialize cleanly without HTTP 500: identical idempotency keys replay
    // (`202` + `200`), and distinct requests return `202` + `409 TASK_CONFLICT`.
    const raceTask = (
      await api.createTask(workspace.owner, {
        title: "Concurrent manual review serialization",
        assignee: workspace.agent.handle,
      })
    ).body.task;
    const planMsg = (await api.send(workspace.owner, raceTask.ref, "Plan v1")).body.message;
    const [sameA, sameB] = await Promise.all([
      api.reviewTask(workspace.owner, raceTask.ref, { plan: `${raceTask.ref}:${planMsg.conv_seq}`, idempotency_key: "same-key" }),
      api.reviewTask(workspace.owner, raceTask.ref, { plan: `${raceTask.ref}:${planMsg.conv_seq}`, idempotency_key: "same-key" }),
    ]);
    expect([sameA.status, sameB.status].toSorted()).toEqual([200, 202]);
    expect(sameA.body.panel.id).toBe(sameB.body.panel.id);

    const raceTask2 = (
      await api.createTask(workspace.owner, {
        title: "Concurrent distinct manual review conflict",
        assignee: workspace.agent.handle,
      })
    ).body.task;
    const planMsg2 = (await api.send(workspace.owner, raceTask2.ref, "Plan v1")).body.message;
    const [diffA, diffB] = await Promise.all([
      api.reviewTask(workspace.owner, raceTask2.ref, { plan: `${raceTask2.ref}:${planMsg2.conv_seq}`, idempotency_key: "k-1" }),
      api.reviewTask(workspace.owner, raceTask2.ref, { plan: `${raceTask2.ref}:${planMsg2.conv_seq}`, idempotency_key: "k-2" }),
    ]);
    expect([diffA.status, diffB.status].toSorted()).toEqual([202, 409]);
  });

  it("keeps truncated prompts and surrogate-boundary slices strictly within PANEL_LIMITS.promptLength for panelStartFrameSchema", () => {
    // Boundary across 2-digit -> 3-digit kept length and trailing UTF-16 surrogate pair (`😀` = \uD83D\uDE00).
    for (const bound of [10, 60, 147, 148, 149, 1_048, PANEL_LIMITS.promptLength]) {
      const emojiPadded = `${"a".repeat(Math.max(0, bound - 49))}😀${"b".repeat(200)}`;
      const clipped = clipMaterial(emojiPadded, bound);
      expect(clipped.truncated).toBe(true);
      expect(clipped.text.length).toBeLessThanOrEqual(bound);
      // Ensure no lone UTF-16 surrogate was produced.
      expect(clipped.text.isWellFormed()).toBe(true);
    }

    // Untruncated 120k diff + 40 carried findings + 24k guide + 24k brief with a 20k URL + 40k incremental diff + 36k refs:
    // optional surrounding context is trimmed to fit 240k so the primary diff tail stays 100% intact and `diff_truncated` stays false!
    const diffWithSentinel = `${"d".repeat(PANEL_LIMITS.diffLength - 24)}__DIFF_TAIL_SENTINEL__`;
    const preserved = composeReviewPrompt({
      taskRef: "T-42",
      taskTitle: "Large untruncated review",
      briefText: `https://example.com/${"u".repeat(20_000)} ${"x".repeat(10_000)}`,
      subject: {
        kind: "code",
        repo: "rubycatco/pier",
        base_ref: "main",
        base_commit: BASE_SHA,
        head_commit: HEAD_SHA_1,
        prior_commit: BASE_SHA,
        diff_truncated: false,
        tests_executed: false,
        unfetched_urls: [`https://example.com/${"u".repeat(477)}...`],
      },
      guide: {
        ref: { doc: "D-2", version: 63 },
        title: "Guide",
        content: "g".repeat(PANEL_LIMITS.guideLength),
      },
      carriedFindings: Array.from({ length: 40 }, (_, idx) => ({
        id: `F${idx + 1}`,
        summary: "s".repeat(500),
        repro: "r".repeat(1_000),
        status: "open" as const,
      })),
      recordedFindings: Array.from({ length: 60 }, (_, idx) => ({ id: `F${idx + 41}`, summary: "n".repeat(500), status: "recorded" as const })),
      materialBody: diffWithSentinel,
      incrementalBody: "i".repeat(PANEL_LIMITS.incrementalDiffLength),
      expandedRefs: Array.from({ length: 6 }, (_, idx) => `Ref ${idx}: ${"e".repeat(6_000)}`),
    });

    expect(preserved.prompt.length).toBeLessThanOrEqual(PANEL_LIMITS.promptLength);
    expect(preserved.prompt).toContain("__DIFF_TAIL_SENTINEL__");
    expect(preserved.subject).toMatchObject({ kind: "code", diff_truncated: false });
    const parsedFrame = panelStartFrameSchema.safeParse({
      type: "panel:start",
      panel_run_id: "00000000-0000-4000-8000-000000000001",
      panel_id: "00000000-0000-4000-8000-000000000002",
      kind: "review",
      runtime: "codex",
      model: "gpt-6.2-astra",
      system_prompt: REVIEW_SYSTEM_PROMPT,
      prompt: preserved.prompt,
      output_schema: REVIEW_OUTPUT_JSON_SCHEMA,
      timeout_ms: PANEL_LIMITS.runtimeTimeoutMs,
    });
    expect(parsedFrame.success).toBe(true);

    // Fail closed: if mandatory core material itself ever exceeds `PANEL_LIMITS.promptLength`, `subject.diff_truncated` flips to true!
    const coreOverflow = composeReviewPrompt({
      taskRef: "T-42",
      taskTitle: "Core overflow",
      briefText: "brief",
      subject: {
        kind: "code",
        repo: "rubycatco/pier",
        base_ref: "main",
        base_commit: BASE_SHA,
        head_commit: HEAD_SHA_1,
        diff_truncated: false,
        tests_executed: false,
      },
      guide: null,
      carriedFindings: [],
      recordedFindings: [],
      materialBody: "d".repeat(PANEL_LIMITS.promptLength + 1_000),
      expandedRefs: [],
    });
    expect(coreOverflow.prompt.length).toBeLessThanOrEqual(PANEL_LIMITS.promptLength);
    expect(coreOverflow.subject).toMatchObject({ kind: "code", diff_truncated: true });
  });
});

/** Runs one review of the Task's code to its card. `resolve` closes these findings; `fail` has the runtime fail. */
async function review(ref: string, answer: { readonly found?: readonly unknown[]; readonly resolve?: readonly string[]; readonly fail?: true }, options: Record<string, unknown> = {}) {
  startedFrames = [];
  const asked = await api.reviewTask(workspace.owner, ref, options);
  expect(asked.error).toBeUndefined();
  const { frame } = startedFrames[0]!;
  clock.now = new Date(clock.now.getTime() + 60_000);
  const found = answer.found ?? [];
  await panelsSvc.answered(workspace.runnerId, {
    type: "panel:answer",
    panel_run_id: frame.panel_run_id,
    ...(answer.fail
      ? { outcome: "failed", reason: "The runtime stopped." }
      : {
          outcome: "completed",
          output: JSON.stringify({
            verdict: found.length === 0 ? "pass" : "findings",
            summary: "Read it all.",
            body: "Analysis.",
            prior_findings: (answer.resolve ?? []).map((id) => ({ id, status: "resolved", evidence: "Line 4 checks it." })),
            new_findings: found,
          }),
        }),
  });
  const { panel } = (await api.panel(workspace.owner, asked.body.panel.id)).body;
  const card = (await api.read(workspace.owner, ref, "?limit=100")).body.messages.find((m) => m.panel?.panel_id === panel.id)!;
  return { frame, panel, card };
}

async function newTask(creator: { readonly token: string } = workspace.owner): Promise<string> {
  const { ref, id } = (await api.createTask(creator as never, { title: "Exports", brief: "Exports open in a spreadsheet.", assignee: workspace.agent.handle, home: null })).body.task;
  await addTaskWorkspace(id);
  return ref;
}

describe("what blocks and what is only recorded, round after round (T-1595)", () => {
  const promised = { basis: "task", citation: "The brief: “exports open in a spreadsheet”.", summary: "Commas split a cell.", repro: null };
  const oddInput = { basis: "none", citation: "parse()", summary: "An odd input is read wrongly.", repro: "parse('<a b=/>')" };

  it("passes with something recorded, keeps it out of the open column, and shows it to the next round instead of asking again", async () => {
    const ref = await newTask();
    const first = await review(ref, { found: [oddInput] });
    expect(first.frame.prompt).not.toContain("<recorded-findings>");
    expect(first.panel).toMatchObject({ verdict: "pass", open_findings: [], recorded_findings: [{ id: "F1", summary: oddInput.summary, status: "recorded" }] });
    expect(first.card.panel).toMatchObject({ verdict: "pass", recorded_findings: [{ id: "F1", repro: oddInput.repro }] });
    expect(first.card.content).toContain("TL;DR: Pass, 1 recorded, not blocking");
    expect(first.card.content).toContain("### Recorded, not blocking (1)");
    const [row] = await database.db.select({ open: panels.openFindings }).from(panels).where(eq(panels.id, first.panel.id));
    expect(row!.open).toEqual([]);

    // Its number is not given again, and it stays on the later cards, where whoever merges looks.
    const second = await review(ref, { found: [promised] });
    expect(second.frame.prompt).toContain(`<recorded-findings>\n- F1: ${oddInput.summary}`);
    expect(second.frame.prompt).toContain("<prior-open-findings>\n(none)");
    expect(second.panel.open_findings).toEqual([{ id: "F2", summary: promised.summary, basis: "task", citation: promised.citation, status: "open" }]);
    expect(second.panel.recorded_findings).toEqual([{ id: "F1", summary: oddInput.summary, citation: "parse()", status: "recorded" }]);

    const third = await review(ref, { resolve: ["F2"] });
    expect(third.frame.prompt).toContain(`- F2 (task: ${promised.citation}): ${promised.summary}`);
    expect(third.panel).toMatchObject({ verdict: "pass", resolved_findings: [{ id: "F2" }], recorded_findings: [{ id: "F1" }] });
  });

  it("asks whoever made the Task about its scope at the third completed round, a failed one not counted", async () => {
    const maker = await database.db.transaction((tx) => createActor(tx, "agent", { handle: "keel", runtime: "claude", defaultRunnerId: workspace.runnerId }));
    const ref = await newTask(maker);
    expect((await review(ref, { found: [promised] })).panel.scope_question).toBeUndefined();
    expect((await review(ref, { fail: true })).panel).toMatchObject({ status: "failed", verdict: "error", open_findings: [{ id: "F1", basis: "task" }] });
    expect((await review(ref, { found: [promised], resolve: ["F1"] })).panel.scope_question).toBeUndefined();

    const third = await review(ref, { found: [promised], resolve: ["F2"] });
    expect(third.panel.scope_question).toEqual({ round: 3, ask: "keel" });
    expect(third.card.panel?.scope_question).toEqual({ round: 3, ask: "keel" });
    expect(third.card.content).toContain(`pier task block ${ref} --on answer --for @keel`);
    // The handle on the card is part of a command: it calls no one.
    const [event] = await database.db.select({ mentions: messages.mentions }).from(messages).where(eq(messages.id, third.card.id));
    expect(event!.mentions).toEqual([]);
  });

  it("counts rounds again after a pass, and numbers on", async () => {
    const ref = await newTask();
    expect((await review(ref, {})).panel.verdict).toBe("pass");
    expect((await review(ref, { found: [promised] })).panel).toMatchObject({ verdict: "findings", open_findings: [{ id: "F1" }] });
    const third = await review(ref, { found: [promised], resolve: ["F1"] });
    expect(third.panel).toMatchObject({ verdict: "findings", open_findings: [{ id: "F2" }] });
    expect(third.panel.scope_question).toBeUndefined();
  });

  it("asks the owner when an agent made the Task for itself, and counts a plan's rounds apart from the code's", async () => {
    const ref = await newTask(workspace.agent);
    const plan = (await api.createDoc(workspace.owner, { title: "Plan", home: `#${workspace.channelName}`, content: "Write commas." })).body.doc;
    await review(ref, { found: [promised] }, { plan: plan.ref });
    await review(ref, { found: [promised] }, { plan: plan.ref });
    expect((await review(ref, { found: [promised] })).panel.scope_question).toBeUndefined();
    expect((await review(ref, { found: [promised] }, { plan: plan.ref })).panel.scope_question).toEqual({ round: 3, ask: workspace.owner.handle });
  });
});

const teamKey = () => credentialKeyOf(workspace.runnerId, "claude", "team");
const answer = (frame: PanelStartFrame, said: Record<string, unknown>) =>
  panelsSvc.answered(workspace.runnerId, panelAnswerFrameSchema.parse({ type: "panel:answer", panel_run_id: frame.panel_run_id, ...said }));
const waitsForLimit = () => database.db.select().from(credentialLimits).where(eq(credentialLimits.credentialKey, teamKey()));

describe("the Claude account a review runs on (T-2321)", () => {
  const DIRECTORY = "/Users/ada/.pier/runtimes/claude";
  const OFFERS: RuntimeCatalogDto = { status: "ok", models: [{ id: "claude-sonnet-5-6", default: true }], isolated_panel: true };
  const signedIn = (name: string, who: string): ClaudeAccountReport => ({ name, who, email: `${who}@example.com`, ...(name === OWN_CLAUDE_ACCOUNT ? {} : { catalog: OFFERS }) });
  const [OWN, TEAM] = [signedIn(OWN_CLAUDE_ACCOUNT, "ada"), signedIn("team", "keel")];
  const report = (runnerId: string, ...accounts: ClaudeAccountReport[]) => createClaudeAccounts(database.db).reported(runnerId, { directory: DIRECTORY, accounts }, clock.now);
  const PASSED = { outcome: "completed" as const, output: JSON.stringify({ verdict: "pass", summary: "Looks good.", body: "No issues.", prior_findings: [], new_findings: [] }) };

  /** A Codex agent on a computer whose own sign-in is out and whose default is `team`, with a Task of its own there. */
  async function taskOnTeam() {
    await report(workspace.runnerId, OWN, TEAM);
    await database.db
      .update(runners)
      .set({ runtimeModels: { ...BOTH_ISOLATED, claude: { status: "unavailable", reason: "Signed out.", signed_out: true } } })
      .where(eq(runners.id, workspace.runnerId));
    expect((await api.call(workspace.owner.token, "PATCH", `/api/runners/${workspace.runnerId}`, { body: { claude_default_account: { name: "team", who: "keel" } } })).status).toBe(200);
    const agent = await database.db.transaction((tx) => createActor(tx, "agent", { defaultRunnerId: workspace.runnerId, runtime: "codex" }));
    const task = (await api.createTask(workspace.owner, { title: "Review me", assignee: agent.handle, labels: { review: "pr" } })).body.task;
    await addTaskWorkspace(task.id);
    const plan = (await api.send(workspace.owner, task.ref, "Plan v1")).body.message;
    const byHand = () => api.reviewTask(workspace.owner, task.ref, { plan: `${task.ref}:${plan.conv_seq}` });
    const byPr = () =>
      panelsSvc.reviewOpenPrs(task.id, [
        { repo: REPO, number: 99, url: `https://github.com/${REPO}/pull/99`, state: "open", head: HEAD_SHA_1, base_ref: "main", checks: { signature: "pass", total: 4, failed: [] } },
      ]);
    return { agent, byHand, byPr };
  }

  it("is the assignee's own, or its computer's default, with what that account offers; a computer without it gets none", async () => {
    const { agent, byHand, byPr } = await taskOnTeam();
    // Another computer with nothing to do, whose own sign-in is fine: it is not the account that is to pay.
    const [idle] = await database.db
      .insert(runners)
      .values({ name: "idle", kind: "local_daemon", tokenHash: hashToken(generateToken("pier_rnr")), ownerActorId: workspace.ownerId, runtimeModels: { claude: BOTH_ISOLATED.claude! } })
      .returning({ id: runners.id });
    onlineRunners.add(idle!.id);
    await panelsSvc.ready(idle!.id, [PANEL_RUN_FEATURE], []);

    const expected = { runnerId: workspace.runnerId, frame: { runtime: "claude", model: "claude-sonnet-5-6", claude_account: { name: "team", who: "keel" } } };
    expect((await byHand()).status).toBe(202);
    expect(startedFrames).toMatchObject([expected]);
    await answer(startedFrames[0]!.frame, PASSED);
    await byPr();
    expect(startedFrames).toMatchObject([expected, expected]);
    expect((await database.db.select({ key: panelRuns.credentialKey }).from(panelRuns)).map((run) => run.key)).toEqual([teamKey(), teamKey()]);
    await answer(startedFrames[1]!.frame, { outcome: "failed", error_class: "quota", reason: "keel@example.com reached its limit" });
    expect((await waitsForLimit()).map((limit) => limit.reason)).toEqual(["… reached its limit"]);
    await database.db.delete(credentialLimits);

    startedFrames = [];
    const refused = async (why: string) => {
      const answered = await byHand();
      expect([answered.status, answered.error?.message]).toEqual([503, expect.stringContaining(why)]);
      await database.db.delete(panels);
      await byPr();
      expect(startedFrames).toEqual([]);
    };
    olderDaemons.add(workspace.runnerId);
    await refused('The Claude account "team" needs a newer daemon');
    olderDaemons.clear();
    await report(workspace.runnerId, OWN, signedIn("team", "eve"));
    await refused('The Claude account "team" is signed in to another account now');
    await report(workspace.runnerId, OWN);
    await refused('The Claude account "team" is not on this computer');

    // Its own choice comes before the default: here the computer's own sign-in, which is out.
    await database.db.update(actors).set({ claudeAccounts: [{ name: OWN_CLAUDE_ACCOUNT, who: "ada" }] }).where(eq(actors.id, agent.id));
    await refused("Signed out.");
  });

  it("goes on waiting for a limit reached since a review was let through, and hears nothing of an earlier sign-in", async () => {
    const { byHand } = await taskOnTeam();
    const policy = { limitBackoffBaseMs: 60_000, limitBackoffMaxMs: 3_600_000 };
    const limited = () => database.db.transaction((tx) => recordLimit(tx, { key: teamKey(), runnerId: workspace.runnerId, runtime: "claude" }, { failure: "quota", reason: "Out" }, policy, clock.now));
    await byHand();
    // The account's agents reach the limit again and again while the review is at work, each wait twice as long.
    for (let times = 0; times < 6; times += 1) {
      await limited();
      clock.now = (await waitsForLimit())[0]!.limitedUntil;
    }
    await answer(startedFrames[0]!.frame, PASSED);
    expect(await waitsForLimit()).toMatchObject([{ strikes: 6 }]);

    // One let through now shows that it may be used again.
    await byHand();
    await answer(startedFrames[1]!.frame, PASSED);
    expect(await waitsForLimit()).toEqual([]);

    await byHand();
    clock.now = new Date(clock.now.getTime() + 1_000);
    await report(workspace.runnerId, OWN, signedIn("team", "eve"));
    await answer(startedFrames[2]!.frame, { outcome: "failed", error_class: "quota", reason: "Out" });
    expect(await waitsForLimit()).toEqual([]);
  });
});
