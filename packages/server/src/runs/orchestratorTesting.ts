// What the orchestrator's test files share: a workspace on PGlite, the orchestrator with the API in front of it, and a
// daemon's side of the conversation. Tests read the `let`s below as they are now, and change them by the functions here.

import { afterAll, afterEach, beforeAll, beforeEach, expect } from "vitest";

import { OWN_CLAUDE_ACCOUNT, type RunDeliverFrame, type RunStartFrame, type RunStopFrame, type RuntimeUsageWindowDto, type ServerFrame, type TaskDto, type TokenUsage } from "@pier/shared/protocol";

import type { Database } from "../db/client.ts";
import {
  createActor,
  createPgliteDatabase,
  emptyDatabase,
  joinConversation,
  readStatesOf,
  runsOf,
  seedWorkspace,
  type TestActor,
  type Workspace,
} from "../db/testing.ts";
import { createApp } from "../http/app.ts";
import { apiClient, type ApiClient } from "../http/testing.ts";
import type { AccountReading } from "./accountOrder.ts";
import { createAccountUsages } from "./accountUsage.ts";
import { createOrchestrator, type Orchestrator, type OrchestratorConfig } from "./orchestrator.ts";
import { createWaitingWakesRegistry } from "./waitingWakes.ts";

export const NO_USAGE: TokenUsage = { input_new: 0, cache_read: 0, cache_write: 0, output: 0 };
export const MINUTE = 60_000;

export let database: Database;
export let workspace: Workspace;
export let api: ApiClient;
export let orchestrator: Orchestrator;
export let sent: ServerFrame[];
/** Where each `run:start` went: with more than the workspace's own computer, which one a Run started on. */
export let startedOn: { readonly runnerId: string; readonly frame: RunStartFrame }[];
export let connected: boolean;
export let now: Date;
export let channel: string;
export let mention: string;
/** What the orchestrator announced for browsers, in order: `runs`, `tasks`, or the id of a conversation it posted into. */
export let announced: string[];
/** The workrooms the orchestrator named, each time it announced `tasks`. */
export let tasksAnnounced: (readonly string[])[];
/** Conversations whose receipts the orchestrator or the API said changed, in order. */
export let receiptsAnnounced: string[];
/** The Claude accounts whose usage was asked for, by name, in order. */
export let accountReads: string[];
let accountReadings: Map<string, AccountReading | undefined>;
let accountAnswers: Map<string, () => Promise<AccountReading | undefined>>;

/** What Claude Code says of an account whose five hours are used to `ratio`. */
export const used = (ratio: number, resetsAt?: Date, more: readonly RuntimeUsageWindowDto[] = []): AccountReading => ({
  readAt: now.getTime(),
  usage: {
    status: "available",
    rate_limited: false,
    windows: [{ id: "five_hour", label: "5 hours", used_ratio: ratio, ...(resetsAt === undefined ? {} : { resets_at: resetsAt.toISOString() }) }, ...more],
  },
});
/** What was last read of an account, or that nothing was. Of one a test says nothing of, a tenth is used, read just now. */
export const accountHas = (name: string, reading: AccountReading | undefined): void => void accountReadings.set(name, reading);
/** What the next reads of an account say; undefined: they fail. */
export const accountAnswersWith = (name: string, answer: () => Promise<AccountReading | undefined>): void => void accountAnswers.set(name, answer);

/** Builds the orchestrator and the API in front of it, as the server wires them. */
export function build(config: Partial<OrchestratorConfig> = {}): void {
  const waitingWakes = createWaitingWakesRegistry();
  const accountUsage = createAccountUsages({
    usage: {
      claudeReading: (_runnerId, account = OWN_CLAUDE_ACCOUNT) => (accountReadings.has(account) ? accountReadings.get(account) : used(0.1)),
      loadClaudeReading: async () => false,
      readClaude: async (_runnerId, { name }) => {
        accountReads.push(name);
        const answer = await accountAnswers.get(name)?.();
        if (answer !== undefined) accountReadings.set(name, answer);
        return answer?.usage;
      },
    },
    isRunnerOnline: () => connected,
    onRead: () => orchestrator.taskChanged(),
    now: () => now.getTime(),
    wait: () => Promise.resolve(),
  });
  orchestrator = createOrchestrator({
    db: database.db,
    accountUsage,
    send: (runnerId, frame) => {
      if (connected) sent.push(frame);
      if (connected && frame.type === "run:start") startedOn.push({ runnerId, frame });
      return connected;
    },
    onRunsChanged: () => announced.push("runs"),
    onConversationUpdated: (conversationId) => announced.push(conversationId),
    onTasksChanged: (workroomIds) => {
      announced.push("tasks");
      tasksAnnounced.push(workroomIds);
    },
    onReceiptsChanged: (conversationId) => receiptsAnnounced.push(conversationId),
    config: { now: () => now, backoffBaseMs: 15_000, backoffMaxMs: 10 * MINUTE, giveUpAfterFailures: 3, ...config },
    waitingWakes,
  });
  api = apiClient(
    createApp({
      db: database.db,
      isDraining: () => false,
      onMessageSent: (message) => orchestrator.messageSent(message),
      onTaskChanged: (change) => {
        if (change.endedRun !== undefined) orchestrator.runEnded(change.endedRun);
        orchestrator.taskChanged();
      },
      onRunEnded: (run) => orchestrator.runEnded(run),
      waitingWakes,
      onReceiptsChanged: (conversationId) => receiptsAnnounced.push(conversationId),
      isRunnerOnline: () => connected,
      runnerPauses: orchestrator,
      shownAccounts: () => orchestrator.claudeAccountsShown(),
      defaultTaskSlots: config.defaultTaskSlots,
      onRunnerChanged: () => orchestrator.taskChanged(),
    }),
  );
}

