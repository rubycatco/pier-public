/**
 * Starts, feeds and stops the Runs on this machine, and makes sure that a Run
 * that has ended leaves no process behind.
 *
 * A Run ends here in one of four ways: the caller stops it, the server fences
 * it (seen first by the proxy), its runtime sits idle past the limit, or the
 * daemon itself died and the next one finds the Run in `active-runs.json`.
 * All four take the same path: end the runtime session, which kills the
 * runtime's process group, then kill whatever still carries the Run's id.
 */

import { rm } from "node:fs/promises";
import { join } from "node:path";

import { parseWith, taskWorkspaceRequestSchema } from "@pier/shared/core";
import {
  SIDE_QUESTION_LIMITS,
  type SideQuestionFailure,
  LOCAL_BACKGROUND_PATHS,
  LOCAL_DEBUG_REPORT_PATH,
  LOCAL_VERSION_PATH,
  LOCAL_TASK_WORKSPACE_PATH,
  type BackgroundAnswer,
  type BuildVersion,
  memoryRepositoryPath,
  type ApiErrorCode,
  type ApiErrorResponse,
  type DeliveredMessages,
  type TaskWorkspaceResponse,
} from "@pier/shared/protocol";

import { BackgroundRefusal, type BackgroundProcesses } from "../background/backgroundProcesses.ts";
import { sessionGuides } from "../guide/sessionGuides.ts";
import type { DaemonRelease, PierVersions } from "../release/pierVersions.ts";
import { releasesForRun, sessionReleases } from "../release/sessionReleases.ts";
import { gitMemory, type AgentMemory } from "../memory/agentMemory.ts";
import { json, startRunProxy, type LocalRequest, type ProxyAnswer } from "../proxy/runProxy.ts";
import { loadRuntimeDriver } from "../runtime/oarAdapter.ts";
import { discardTaskWorktree, ensureTaskWorktree, settleTaskWorktree, WorkspaceError, type SettledWorktree } from "../workspaces/taskWorktree.ts";

import type { ModelUsage, RunUsage, RuntimeDriver, RuntimeKind } from "../runtime/runtimeSession.ts";
import { loadActiveRuns } from "./activeRuns.ts";
import type { DebugLog } from "./debugLog.ts";
import { answerDebugReport } from "./debugReport.ts";
import { killRunProcesses } from "./processSweep.ts";
import { prepareRunDirectory, runEnvironmentChanges, sideQuestionEnvironmentChanges } from "./runDirectory.ts";
import { RunSession, type Delivery, type DeliveryResult, type RunSessionEvent } from "./runSession.ts";
import { pierSystemPrompt } from "./systemPrompt.ts";
import { openTranscript, pruneTranscripts, type Transcript } from "./transcripts.ts";

/**
 * A Run of any runtime is stopped after an hour without a turn. Pier keeps a Run per agent and conversation, so
 * runtime processes left waiting would grow with the conversations. A Codex app server left running also
 * refreshes its model catalog every few minutes, about 6 GB of traffic a month for an agent that does nothing.
 * The next delivery starts a Run that resumes the conversation on the same machine.
 */
export const IDLE_LIMIT_MS = 60 * 60 * 1_000;

/**
 * How long a session rests after a turn before it may be asked to shorten its agent's MEMORY.md.
 * The server hands over what was waiting for the session as soon as it hears that the turn ended;
 * this is long enough for that to arrive first.
 */
export const MEMORY_TIDY_REST_MS = 10_000;

export type StopReason = "requested" | "fenced" | "idle" | "failed";

/** How many side questions the machine answers at once; each starts a runtime process of its own. */
export const SIDE_QUESTIONS_AT_ONCE = 2;

/** A side question's answer, or why there is none, with what it spent when the runtime said. */
export type SideQuestionResult =
  | { readonly outcome: "answered"; readonly answer: string; readonly truncated: boolean; readonly usage: RunUsage | null }
  | { readonly outcome: SideQuestionFailure; readonly reason: string; readonly usage: RunUsage | null };

export type RunEvent =
  | Exclude<RunSessionEvent, { kind: "idle_limit" | "delivery_refused" }>
  /** The Run's processes are gone. `usage` is its final total. */
  | {
      readonly kind: "stopped";
      readonly reason: StopReason;
      readonly usage: RunUsage;
      readonly usageByModel?: readonly ModelUsage[];
      readonly model?: string;
    }
  /** A turn was given a delivery that showed these messages in full; `deliverySeq` is the server's number for it. */
  | { readonly kind: "given"; readonly messageIds: readonly string[]; readonly deliverySeq?: number };

