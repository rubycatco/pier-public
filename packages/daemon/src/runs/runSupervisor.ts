/**
 * Starts, feeds and stops the Runs on this machine, and makes sure that a Run
 * that has ended leaves no process behind.
 *
 * A Run ends here in one of four ways: the caller stops it, the server fences
 * it (seen first by the proxy), its runtime sits idle past the limit, or the
 * daemon itself died and the next one finds the Run in `active-runs.json`.
 * All four take the same path: end the runtime session, which kills the
 * runtime's process group, then kill whatever still carries the Run's id.
 *
 * Ordinary Runs run through OAR (runtime/oarAdapter.ts), whose pipe watchdog lives in a separate process group and
 * reaps children when the daemon is killed with `kill -9`. OAR does not expose PIDs, so the daemon injects the
 * non-secret `PIER_RUN_ID=<run_id>` (runDirectory.ts) and writes active Run ids to `active-runs.json`
 * (activeRuns.ts). On stop, fence or restart it disposes of the runtime session and then kills escaped grandchild
 * processes by `PIER_RUN_ID` (processSweep.ts: Linux `/proc/<pid>/environ`, macOS `ps eww`).
 *
 * The idle limit (T-494) defaults to `IDLE_LIMIT_MS`, 60 minutes, or `PIER_IDLE_STOP_MINUTES` (command.ts); the
 * daemon reports it as `default_idle_stop_minutes` on `runner:ready`, and a `run:start` may carry the machine's
 * override (server runs/runnerConfig.ts). A Run keeps the limit it started with. Before the limit ends a Run, its
 * session checks that nothing is unfinished (runSession.ts).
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
  type BackgroundProcessDto,
  type BuildVersion,
  memoryRepositoryPath,
  type ApiErrorCode,
  type ApiErrorResponse,
  type DeliveredMessages,
  type RunContextReading,
  type TaskWorkspaceResponse,
} from "@pier/shared/protocol";

import { BackgroundRefusal, type BackgroundProcesses } from "../background/backgroundProcesses.ts";
import { sessionGuides } from "../guide/sessionGuides.ts";
import type { DaemonRelease, PierVersions } from "../release/pierVersions.ts";
import { releasesForRun, sessionReleases } from "../release/sessionReleases.ts";
import { gitMemory, type AgentMemory } from "../memory/agentMemory.ts";
import { json, startRunProxy, type LocalRequest, type ProxyAnswer } from "../proxy/runProxy.ts";
import type { SignInGate } from "../runtime/loginGate.ts";
import { loadRuntimeDriver } from "../runtime/oarAdapter.ts";
import { taskStartPlace, type MadeWorkspace, type StartPlace } from "../workspaces/taskStartPlace.ts";
import {
  discardTaskWorktree,
  ensureTaskWorktree,
  settleTaskWorktree,
  WorkspaceError,
  type EnsuredWorktree,
  type SettledWorktree,
} from "../workspaces/taskWorktree.ts";

import type { ModelUsage, RunUsage, RuntimeDriver, RuntimeKind } from "../runtime/runtimeSession.ts";
import { loadActiveRuns } from "./activeRuns.ts";
import type { DebugLogUse } from "./debugLog.ts";
import { answerDebugReport } from "./debugReport.ts";
import { killRunProcesses } from "./processSweep.ts";
import { prepareRunDirectory, runEnvironmentChanges, sideQuestionEnvironmentChanges } from "./runDirectory.ts";
import { RunSession } from "./runSession.ts";
import type { Delivery, DeliveryResult, RunSessionEvent, SteerResult } from "./runSessionTypes.ts";
import { sessionPlaces, type SessionPlace } from "./sessionPlaces.ts";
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
  /** The gate of the runtime's sign-in on this machine, where Pier may switch it to another account (loginGate.ts). */
  readonly loginOf?: (kind: RuntimeKind) => SignInGate | undefined;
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
  readonly debug?: { readonly log: DebugLogUse; readonly version: string };
  /** The versions of Pier this machine works with, which each session is told. Without it none are told. */
  readonly versions?: PierVersions;
  /** Where `pier bg` starts its processes. Without it a Run cannot start any. */
  readonly background?: BackgroundControl;
  /**
   * Set in a Run's own process (`runs/host/`), which holds that one Run: the daemon that started the process keeps
   * `active-runs.json`, ends what an earlier daemon left behind, and kills what is left of the Run once the process
   * has gone (T-1138).
   */
  readonly inRunProcess?: boolean;
  /**
   * Each Run's runtime is started in a sandbox of the Run's own, which lets its processes signal only each other
   * (runtime/signalSandbox.ts). Only where that is possible: on macOS.
   */
  readonly signalSandbox?: boolean;
}