/** Starts over with what was sent, as a test does before the part it looks at. */
export const forgetSent = (): void => {
  sent = [];
  startedOn = [];
};
export const forgetAnnounced = (): void => {
  announced = [];
  tasksAnnounced = [];
};
export const forgetReceipts = (): void => {
  receiptsAnnounced = [];
};
/** Whether the runner takes what it is sent. */
export const setConnected = (value: boolean): void => {
  connected = value;
};
export const replaceOrchestrator = (other: Orchestrator): void => {
  orchestrator = other;
};

/** Opens the database for a file's tests, and gives each test a new workspace and orchestrator. Call it once, at the top of the file. */
export function useOrchestrator(): void {
  beforeAll(async () => {
    database = await createPgliteDatabase();
  });
  afterAll(async () => {
    await database.close();
  });
  beforeEach(async () => {
    // The orchestrator looks at every agent and every Run, so each test starts from nothing.
    await emptyDatabase(database.db);
    workspace = await database.db.transaction(seedWorkspace);
    channel = `#${workspace.channelName}`;
    mention = `@${workspace.agent.handle}`;
    sent = [];
    startedOn = [];
    announced = [];
    tasksAnnounced = [];
    receiptsAnnounced = [];
    accountReads = [];
    accountReadings = new Map();
    accountAnswers = new Map();
    connected = true;
    now = new Date("2026-12-05T12:00:00Z");
    build();
  });
  afterEach(async () => {
    await orchestrator.stop();
  });
}

/** `receivedThrough`: how far each Run's daemon got with what it was sent; left out, as a daemon that does not say. `features`: what else it says it can do. */
export const ready = (activeRunIds: string[] = [], receivedThrough?: Record<string, number>, features?: readonly string[]) =>
  orchestrator.handleFrame(workspace.runnerId, {
    type: "runner:ready",
    runner_version: "test",
    active_run_ids: activeRunIds,
    ...(receivedThrough === undefined ? {} : { received_through: receivedThrough }),
    ...(features === undefined ? {} : { features }),
  });
export const starts = () => sent.filter((frame): frame is RunStartFrame => frame.type === "run:start");
export const deliveries = () => sent.filter((frame): frame is RunDeliverFrame => frame.type === "run:deliver");
/** What a notice of a person's message that wakes the agent ends with. */
export const ANSWER_OR_LEAVE = " (answer it now, or leave it: Pier wakes you there for it after this turn)";
export const notices = () => deliveries().filter((frame) => frame.mode === "notice");
export const stops = () => sent.filter((frame): frame is RunStopFrame => frame.type === "run:stop");
export const allRuns = () => runsOf(database.db);
export const ago = (minutes: number): Date => new Date(now.getTime() - minutes * MINUTE);
export const advance = (ms: number): void => {
  now = new Date(now.getTime() + ms);
};

/** Sends as the owner and lets the pass that the message asked for finish. */
export async function say(target: string, text: string, as: { token: string; runId?: string } = workspace.owner): Promise<void> {
  const result = await api.send(as, target, { content: text, force: true });
  expect(result.status).toBe(201);
  await orchestrator.reconcile();
}

