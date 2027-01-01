/** A small Pier for the tests of `pier exec`: a computer that can run three runtimes, and a daemon that answers as told. Not imported by production code. */

import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";

import { and, eq, isNull } from "drizzle-orm";

import { EXEC_FEATURE, PANEL_RUN_FEATURE, type ExecCodeFrame, type ExecCodeRequestFrame, type ExecRequestBody, type ExecStartFrame, type PanelAnswerFrame, type RuntimeCatalogDto, type ServerFrame } from "@pier/shared/protocol";

import type { FileStore } from "../attachments/store.ts";
import type { DbPool } from "../db/client.ts";
import { attachments, runners, runs, taskWorkspaces } from "../db/schema.ts";
import { createActor, createConversation, firstRow, insertTask, messagesOf, seedWorkspace, startRun, type Workspace } from "../db/testing.ts";
import { createApp } from "../http/app.ts";
import { apiClient } from "../http/testing.ts";
import { createPanels } from "../panels/service.ts";
import type { WantedAccount } from "../runs/claudeAccounts.ts";
import { findNeeds } from "../runs/wake.ts";
import { createExecs } from "./service.ts";

export const LIMIT = 4;
export const COMMIT = "789ec639aa11bb22cc33dd44ee55ff6677889900";
// gitleaks reads a `*key` field set to a long lowercase string literal as an API key.
export const REPO = "acme/webapp";
export const [CLAUDE, CODEX, GROK] = ["claude-opus-5.6-high", "codex-gpt-6.3-astra-xhigh", "grok-4.7"] as const;

/** What a computer offers: Grok may read what is in `channels`, and the code of `webapp`. */
export const offers = (channels: readonly string[]): Record<string, RuntimeCatalogDto> => ({
  claude: { status: "ok", models: [{ id: "opus", display_name: "Opus 5.6", default: true, effort_levels: ["high", "max"] }], isolated_panel: true, exec: {} },
  codex: { status: "ok", models: [{ id: "gpt-6.3-astra", display_name: "GPT-6.3 Astra", default: true, effort_levels: ["xhigh"] }], isolated_panel: true, exec: {} },
  grok: { status: "ok", models: [{ id: "grok-4.7", display_name: "Grok 4.7", default: true }], exec: { sources: [{ repo: "webapp", key: REPO, channels }] } },
});

export interface Caller {
  readonly token: string;
  readonly runId: string;
}