/** What a Run's `pier bg` asks of the machine's background processes: the daemon's own, or reached from a Run's process. */
export type BackgroundControl = Pick<BackgroundProcesses, "start" | "stop"> & {
  list(): readonly BackgroundProcessDto[] | Promise<readonly BackgroundProcessDto[]>;
};

export interface RunSpec {
  /** The owner's override for this Run only. Zero disables the idle timer. */
  readonly idleLimitMs?: number;
  readonly runId: string;
  readonly runtime: RuntimeKind;
  /**
   * The agent's first handle, without the `@`: its key here (memory, background processes), which stays when it is
   * renamed (`RunStartFrame.agent_handle`).
   */
  readonly handle: string;
  /** The handle it has now, when it was renamed since. */
  readonly currentHandle?: string;
  /**
   * The agent's own directory, where it keeps its memory and works by default. A Task's session may start in a
   * worktree instead (`taskStartPlace.ts`); the memory stays here.
   */
  readonly agentDir: string;
  readonly model?: string;
  readonly effort?: string;
  /** The runtime session of an earlier Run to continue. */
  readonly resume?: string;
  /** The Task the Run works on, such as `T-42`. */
  readonly taskRef?: string;
  /** The Task's `repo` label: the repository a new session of the Task starts in, when this machine lists it. */
  readonly repo?: string;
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
  /** Hands `text` into the turn the Run is running now, and nowhere else (`RunSession.steer`, T-1462). */
  steer(runId: string, text: string, steerId: string): Promise<SteerResult>;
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
  /** How full the context of the Run's open session is, as its runtime last reported; undefined when it is not open here or has not said. */
  context(runId: string): RunContextReading | undefined;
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

/** A Run's own process keeps no list of Runs: the daemon that started it does. */
const NO_ACTIVE_RUNS = { leftBehind: [], add: async () => {}, remove: async () => {} } satisfies Awaited<ReturnType<typeof loadActiveRuns>>;

/** The error an answer carries, if its body is one. */
function errorOf(answer: ProxyAnswer): ApiErrorResponse["error"] | undefined {
  try {
    return (JSON.parse(answer.body) as Partial<ApiErrorResponse> | null)?.error;
  } catch {
    return undefined;
  }
}

/** What `POST /local/version` answers: what this daemon is. */
const buildVersion = ({ version, sha }: DaemonRelease): BuildVersion => ({ version, ...(sha === undefined ? {} : { sha }) });

/** Each agent's memory, one per agent directory: all of an agent's Runs work in the same files. */
export function agentMemories(
  options: Pick<RunSupervisorOptions, "openMemory" | "pierHome" | "serverUrl" | "runnerToken" | "memoryTidyIntervalMs">,
): (handle: string, directory: string) => AgentMemory {
  const openMemory =
    options.openMemory ??
    (({ handle, directory }) =>
      gitMemory({
        handle,
        directory,
        gitDirectory: join(options.pierHome, "memory", `${handle}.git`),
        remoteUrl: new URL(memoryRepositoryPath(handle), options.serverUrl).href,
        authorization: `Bearer ${options.runnerToken}`,
        ...(options.memoryTidyIntervalMs === undefined ? {} : { tidyIntervalMs: options.memoryTidyIntervalMs }),
      }));
  const memories = new Map<string, AgentMemory>();
  return (handle, directory) => {
    const memory = memories.get(directory) ?? openMemory({ handle, directory });
    memories.set(directory, memory);
    return memory;
  };
}

export async function startRunSupervisor(options: RunSupervisorOptions): Promise<RunSupervisor> {
  const { pierHome, onEvent, debug } = options;
  const loadDriver = options.loadDriver ?? loadRuntimeDriver;
  const sweep = options.killGraceMs === undefined ? {} : { graceMs: options.killGraceMs };
  const runs = new Map<string, SupervisedRun>();
  const memoryOf = agentMemories(options);
  /** One for every session on this machine: a session's id is its own, whichever agent it is of. */
  const guides = sessionGuides(join(pierHome, "guides"));
  /** Which Task worktree each session began in: it goes on there. */
  const places = sessionPlaces(join(pierHome, "session-places"));
  const releases = options.versions === undefined ? undefined : sessionReleases(join(pierHome, "releases"), options.versions);

  const inRunProcess = options.inRunProcess === true;
  // In a Run's own process the daemon does all of this, and the Run's leftovers are its to clean up.
  const activeRuns = inRunProcess ? NO_ACTIVE_RUNS : await loadActiveRuns(pierHome);
  if (!inRunProcess) await pruneTranscripts(pierHome);
  // Before anything new starts: finish what a daemon that died left running.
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
      if (!inRunProcess) {
        const { survivors } = await killRunProcesses(runId, sweep);
        if (survivors.length > 0) {
          console.error(`Run ${runId}: processes ${survivors.join(", ")} survived SIGKILL.`);
        }
      }
      proxy.forgetRun(runId);
      if (!inRunProcess) await rm(run.directory, { recursive: true, force: true });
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
      const made = await makeWorkspace(runId, taskRef, asked.value.path, asRun);
      if ("refused" in made) return made.refused;
      const response: TaskWorkspaceResponse = { task_ref: taskRef, ...made.ensured };
      return json(200, response);
    });
  };

  /**
   * Makes (or finds) the Task's worktree of the repository at `path` and has the server record it, as the Run.
   * Called in the Task's order; whoever calls it is already in it.
   */
  const makeWorkspace = async (
    runId: string,
    taskRef: string,
    path: string,
    asRun: LocalRequest["asRun"],
  ): Promise<{ readonly ensured: EnsuredWorktree } | { readonly refused: ProxyAnswer }> => {
    let ensured;
    try {
      ensured = await ensureTaskWorktree({
        pierHome,
        taskRef,
        path,
        // The daemon's own environment without its credentials, marked so that whatever
        // the script leaves running ends with the Run.
        setupEnv: {
          ...Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith("PIER_"))),
          PIER_RUN_ID: runId,
        },
      });
    } catch (error) {
      if (error instanceof WorkspaceError) return { refused: json(409, refusal("WORKSPACE_UNAVAILABLE", error.message)) };
      throw error;
    }
    const recorded = await asRun("PUT", `/api/tasks/${taskRef}/workspaces`, ensured.workspace);
    if (recorded.status !== 200) {
      // The server settles the worktrees it knows of, and would never settle this one. Made just now, it holds
      // nothing but what setup made; its branch stays, and the Task's next Run makes it again from there.
      if (ensured.created) await discardTaskWorktree(ensured.workspace);
      return { refused: recorded };
    }
    return { ensured };
  };

  /** Where a Run's session starts: a Task's may start in a worktree, every other in the agent's own directory. */
  const startPlaceOf = async (spec: RunSpec): Promise<StartPlace> => {
    if (spec.taskRef === undefined) return { cwd: spec.agentDir, place: undefined, resume: spec.resume, note: "" };
    const { runId, taskRef } = spec;
    return taskStartPlace({
      pierHome,
      taskRef,
      runtime: spec.runtime,
      agentDir: spec.agentDir,
      repo: spec.repo,
      resume: spec.resume,
      places,
      make: async (path): Promise<MadeWorkspace> => {
        const made = await makeWorkspace(runId, taskRef, path, (method, apiPath, body) => proxy.asRun(runId, method, apiPath, body));
        if ("ensured" in made) return { kind: "made", ensured: made.ensured };
        const error = errorOf(made.refused);
        if (error?.code === "LEASE_FENCED") return { kind: "fenced" };
        return { kind: "failed", reason: error?.message ?? `the server answered ${made.refused.status}` };
      },
    });
  };

  /** `pier bg`: an agent starts, stops and lists its own background processes. */
  const background = async ({ runId, path, body }: LocalRequest): Promise<ProxyAnswer> => {
    const handle = runs.get(runId)?.handle;
    if (options.background === undefined || handle === undefined) {
      return json(409, refusal("NOT_FOUND", "This daemon starts no background processes."));
    }
    const processes = options.background;
    const mine = async () => (await processes.list()).filter((entry) => entry.agent_handle === handle);
    const asked = (body ?? {}) as { name?: unknown; command?: unknown; cwd?: unknown };
    try {
      if (path === LOCAL_BACKGROUND_PATHS.start) {
        const { name, command, cwd } = asked;
        if (typeof name !== "string" || !Array.isArray(command) || !command.every((part) => typeof part === "string") || typeof cwd !== "string") {
          return json(400, refusal("INVALID_REQUEST", "Send { name, command: [program, ...arguments], cwd }."));
        }
        const started = await processes.start({ name, agentHandle: handle, runId, command: command as string[], cwd });
        const answer: BackgroundAnswer = { process: started, processes: await mine() };
        return json(201, answer);
      }
      if (path === LOCAL_BACKGROUND_PATHS.stop) {
        const found = (await mine()).find((entry) => entry.name === asked.name);
        if (found === undefined) return json(404, refusal("BACKGROUND_NOT_FOUND", `You have no background process called ${String(asked.name)} running.`));
        await processes.stop(found.id);
        const answer: BackgroundAnswer = { process: found, processes: await mine() };
        return json(200, answer);
      }
      const answer: BackgroundAnswer = { processes: await mine() };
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
    const idleLimitMs = spec.idleLimitMs ?? options.idleLimitMs ?? IDLE_LIMIT_MS;
    if (runs.has(runId)) throw new Error(`Run ${runId} is already running here.`);
    const driver = await loadDriver(spec.runtime);
    // Recorded before any process exists, so that a crash from here on leaves a trace.
    await activeRuns.add(runId);
    const directory = await prepareRunDirectory({ pierHome, runId, cliEntry: options.cliEntry }).catch(async (error: unknown) => {
      await activeRuns.remove(runId);
      throw error;
    });
    const runToken = proxy.registerRun(runId);
    let start: StartPlace;
    try {
      start = await startPlaceOf(spec);
    } catch (error) {
      // Fenced, or the machine failed: nothing of the Run may go on. What a setup script left running goes with it.
      proxy.forgetRun(runId);
      await killRunProcesses(runId, sweep);
      await rm(directory, { recursive: true, force: true });
      await activeRuns.remove(runId);
      throw error;
    }
    const transcript = await openTranscript(pierHome, runId);
    let supervised: SupervisedRun | undefined;
    const login = options.loginOf?.(spec.runtime);
    const session = new RunSession({
      // Each session the Run opens starts its runtime in the Run's sandbox, where there is one.
      driver: options.signalSandbox === true ? { ...driver, open: (opening, report) => driver.open({ ...opening, signalSandbox: { directory, pierHome } }, report) } : driver,
      ...(login === undefined ? {} : { login }),
      onLog: (entry) => transcript.append(entry),
      onActivityChanged: () => options.onActivityChanged?.(runId),
      cwd: start.cwd,
      // The agent's own directory beside the repository: its memory is written there.
      ...(start.cwd === spec.agentDir ? {} : { additionalDirectories: [spec.agentDir] }),
      ...(start.note === "" ? {} : { startNote: start.note }),
      ...(start.place === undefined
        ? {}
        : {
            onSessionNamed: (sessionId: string) => places.set(sessionId, start.place as SessionPlace),
          }),
      ...(spec.taskRef === undefined ? {} : { worktreesRoot: join(pierHome, "worktrees", spec.taskRef), taskRef: spec.taskRef }),
      visibleTarget: () => supervised?.visibleTarget,
      env: runEnvironmentChanges(process.env, {
        runId,
        directory,
        agentDir: spec.agentDir,
        proxyUrl: proxy.url,
        runToken,
      }),
      // The Run's own way to the server: its proxy and its token, as `pier` uses them.
      mcpEntry: (connection) => ({ name: connection, url: `${proxy.url}/api/mcp/${connection}`, headers: { authorization: `Bearer ${runToken}` } }),
      systemPrompt: pierSystemPrompt({
        ...(spec.currentHandle === undefined ? { handle: spec.handle } : { handle: spec.currentHandle, firstHandle: spec.handle }),
        inTask: spec.taskRef !== undefined,
      }),
      // Always the agent's own directory, wherever the session works: the memory is the agent's, not the repository's.
      memory: memoryOf(spec.handle, spec.agentDir),
      guides,
      ...(releases === undefined ? {} : { releases: releasesForRun(releases, runId) }),
      // A Task's session keeps to its Task; the agent's other sessions tidy its memory when they rest.
      ...(spec.taskRef === undefined ? { tidyMemoryAfterRestMs: options.memoryTidyRestMs ?? MEMORY_TIDY_REST_MS } : {}),
      ...(spec.model === undefined ? {} : { model: spec.model }),
      ...(spec.effort === undefined ? {} : { effort: spec.effort }),
      ...(start.resume === undefined ? {} : { resume: start.resume }),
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
      cwd: start.cwd,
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

    steer: (runId, text, steerId) => runs.get(runId)?.session.steer(text, steerId) ?? Promise.resolve("closed"),

    activity: () => [...runs].map(([runId, run]) => ({ runId, ...run.session.activity })),

    context(runId) {
      const reading = runs.get(runId)?.session.activity.context ?? null;
      return reading === null ? undefined : { tokens: reading.tokens, window: reading.window, at: new Date(reading.at).toISOString(), this_turn: reading.thisTurn };
    },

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