export const turnEnds = (
  runId: string,
  outcome: "ok" | "error" | "aborted" = "ok",
  extra: {
    usage?: TokenUsage;
    session?: string;
    errorClass?: string;
    reason?: string;
    deliveredThrough?: number;
    /** How large the session's context is, and when the turn ended, as a daemon that says so reports them. */
    context?: { tokens: number | null; endedAt: Date };
    model?: string;
  } = {},
) =>
  orchestrator.handleFrame(workspace.runnerId, {
    type: "run:turn_end",
    run_id: runId,
    outcome,
    usage: extra.usage ?? NO_USAGE,
    ...(extra.session === undefined ? {} : { runtime_session_id: extra.session }),
    ...(extra.errorClass === undefined ? {} : { error_class: extra.errorClass }),
    ...(extra.reason === undefined ? {} : { reason: extra.reason }),
    ...(extra.deliveredThrough === undefined ? {} : { delivered_through: extra.deliveredThrough }),
    ...(extra.context === undefined ? {} : { context_tokens: extra.context.tokens, ended_at: extra.context.endedAt.toISOString() }),
    ...(extra.model === undefined ? {} : { model: extra.model }),
  });

/** A second agent on the same machine, in the channel. */
export async function anotherAgent(runtime = "claude"): Promise<TestActor> {
  return database.db.transaction(async (tx) => {
    const agent = await createActor(tx, "agent", { defaultRunnerId: workspace.runnerId, runtime });
    await joinConversation(tx, workspace.channelId, agent.id);
    return agent;
  });
}

export const asRunOf = (runId: string) => ({ token: workspace.runnerToken, runId });

export const queued = async () => (await api.runs(workspace.owner)).body.queued ?? [];

export const HOUR = 60 * MINUTE;
export const limitReached = (
  runId: string,
  extra: { errorClass?: string; resetsAt?: Date | string; limitType?: string; reason?: string; runnerId?: string } = {},
) =>
  orchestrator.handleFrame(extra.runnerId ?? workspace.runnerId, {
    type: "run:turn_end",
    run_id: runId,
    outcome: "error",
    usage: NO_USAGE,
    error_class: extra.errorClass ?? "quota",
    reason: extra.reason ?? "You've hit your limit",
    ...(extra.resetsAt === undefined
      ? {}
      : { resets_at: typeof extra.resetsAt === "string" ? extra.resetsAt : extra.resetsAt.toISOString() }),
    ...(extra.limitType === undefined ? {} : { limit_type: extra.limitType }),
  });

export const delivered = async () => (await readStatesOf(database.db, workspace.agentId))[0]?.lastDeliveredSeq ?? 0;

export type Caller = Parameters<ApiClient["createTask"]>[0];
export const agentHandle = () => workspace.agent.handle;

/** Creates a Task as the owner, the agent's unless said otherwise, and lets the pass that asked for finish. */
export async function give(body: Record<string, unknown> = {}, as: Caller = workspace.owner): Promise<TaskDto> {
  const created = await api.createTask(as, { title: "Fix the flaky test", assignee: agentHandle(), ...body });
  expect(created.status, JSON.stringify(created.body)).toBe(201);
  await orchestrator.reconcile();
  return created.body.task;
}
export async function changeTask(as: Caller, task: TaskDto, body: Record<string, unknown>): Promise<TaskDto> {
  const updated = await api.updateTask(as, task.ref, body);
  expect(updated.status, JSON.stringify(updated.body)).toBe(200);
  await orchestrator.reconcile();
  return updated.body.task;
}
export const runsFor = async (task: TaskDto) => (await allRuns()).filter((run) => run.taskId === task.id);
export const runFor = async (task: TaskDto) => (await runsFor(task)).at(-1);

export const stop = (caller: { token: string }, runId: string) => api.call(caller.token, "POST", `/api/runs/${runId}/stop`, { body: {} });

/** `pier watch`: of the channel by default, by the agent itself unless another caller is named. */
export const watch = async (on: boolean, as: Caller = workspace.agent, target: string = channel, handle?: string) => api.watch(as, target, on, handle);

/** A thread under a new message of the owner's in the channel, which the agent takes part in: it was asked there and answered. */
export async function threadTheAgentTakesPartIn(): Promise<string> {
  const rootMessage = await api.send(workspace.owner, channel, { content: "a topic", force: true });
  const target = `${channel}:${rootMessage.body.message.conv_seq}`;
  await say(target, `${mention} what do you think?`);
  const run = (await allRuns()).find((each) => each.agentId === workspace.agentId && each.status !== "stopped");
  await say(target, "I think it is fine", asRunOf(run?.id ?? ""));
  await turnEnds(run?.id ?? "");
  sent = [];
  return target;
}
export const agentDeliveries = async () => {
  const mine = new Set((await allRuns()).filter((run) => run.agentId === workspace.agentId).map((run) => run.id));
  return deliveries().filter((frame) => frame.mode !== "notice" && mine.has(frame.run_id));
};

export const pause = (id = "upgrade-1") => orchestrator.pauseRunner(workspace.runnerId, { id, by: "upgrade", reason: "Changing to 0.2.0" });