export interface RunSupervisorOptions {
  /** Base URL of the Pier server. */
  readonly serverUrl: string;
  readonly runnerToken: string;
  /** The daemon's state directory, normally `~/.pier`. */
  readonly pierHome: string;
  /** Absolute path of the built CLI, `packages/cli/dist/pier.js`. */
  readonly cliEntry: string;
  readonly onEvent: (runId: string, event: RunEvent) => void;
  /** Told whenever a Run's root-agent activity summary changes during an open turn. */
  readonly onActivityChanged?: (runId: string) => void;
  /** How a runtime is loaded. Tests pass a scripted one. */
  readonly loadDriver?: (kind: RuntimeKind) => Promise<RuntimeDriver>;
  /** Grace period for a Run's processes between SIGTERM and SIGKILL. */
  readonly killGraceMs?: number;
  /** How long a Run may sit quiet after a turn before it is stopped. Default `IDLE_LIMIT_MS`; 0: never. */
  readonly idleLimitMs?: number;
  /** How long a session rests before it may be asked to tidy its memory or shorten MEMORY.md. Default `MEMORY_TIDY_REST_MS`. */
  readonly memoryTidyRestMs?: number;
  /** How often an agent is asked to tidy its memory when it has changed; 0: never. Default `MEMORY_TIDY_INTERVAL_MS`. */
  readonly memoryTidyIntervalMs?: number;
  /**
   * The memory of the agent whose directory this is. Default: under git in `<pierHome>/memory/<handle>.git`,
   * exchanged with the agent's repository on the server. Tests pass one that needs no server.
   */
  readonly openMemory?: (agent: { readonly handle: string; readonly directory: string }) => AgentMemory;
  /** What `pier debug report` takes from this daemon, and the daemon's version. Without it there is no report. */
  readonly debug?: { readonly log: DebugLog; readonly version: string };
  /** The versions of Pier this machine works with, which each session is told. Without it none are told. */
  readonly versions?: PierVersions;
  /** Where `pier bg` starts its processes. Without it a Run cannot start any. */
  readonly background?: BackgroundProcesses;
}

export interface RunSpec {
  readonly runId: string;
  readonly runtime: RuntimeKind;
  /** The agent's handle, without the `@`. */
  readonly handle: string;
  /** The agent's own directory, where it works by default and keeps its memory. */
  readonly cwd: string;
  readonly model?: string;
  readonly effort?: string;
  /** The runtime session of an earlier Run to continue. */
  readonly resume?: string;
  /** The Task the Run works on, such as `T-42`. */
  readonly taskRef?: string;
}

export interface RunSupervisor {
  /** Runs an earlier daemon left behind, whose processes were killed when this one started. */
  readonly recoveredRunIds: readonly string[];
  /** Prepares the Run. Its runtime starts with the first delivery. */
  start(spec: RunSpec): Promise<void>;
  /**
   * Gives the Run's agent something to act on. `shows` lists the messages the
   * text contains, which count as seen by the Run once a turn of its has the
   * text. Answers `closed` for a Run that is not running here.
   */
  deliver(runId: string, delivery: Delivery, shows?: readonly DeliveredMessages[]): Promise<DeliveryResult>;
  /**
   * Answers one question from a copy of the Run's conversation, which the runtime discards: the Run is not
   * interrupted, and neither the question nor the answer reaches it. One at a time per Run, and
   * `SIDE_QUESTIONS_AT_ONCE` on the machine. The copy is given no Pier credentials and no tools.
   */
  askSideQuestion(runId: string, question: string, timeoutMs?: number): Promise<SideQuestionResult>;
  /** The Runs that are running here, with whether a turn is running, when each last showed a sign of life, and what its root agent is doing. */
  activity(): {
    readonly runId: string;
    readonly atWork: boolean;
    readonly lastActivityAt: number;
    readonly summary: string | null;
    readonly lastRuntimeEventAt: number | null;
  }[];
  /** Ends the Run and kills its processes. Does nothing for a Run that is not running here. */
  stop(runId: string, reason: StopReason): Promise<void>;
  /** While true, no Run begins a turn of Pier's own, such as tidying its agent's memory: the machine drains for a new version. */
  setDraining(draining: boolean): void;
  /**
   * The Runs that are not quiet, and why: a turn running, input on its way to the runtime or waiting for its next
   * turn, tasks the runtime runs on its own, a side question, or being stopped. Empty when every Run is quiet.
   */
  busy(): RunBusy[];
  /**
   * Removes a closed Task's worktree unless something in it would be lost.
   * Undefined, and nothing done, while a Run of that Task is running here.
   */
  settleWorkspace(workspace: { readonly taskRef: string; readonly repoPath: string; readonly path: string }): Promise<SettledWorktree | undefined>;
  /** Stops every Run and the proxy. Safe to call more than once. */
  close(): Promise<void>;
}

