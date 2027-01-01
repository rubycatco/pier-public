/**
 * Starts, feeds and stops a Run in the Run's own process (`host/runProcess.ts`, T-1138).
 *
 * A Run ends here in one of three ways: the caller stops it, the server fences
 * it (seen first by the proxy), or its runtime sits idle past the limit. All
 * three end the runtime session, which kills the runtime's process group.
 *
 * What outlives that is the daemon's to end (`host/runProcesses.ts`): it lists the machine's Runs in
 * `active-runs.json` (activeRuns.ts), takes over or ends those an earlier daemon left, and once a Run's process has
 * gone kills what still carries its id and removes its directory. Runs run through OAR (runtime/oarAdapter.ts), whose
 * pipe watchdog lives in a separate process group and reaps children when the Run's process is killed with `kill -9`.
 * OAR does not expose PIDs, so each Run's processes are given the non-secret `PIER_RUN_ID=<run_id>`
 * (runDirectory.ts), and escaped grandchildren are found by it (processSweep.ts: Linux `/proc/<pid>/environ`, macOS
 * `ps eww`). Only a Run that fails to start is swept here, where its Task's setup script may have left something.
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
  SESSION_NOT_CARRIED,
  SIDE_QUESTION_LIMITS,
  type SideQuestionFailure,
  LOCAL_BACKGROUND_PATHS,
  MAX_WAKE_REASON_LENGTH,
  LOCAL_DEBUG_REPORT_PATH,
  LOCAL_VERSION_PATH,
  LOCAL_TASK_WORKSPACE_PATH,
  type BackgroundAnswer,
  type BackgroundProcessDto,
  type BuildVersion,
  type ClaudeAccountRef,
  memoryRepositoryPath,
  type ApiErrorCode,
  type ApiErrorResponse,
  type DeliveredMessages,
  type RunContextReading,
  type TaskWorkspaceResponse,
} from "@pier/shared/protocol";

import { BackgroundAnswerLost, backgroundLogPath, BackgroundRefusal, type BackgroundProcesses } from "../background/backgroundProcesses.ts";
import { sessionGuides } from "../guide/sessionGuides.ts";
import type { DaemonRelease, PierVersions } from "../release/pierVersions.ts";
import { releasesForRun, sessionReleases } from "../release/sessionReleases.ts";
import { gitMemory, type AgentMemory } from "../memory/agentMemory.ts";
import { memorySignIn, type MemorySignIn } from "../memory/memorySignIn.ts";
import { json, startRunProxy, type LocalRequest, type ProxyAnswer } from "../proxy/runProxy.ts";
import { onClaudeAccount } from "../runtime/claudeAccounts.ts";
import type { SignInGate } from "../runtime/loginGate.ts";
import { loadRuntimeDriver } from "../runtime/oarAdapter.ts";
import { taskStartPlace, type MadeWorkspace, type StartPlace } from "../workspaces/taskStartPlace.ts";
import {
  discardTaskWorktree,
  ensureTaskWorktree,
  WorkspaceError,
  type EnsuredWorktree,
} from "../workspaces/taskWorktree.ts";

import { RuntimeRefusedError, type ModelUsage, type RunUsage, type RuntimeDriver, type RuntimeKind } from "../runtime/runtimeSession.ts";
import type { DebugLogUse } from "./debugLog.ts";
import { answerDebugReport } from "./debugReport.ts";
import { GUIDES, makeRecordsPrivate, RELEASES } from "./privateRecords.ts";
import { killRunProcesses } from "./processSweep.ts";
import { prepareRunDirectory, runEnvironmentChanges, sideQuestionEnvironmentChanges, writeRunAuthorization } from "./runDirectory.ts";
import { RunSession } from "./runSession.ts";
import type { Delivery, DeliveryResult, RunSessionEvent, SteerResult } from "./runSessionTypes.ts";
import { sessionPlaces, type SessionPlace } from "./sessionPlaces.ts";
import { pierSystemPrompt } from "./systemPrompt.ts";
import { taskOrder } from "./taskOrder.ts";
import { openTranscript, type Transcript } from "./transcripts.ts";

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
  /** The Run's session is over. The daemon sweeps what it left once its process has gone. `usage` is its final total. */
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
  /** The Claude account chosen for it (`RunStartFrame.claude_account`): it runs on that one or not at all. */
  readonly account?: ClaudeAccountRef;
  /** The account the `resume` session is on, when it is another (`RunStartFrame.resume_account`). */
  readonly resumeAccount?: ClaudeAccountRef;
  /** This is not the agent's own computer (`RunStartFrame.away`): it starts with the agent's memory and the Task's worktree, or not at all. */
  readonly away?: boolean;
}