export async function execWorld(db: DbPool, { stopGraceMs = 60_000 }: { readonly stopGraceMs?: number } = {}) {
  const workspace: Workspace = await db.transaction(seedWorkspace);
  const channel = `#${workspace.channelName}`;
  const machine = { repositories: ["webapp"] };
  await db.update(runners).set({ runtimeModels: offers([channel]), machine }).where(eq(runners.id, workspace.runnerId));

  const sent: { readonly runnerId: string; readonly frame: ServerFrame }[] = [];
  /** The files kept, by the SHA-256 of what is in them. */
  const kept = new Map<string, Buffer>();
  /** What the daemons and the accounts are like; a test changes it as it goes. */
  const at = {
    now: new Date("2026-12-30T08:00:00.000Z"),
    online: new Set([workspace.runnerId]),
    paused: new Set<string>(),
    off: new Set<string>(),
    account: (runtime: string): Partial<WantedAccount> => ({ key: `${runtime}:of-the-test` }),
    /** The repository a Task's review reads. */
    reviewed: REPO,
    code: (_asked: ExecCodeRequestFrame): Partial<ExecCodeFrame> | undefined | Promise<Partial<ExecCodeFrame>> => ({}),
  };

  const send = (runnerId: string, frame: ServerFrame): boolean => {
    if (!at.online.has(runnerId)) return false;
    sent.push({ runnerId, frame });
    if (frame.type === "exec:code_request") {
      void Promise.resolve(at.code(frame)).then((answer) => {
        if (answer === undefined) return;
        const found = { outcome: "ok", repo_key: REPO, repo_path: "/work/webapp", commit: COMMIT, ...(frame.prior_commit === undefined ? {} : { prior_found: true }), ...answer } as const;
        execs.codeAnswered(runnerId, { type: "exec:code", request_id: frame.request_id, ...found });
      });
    }
    if (frame.type === "task:review_material_request") {
      const material = { outcome: "ok", repo_key: at.reviewed, base_ref: "main", base_commit: "1".repeat(40), head_commit: COMMIT, diff: "+a\n", diff_truncated: false } as const;
      queueMicrotask(() => panels.materialAnswered(runnerId, { type: "task:review_material", request_id: frame.request_id, ...material }));
    }
    return true;
  };
  const isRunnerOnline = (runnerId: string): boolean => at.online.has(runnerId);
  const acceptsWork = (runnerId: string): boolean => at.online.has(runnerId) && !at.paused.has(runnerId);
  const now = (): Date => at.now;
  const panels = createPanels({ db, send, isRunnerOnline, acceptsWork, wakeDepthLimit: LIMIT, now, sweepEveryMs: 0 });
  const execs = createExecs({
    db,
    send,
    isRunnerOnline,
    acceptsWork,
    accountOn: async (_runnerId, { runtime }) => ({ key: "", since: null, ...at.account(runtime ?? "") }),
    runtimeEnabled: (_runnerId, runtime) => !at.off.has(runtime),
    answered: panels.answered,
    wakeDepthLimit: LIMIT,
    now,
    stopGraceMs,
  });
  await panels.ready(workspace.runnerId, [PANEL_RUN_FEATURE], []);
  await execs.ready(workspace.runnerId, [EXEC_FEATURE]);
  /** What the daemon there says it offers now, and that alone: it is not stored. */
  const says = (runnerId: string, runtimes: Record<string, RuntimeCatalogDto> = offers([channel])): void => execs.offered(runnerId, { type: "runner:models", runtimes });
  says(workspace.runnerId);
  const attachmentStore: FileStore = {
    incoming: join(tmpdir(), "pier-exec-world-incoming"),
    has: async (key) => kept.has(key),
    put: async (key, path) => void kept.set(key, await readFile(path)),
    async get(key) {
      const bytes = kept.get(key);
      return bytes === undefined ? undefined : { body: Readable.from([bytes]), size: bytes.length };
    },
    remove: async (key) => void kept.delete(key),
  };
  const app = createApp({
    db,
    isDraining: () => false,
    now,
    isRunnerOnline,
    panels,
    execs,
    attachmentStore,
    onTaskChanged({ stoppedPanelRuns }) {
      if (stoppedPanelRuns !== undefined) panels.stopRuns(stoppedPanelRuns, "ended");
    },
  });
  const api = apiClient(app);

  /** The agent's session at work in a conversation, `depth` hops from a person's message. */
  const session = async (conversationId: string, depth = 2, taskId?: string): Promise<Caller> => {
    // One at a time outside its Tasks.
    if (taskId === undefined) await db.update(runs).set({ status: "stopped" }).where(and(eq(runs.agentId, workspace.agentId), isNull(runs.taskId)));
    return (await db.transaction((tx) => startRun(tx, workspace, { targetConversationId: conversationId, wakeDepth: depth, ...(taskId === undefined ? {} : { taskId }) }))).asRun;
  };

  return {
    db,
    workspace,
    channel,
    api,
    at,
    sent,
    kept,
    panels,
    execs,
    says,
    session,
    fetch: (path: string, init: RequestInit) => app.request(path, init),

    /** A Task of the agent's in progress in the channel, and its session at work on it. */
    async atWork({ repo = "webapp", depth = 2, homeId = workspace.channelId }: { readonly repo?: string | null; readonly depth?: number; readonly homeId?: string } = {}) {
      const made = { homeId, assigneeId: workspace.agentId, status: "in_progress" as const, startedAt: at.now, labels: repo === null ? {} : { repo } };
      const task = await db.transaction((tx) => insertTask(tx, workspace.ownerId, made));
      return { ref: `T-${task.number}`, id: task.id, room: task.workroomId, caller: await session(task.workroomId, depth, task.id) };
    },

    /** Its worktree of the repository, on the first computer. */
    async worktree(taskId: string, values: Partial<typeof taskWorkspaces.$inferInsert> = {}): Promise<void> {
      await db.insert(taskWorkspaces).values({ taskId, runnerId: workspace.runnerId, repoPath: "/work/webapp", path: "/trees/webapp", branch: "pier/T-1", madeBy: workspace.agentId, ...values });
    },

    /** A review of the Task by `pier task review`, of a plan or of the code in its worktree: where its card is. */
    async review(task: { readonly ref: string }, summary: string, plan?: string): Promise<string> {
      const { status } = await api.reviewTask(workspace.owner, task.ref, plan === undefined ? {} : { plan });
      if (status !== 202) throw new Error(`The review was refused: ${status}`);
      const start = sent.map(({ frame }) => frame).findLast((frame) => frame.type === "panel:start");
      const output = JSON.stringify({ verdict: "pass", summary, body: "Fine.", prior_findings: [], new_findings: [] });
      await panels.answered(workspace.runnerId, { type: "panel:answer", panel_run_id: start!.panel_run_id, outcome: "completed", output, model: "gpt-6.3-astra", ended_at: at.now.toISOString() });
      return `${task.ref}:${(await api.read(workspace.owner, task.ref)).body.messages.at(-1)!.conv_seq}`;
    },

    /** Another project: its channel, where the agent is too, and a Task there. */
    async otherProject(repo = "loans") {
      const conversation = await db.transaction((tx) => createConversation(tx, { kind: "channel" }, [workspace.ownerId, workspace.agentId]));
      const task = await db.transaction((tx) => insertTask(tx, workspace.ownerId, { homeId: conversation.id, title: "The loans page", labels: { repo } }));
      return { id: conversation.id, channel: `#${conversation.name}`, ref: `T-${task.number}`, room: task.workroomId };
    },

    /** Another computer of the owner's, connected and able to run the same. */
    async computer(name: string, values: Partial<typeof runners.$inferInsert> = {}): Promise<string> {
      const row = { name, kind: "local_daemon" as const, tokenHash: `hash-of-${name}`, ownerActorId: workspace.ownerId, runtimeModels: offers([channel]), machine, ...values };
      const { id } = firstRow(await db.insert(runners).values(row).returning({ id: runners.id }));
      at.online.add(id);
      await execs.ready(id, [EXEC_FEATURE]);
      says(id);
      return id;
    },

    anotherAgent: () => db.transaction((tx) => createActor(tx, "agent", { defaultRunnerId: workspace.runnerId, runtime: "claude" })),

    /** A picture attached in a conversation, and the link to it. */
    async picture(conversationId: string, name = "shot.png", values: Partial<typeof attachments.$inferInsert> = {}) {
      const key = createHash("sha256").update(name).digest("hex");
      kept.set(key, Buffer.from(`the bytes of ${name}`));
      const row = { conversationId, filename: name, mime: "image/png", sizeBytes: 100, storageKey: key, createdBy: workspace.ownerId, ...values };
      const { id } = firstRow(await db.insert(attachments).values(row).returning({ id: attachments.id }));
      return { id, link: `![${name}](/api/attachments/${id})` };
    },

    call: (caller: Caller, body: Partial<ExecRequestBody> = {}) => api.exec(caller, { names: [CLAUDE], ask: "Is the reconnect right?", ...body }),

    /** The models started so far, in the order they were named. */
    started: (): ExecStartFrame[] => sent.flatMap(({ frame }) => (frame.type === "exec:start" ? [frame] : [])),
    of(name: string): ExecStartFrame {
      const frame = sent.map((each) => each.frame).findLast((each): each is ExecStartFrame => each.type === "exec:start" && each.prompt.startsWith(`You are ${name},`));
      if (frame === undefined) throw new Error(`${name} was not started`);
      return frame;
    },
    stops: (): string[] => sent.flatMap(({ frame }) => (frame.type === "panel:stop" ? [frame.panel_run_id] : [])),

    answer: ({ panel_run_id }: Pick<ExecStartFrame, "panel_run_id">, values: Partial<PanelAnswerFrame> = {}) =>
      panels.answered(workspace.runnerId, { type: "panel:answer", panel_run_id, outcome: "completed", output: "Nothing has to change.", ended_at: at.now.toISOString(), ...values }),

    later(ms: number): void {
      at.now = new Date(at.now.getTime() + ms);
    },

    /** What is said there of calls: the lines that record them, and the cards they end in. */
    said: async (conversationId: string) => (await messagesOf(db, conversationId)).filter(({ kind }) => kind === "event"),
    /** The agents whom something there calls on. */
    woken: async (conversationId: string) => (await findNeeds(db, LIMIT)).filter((need) => need.conversationId === conversationId).map((need) => need.agentId),

    close(): void {
      execs.close();
      panels.close();
    },
  };
}

export type ExecWorld = Awaited<ReturnType<typeof execWorld>>;