export interface RunBusy {
  readonly runId: string;
  /** The agent's handle. */
  readonly handle: string;
  /** The Task the Run works on, such as `T-42`. */
  readonly taskRef: string | undefined;
  readonly why: string;
}

interface SupervisedRun {
  readonly session: RunSession;
  readonly driver: RuntimeDriver;
  readonly cwd: string;
  readonly model: string | undefined;
  readonly transcript: Transcript;
  readonly directory: string;
  readonly taskRef: string | undefined;
  readonly handle: string;
  visibleTarget?: string | undefined;
  stopping?: Promise<void>;
}

const refusal = (code: ApiErrorCode, message: string): ApiErrorResponse => ({ error: { code, message } });

/** What `POST /local/version` answers: what this daemon is. */
const buildVersion = ({ version, sha }: DaemonRelease): BuildVersion => ({ version, ...(sha === undefined ? {} : { sha }) });

export async function startRunSupervisor(options: RunSupervisorOptions): Promise<RunSupervisor> {
  const { pierHome, onEvent, debug } = options;
  const loadDriver = options.loadDriver ?? loadRuntimeDriver;
  const idleLimitMs = options.idleLimitMs ?? IDLE_LIMIT_MS;
  const sweep = options.killGraceMs === undefined ? {} : { graceMs: options.killGraceMs };
  const runs = new Map<string, SupervisedRun>();
  const openMemory =
    options.openMemory ??
    (({ handle, directory }) =>
      gitMemory({
        handle,
        directory,
        gitDirectory: join(pierHome, "memory", `${handle}.git`),
        remoteUrl: new URL(memoryRepositoryPath(handle), options.serverUrl).href,
        authorization: `Bearer ${options.runnerToken}`,
        ...(options.memoryTidyIntervalMs === undefined ? {} : { tidyIntervalMs: options.memoryTidyIntervalMs }),
      }));
  /** One per agent directory: all of an agent's Runs work in the same files. */
  const memories = new Map<string, AgentMemory>();
  /** One for every session on this machine: a session's id is its own, whichever agent it is of. */
  const guides = sessionGuides(join(pierHome, "guides"));
  const releases = options.versions === undefined ? undefined : sessionReleases(join(pierHome, "releases"), options.versions);
  const memoryOf = (handle: string, directory: string): AgentMemory => {
    const memory = memories.get(directory) ?? openMemory({ handle, directory });
    memories.set(directory, memory);
    return memory;
  };

  await pruneTranscripts(pierHome);
  // Before anything new starts: finish what a daemon that died left running.
  const activeRuns = await loadActiveRuns(pierHome);
  for (const runId of activeRuns.leftBehind) {
    await killRunProcesses(runId, sweep);
    await rm(join(pierHome, "runs", runId), { recursive: true, force: true });
    await activeRuns.remove(runId);
  }

  const stop = (runId: string, reason: StopReason): Promise<void> => {
    const run = runs.get(runId);
    if (run === undefined) return Promise.resolve();
    run.stopping ??= (async () => {
      await run.session.close().catch((error: unknown) => {
        console.error(`Run ${runId}: ending its runtime session failed; killing its processes anyway.`, error);
      });
      // What the runtime said last is on disk before the Run, or the daemon, is done.
      await run.transcript.flushed();
      const { survivors } = await killRunProcesses(runId, sweep);
      if (survivors.length > 0) {
        console.error(`Run ${runId}: processes ${survivors.join(", ")} survived SIGKILL.`);
      }
      proxy.forgetRun(runId);
      await rm(run.directory, { recursive: true, force: true });
      runs.delete(runId);
      await activeRuns.remove(runId);
      const { model, usageByModel } = run.session;
      onEvent(runId, {
        kind: "stopped",
        reason,
        usage: run.session.usage,
        ...(usageByModel.length === 0 ? {} : { usageByModel }),
        ...(model === undefined ? {} : { model }),
      });
    })();
    return run.stopping;
  };
  const stopInBackground = (runId: string, reason: StopReason): void => {
    stop(runId, reason).catch((error: unknown) => console.error(`Run ${runId}: stopping it failed.`, error));
  };

  /** What is done to a Task's worktrees happens one thing at a time. */
  const workByTask = new Map<string, Promise<unknown>>();
  const inTaskOrder = <T>(taskRef: string, work: () => Promise<T>): Promise<T> => {
    const done = (workByTask.get(taskRef) ?? Promise.resolve()).then(work);
    const settled = done.catch(() => undefined);
    workByTask.set(taskRef, settled);
    void settled.then(() => {
      if (workByTask.get(taskRef) === settled) workByTask.delete(taskRef);
    });
    return done;
  };

  /** `pier task workspace`: makes the worktree here, then has the server record where it is. */
  const taskWorkspace = async ({ runId, body, asRun }: LocalRequest): Promise<ProxyAnswer> => {
    const taskRef = runs.get(runId)?.taskRef;
    if (taskRef === undefined) {
      return json(
        409,
        refusal("WORKSPACE_UNAVAILABLE", "A workspace is made for a Task, in the Task's own session. This session is not one: leave the work to the Task's session."),
      );
    }
    const asked = parseWith(taskWorkspaceRequestSchema, body);
    if (!asked.ok) return json(400, refusal("INVALID_REQUEST", asked.message));

    return inTaskOrder(taskRef, async () => {
      let ensured;
      try {
        ensured = await ensureTaskWorktree({
          pierHome,
          taskRef,
          path: asked.value.path,
          // The daemon's own environment without its credentials, marked so that whatever
          // the script leaves running ends with the Run.
          setupEnv: {
            ...Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith("PIER_"))),
            PIER_RUN_ID: runId,
          },
        });
      } catch (error) {
        if (error instanceof WorkspaceError) return json(409, refusal("WORKSPACE_UNAVAILABLE", error.message));
        throw error;
      }
      const recorded = await asRun("PUT", `/api/tasks/${taskRef}/workspaces`, ensured.workspace);
      if (recorded.status !== 200) {
        // The server settles the worktrees it knows of, and would never settle this one. Made just now, it holds
        // nothing but what setup made; its branch stays, and the Task's next Run makes it again from there.
        if (ensured.created) await discardTaskWorktree(ensured.workspace);
        return recorded;
      }
      const response: TaskWorkspaceResponse = { task_ref: taskRef, ...ensured };
      return json(200, response);
    });
  };

  /** `pier bg`: an agent starts, stops and lists its own background processes. */
  const background = async ({ runId, path, body }: LocalRequest): Promise<ProxyAnswer> => {
    const handle = runs.get(runId)?.handle;
    if (options.background === undefined || handle === undefined) {
      return json(409, refusal("NOT_FOUND", "This daemon starts no background processes."));
    }
    const processes = options.background;
    const mine = () => processes.list().filter((entry) => entry.agent_handle === handle);
    const asked = (body ?? {}) as { name?: unknown; command?: unknown; cwd?: unknown };
    try {
      if (path === LOCAL_BACKGROUND_PATHS.start) {
        const { name, command, cwd } = asked;
        if (typeof name !== "string" || !Array.isArray(command) || !command.every((part) => typeof part === "string") || typeof cwd !== "string") {
          return json(400, refusal("INVALID_REQUEST", "Send { name, command: [program, ...arguments], cwd }."));
        }
        const started = await processes.start({ name, agentHandle: handle, command: command as string[], cwd });
        const answer: BackgroundAnswer = { process: started, processes: mine() };
        return json(201, answer);
      }
      if (path === LOCAL_BACKGROUND_PATHS.stop) {
        const found = mine().find((entry) => entry.name === asked.name);
        if (found === undefined) return json(404, refusal("BACKGROUND_NOT_FOUND", `You have no background process called ${String(asked.name)} running.`));
        await processes.stop(found.id);
        const answer: BackgroundAnswer = { process: found, processes: mine() };
        return json(200, answer);
      }
      const answer: BackgroundAnswer = { processes: mine() };
      return json(200, answer);
    } catch (error) {
      if (error instanceof BackgroundRefusal) return json(409, refusal("INVALID_REQUEST", error.message));
      throw error;
    }
  };
  const BACKGROUND_PATHS = new Set<string>(Object.values(LOCAL_BACKGROUND_PATHS));

  const proxy = await startRunProxy({
    serverUrl: options.serverUrl,
    runnerToken: options.runnerToken,
    onFenced: (runId) => stopInBackground(runId, "fenced"),
    onRead: (runId) => runs.get(runId)?.session.noticeRead(),
    ...(debug === undefined ? {} : { onRefused: (runId: string, code: string) => debug.log.record(runId, code) }),
    onLocal: (request) =>
      request.path === LOCAL_TASK_WORKSPACE_PATH
        ? taskWorkspace(request)
        : BACKGROUND_PATHS.has(request.path)
          ? background(request)
          : request.path === LOCAL_VERSION_PATH && options.versions !== undefined
            ? Promise.resolve(json(200, buildVersion(options.versions.daemon)))
            : request.path === LOCAL_DEBUG_REPORT_PATH && debug !== undefined
            ? answerDebugReport(request, {
                log: debug.log,
                daemonVersion: debug.version,
                serverUrl: options.serverUrl,
                sessionOf: (runId) => runs.get(runId)?.session.sessionId,
              })
            : Promise.resolve(json(404, refusal("NOT_FOUND", `No route for POST ${request.path}.`))),
  });

  const startRun = async (spec: RunSpec): Promise<void> => {
    const { runId } = spec;
    if (runs.has(runId)) throw new Error(`Run ${runId} is already running here.`);
    const driver = await loadDriver(spec.runtime);
    // Recorded before any process exists, so that a crash from here on leaves a trace.
    await activeRuns.add(runId);
    const directory = await prepareRunDirectory({ pierHome, runId, cliEntry: options.cliEntry }).catch(async (error: unknown) => {
      await activeRuns.remove(runId);
      throw error;
    });
    const transcript = await openTranscript(pierHome, runId);
    let supervised: SupervisedRun | undefined;
    const session = new RunSession({
      driver,
      onLog: (entry) => transcript.append(entry),
      onActivityChanged: () => options.onActivityChanged?.(runId),
      cwd: spec.cwd,
      ...(spec.taskRef === undefined ? {} : { worktreesRoot: join(pierHome, "worktrees", spec.taskRef), taskRef: spec.taskRef }),
      visibleTarget: () => supervised?.visibleTarget,
      env: runEnvironmentChanges(process.env, {
        runId,
        directory,
        proxyUrl: proxy.url,
        runToken: proxy.registerRun(runId),
      }),
      systemPrompt: pierSystemPrompt({ handle: spec.handle }),
      memory: memoryOf(spec.handle, spec.cwd),
      guides,
      ...(releases === undefined ? {} : { releases: releasesForRun(releases, runId) }),
      // A Task's session keeps to its Task; the agent's other sessions tidy its memory when they rest.
      ...(spec.taskRef === undefined ? { tidyMemoryAfterRestMs: options.memoryTidyRestMs ?? MEMORY_TIDY_REST_MS } : {}),
      ...(spec.model === undefined ? {} : { model: spec.model }),
      ...(spec.effort === undefined ? {} : { effort: spec.effort }),
      ...(spec.resume === undefined ? {} : { resume: spec.resume }),
      ...(idleLimitMs === 0 ? {} : { idleLimitMs }),
      onEvent(event) {
        if (event.kind === "idle_limit") return stopInBackground(runId, "idle");
        // As for messages refused on arrival: the server counts them as given, so the Run must not go on as if they were.
        if (event.kind === "delivery_refused") return stopInBackground(runId, "failed");
        onEvent(runId, event);
        // A Run whose runtime takes no input is over; its agent's failure count is the server's to keep.
        if (event.kind === "start_failed") stopInBackground(runId, "failed");
      },
    });
    if (draining) session.setDraining(true);
    supervised = {
      session,
      driver,
      cwd: spec.cwd,
      model: spec.model,
      transcript,
      directory,
      taskRef: spec.taskRef,
      handle: spec.handle,
      visibleTarget: spec.taskRef,
    };
    runs.set(runId, supervised);
  };

  /** The Runs with a side question in flight; closing the daemon calls them off. */
  const askedRuns = new Set<string>();
  /** Set while the machine drains: every session, and each one started meanwhile, begins no turn of Pier's own. */
  let draining = false;
  const sideQuestionsCalledOff = new AbortController();
  const askSideQuestion = async (runId: string, question: string, timeoutMs: number): Promise<SideQuestionResult> => {
    const run = runs.get(runId);
    if (run === undefined || run.stopping !== undefined) return { outcome: "not_running", reason: "The Run is not running on this machine.", usage: null };
    if (run.driver.sideQuestion === undefined) {
      return { outcome: "unsupported", reason: "The Run's runtime cannot answer side questions.", usage: null };
    }
    const sessionId = run.session.conversationId;
    if (sessionId === undefined) return { outcome: "no_conversation", reason: "The Run has not begun its conversation yet.", usage: null };
    if (askedRuns.has(runId)) return { outcome: "busy", reason: "The Run is already answering a side question.", usage: null };
    if (askedRuns.size >= SIDE_QUESTIONS_AT_ONCE) {
      return { outcome: "busy", reason: `This machine is already answering ${SIDE_QUESTIONS_AT_ONCE} side questions.`, usage: null };
    }
    askedRuns.add(runId);
    try {
      const answered = await run.driver.sideQuestion({
        sessionId,
        cwd: run.cwd,
        question,
        // The copy has no tools to use credentials with; this keeps them out of its reach anyway.
        env: sideQuestionEnvironmentChanges(process.env),
        timeoutMs,
        signal: sideQuestionsCalledOff.signal,
        ...(run.model === undefined ? {} : { model: run.model }),
      });
      if (!answered.ok) return { outcome: answered.failure, reason: answered.reason, usage: answered.usage };
      const { answerLength } = SIDE_QUESTION_LIMITS;
      return { outcome: "answered", answer: answered.answer.slice(0, answerLength), truncated: answered.answer.length > answerLength, usage: answered.usage };
    } finally {
      askedRuns.delete(runId);
    }
  };

  let closing: Promise<void> | undefined;
  return {
    recoveredRunIds: activeRuns.leftBehind,

    askSideQuestion: (runId, question, timeoutMs = SIDE_QUESTION_LIMITS.answerTimeoutMs) => askSideQuestion(runId, question, timeoutMs),

    // A Task's Run starts in order with what is done to the Task's worktrees: a worktree is not settled while it starts.
    start: (spec) => (spec.taskRef === undefined ? startRun(spec) : inTaskOrder(spec.taskRef, () => startRun(spec))),

    deliver(runId, delivery, shows = []) {
      const run = runs.get(runId);
      if (run === undefined) return Promise.resolve("closed");
      const target = shows[0]?.target;
      if (target !== undefined && !target.startsWith("@")) run.visibleTarget = target;
      // Seen by the Run once a turn has them. Held or queued for the next turn, they are not yet what the turn
      // in flight answers to, and what it sends must still be held back for them.
      return run.session.deliver({
        ...delivery,
        onGiven: () => {
          proxy.recordDelivered(runId, shows);
          const messageIds = shows.flatMap((place) => place.messages.map((message) => message.id));
          if (messageIds.length > 0) {
            onEvent(runId, { kind: "given", messageIds, ...(delivery.deliverySeq === undefined ? {} : { deliverySeq: delivery.deliverySeq }) });
          }
        },
      });
    },

    activity: () => [...runs].map(([runId, run]) => ({ runId, ...run.session.activity })),

    setDraining(on) {
      draining = on;
      for (const run of runs.values()) run.session.setDraining(on);
    },

    busy() {
      const busy: RunBusy[] = [];
      for (const [runId, run] of runs) {
        const why = run.stopping !== undefined ? "it is being stopped" : askedRuns.has(runId) ? "it answers a side question" : run.session.busyWith;
        if (why !== undefined) busy.push({ runId, handle: run.handle, taskRef: run.taskRef, why });
      }
      return busy;
    },

    stop,

    settleWorkspace: ({ taskRef, repoPath, path }) =>
      inTaskOrder(taskRef, async () => {
        // A Task that was taken up again is working there.
        if ([...runs.values()].some((run) => run.taskRef === taskRef)) return undefined;
        return settleTaskWorktree({ pierHome, taskRef, repoPath, path });
      }),

    close() {
      closing ??= (async () => {
        sideQuestionsCalledOff.abort();
        await Promise.all([...runs.keys()].map((runId) => stop(runId, "requested")));
        await proxy.close();
      })();
      return closing;
    },
  };
}