export interface RunSupervisor {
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
  /** Ends the Run. Does nothing for a Run that is not running here. */
  stop(runId: string, reason: StopReason): Promise<void>;
  /** While true, no Run begins a turn of Pier's own, such as tidying its agent's memory: the machine drains for a new version. */
  setDraining(draining: boolean): void;
  /**
   * The Runs that are not quiet, and why: a turn running, input on its way to the runtime or waiting for its next
   * turn, tasks the runtime runs on its own, a side question, or being stopped. Empty when every Run is quiet.
   */
  busy(): RunBusy[];
  /** Stops every Run and the proxy; the daemon's own `close` leaves them running (`RunProcesses`). Safe to call more than once. */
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
  readonly taskRef: string | undefined;
  readonly handle: string;
  visibleTarget?: string | undefined;
  stopping?: Promise<void>;
}

const refusal = (code: ApiErrorCode, message: string): ApiErrorResponse => ({ error: { code, message } });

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

/** Each agent's memory, one per agent directory: all of an agent's Runs work in the same files. `signIn`: how all of them reach the server. */
export function agentMemories(
  options: Pick<RunSupervisorOptions, "openMemory" | "pierHome" | "serverUrl" | "runnerToken" | "memoryTidyIntervalMs">,
  signIn: MemorySignIn = memorySignIn(options.pierHome, `Bearer ${options.runnerToken}`),
): (handle: string, directory: string) => AgentMemory {
  const openMemory =
    options.openMemory ??
    (({ handle, directory }) =>
      gitMemory({
        handle,
        directory,
        gitDirectory: join(options.pierHome, "memory", `${handle}.git`),
        remoteUrl: new URL(memoryRepositoryPath(handle), options.serverUrl).href,
        signIn,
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
  const loadDriver = options.loadDriver ?? ((kind: RuntimeKind) => loadRuntimeDriver(kind, pierHome));
  const runs = new Map<string, SupervisedRun>();
  const memoryOf = agentMemories(options);
  await makeRecordsPrivate(pierHome);
  /** One for every session on this machine: a session's id is its own, whichever agent it is of. */
  const guides = sessionGuides(join(pierHome, GUIDES));
  /** Which Task worktree each session began in: it goes on there. */
  const places = sessionPlaces(join(pierHome, "session-places"));
  const releases = options.versions === undefined ? undefined : sessionReleases(join(pierHome, RELEASES), options.versions);

  const stop = (runId: string, reason: StopReason): Promise<void> => {
    const run = runs.get(runId);
    if (run === undefined) return Promise.resolve();
    run.stopping ??= (async () => {
      await run.session.close().catch((error: unknown) => {
        console.error(`Run ${runId}: ending its runtime session failed; the daemon kills its processes anyway.`, error);
      });
      // What the runtime said last is on disk before the Run, or the daemon, is done.
      await run.transcript.flushed();
      proxy.forgetRun(runId);
      runs.delete(runId);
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
  const inTaskOrder = taskOrder();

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
      away: spec.away,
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
    const asked = (body ?? {}) as { name?: unknown; command?: unknown; cwd?: unknown; wake?: unknown };
    try {
      if (path === LOCAL_BACKGROUND_PATHS.start) {
        const { name, command, cwd, wake } = asked;
        if (typeof name !== "string" || !Array.isArray(command) || !command.every((part) => typeof part === "string") || typeof cwd !== "string") {
          return json(400, refusal("INVALID_REQUEST", "Send { name, command: [program, ...arguments], cwd }."));
        }
        if (wake !== undefined && (typeof wake !== "string" || wake.trim() === "" || wake.trim().length > MAX_WAKE_REASON_LENGTH)) {
          return json(400, refusal("INVALID_REQUEST", `Say in "wake" what to come back for, in at most ${MAX_WAKE_REASON_LENGTH} characters.`));
        }
        const started = await processes.start({ name, agentHandle: handle, runId, command: command as string[], cwd, ...(wake === undefined ? {} : { wake: wake.trim() }) });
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
      // Said with the code of an answer lost on its way, to which `pier` adds to look at `pier bg list` before trying again.
      if (error instanceof BackgroundAnswerLost) {
        const log = backgroundLogPath(pierHome, handle, String(asked.name));
        return json(502, refusal("SERVER_UNREACHABLE", `${error.message} pier bg list leaves out a command that has ended already: what it wrote would be in ${log}.`));
      }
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
    const loaded = await loadDriver(spec.runtime);
    let driver = spec.account === undefined ? loaded : onClaudeAccount(loaded, pierHome, spec.account);
    const directory = await prepareRunDirectory({ pierHome, runId, cliEntry: options.cliEntry });
    const runToken = proxy.registerRun(runId);
    let start: StartPlace;
    try {
      await writeRunAuthorization(directory, runToken);
      start = await startPlaceOf(spec);
    } catch (error) {
      // Fenced, or the machine failed: nothing of the Run may go on. What a setup script left running goes with it.
      proxy.forgetRun(runId);
      await killRunProcesses(runId, options.killGraceMs === undefined ? {} : { graceMs: options.killGraceMs });
      await rm(directory, { recursive: true, force: true });
      throw error;
    }
    if (spec.resumeAccount !== undefined && (start.resume === undefined || spec.account === undefined)) {
      // Not begun anew here: what a new session is told of the conversation so far is the server's to put together (T-2322).
      const why = start.resume === undefined ? "The session cannot go on where it worked, so it was not brought to this account." : "The server named no account to bring the session to.";
      driver = { ...driver, open: () => Promise.reject(new RuntimeRefusedError(SESSION_NOT_CARRIED, why)) };
    }
    const transcript = await openTranscript(pierHome, runId);
    let supervised: SupervisedRun | undefined;
    const login = options.loginOf?.(spec.runtime);
    const session = new RunSession({
      // Each session the Run opens starts its runtime in the Run's sandbox, where there is one.
      ...(spec.account === undefined ? {} : { endsWithFailedTurn: true }),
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
      }),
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
      ...(spec.resumeAccount === undefined ? {} : { resumeAccount: spec.resumeAccount }),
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
    if (run === undefined || run.stopping !== undefined) return { outcome: "not_running", reason: "The Run is not running on this computer.", usage: null };
    if (run.driver.sideQuestion === undefined) {
      return { outcome: "unsupported", reason: "The Run's runtime cannot answer side questions.", usage: null };
    }
    const sessionId = run.session.conversationId;
    if (sessionId === undefined) return { outcome: "no_conversation", reason: "The Run has not begun its conversation yet.", usage: null };
    if (askedRuns.has(runId)) return { outcome: "busy", reason: "The Run is already answering a side question.", usage: null };
    if (askedRuns.size >= SIDE_QUESTIONS_AT_ONCE) {
      return { outcome: "busy", reason: `This computer is already answering ${SIDE_QUESTIONS_AT_ONCE} side questions.`, usage: null };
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
    askSideQuestion: (runId, question, timeoutMs = SIDE_QUESTION_LIMITS.answerTimeoutMs) => askSideQuestion(runId, question, timeoutMs),

    // In order with whatever else is done to the Task's worktrees: its start may make one.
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
          // A numbered delivery is said to be taken also when it only pointed to a message too long to show (T-1799).
          if (messageIds.length > 0 || delivery.deliverySeq !== undefined) {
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
