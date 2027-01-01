/**
 * The daemon: runs the agents of one machine for the server.
 *
 * It does what the server's frames say and reports what happens, and decides
 * nothing about who should run or what they are told. Everything a Run's
 * processes do on the server goes through the loopback proxy, never through here.
 */

import { mkdir } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";

import {
  CACHE_COUNTS,
  MODEL_USAGE_LIMIT,
  RUNTIME_USAGE_TIMING,
  type ModelUsageDto,
  type RuntimeLimitResetFrame,
  type RunActivityReport,
  type RunDeliverFrame,
  type RunEventFrame,
  type RunContextPartsDto,
  type RunContextRequestFrame,
  type RunMcpRequestFrame,
  type RunLogsRequestFrame,
  type RunSideQuestionFrame,
  type RunnerPauseDto,
  MACHINE_REPORT_INTERVAL_MS,
  RUNNER_PROTOCOLS, SIDE_ANSWER_KEPT_MS,
  type RunStartFrame, type ServerFrame,
  STEERS_PER_END,
  TASK_PR_WATCH_FEATURE, FRESH_SESSION_FEATURE, STEER_FEATURE, RUNTIME_LOGIN_FEATURE,
  LIMIT_RESET_FEATURE, PANEL_RUN_FEATURE, RUN_CONTEXT_FEATURE, RUN_MCP_FEATURE, TASK_PRS_FEATURE, RELEASE_WATCH_FEATURE, REPO_PULLS_FEATURE, REPO_ITEMS_FEATURE,
  CLAUDE_ACCOUNT_CHANGED, CLAUDE_ACCOUNTS_FEATURE, CLAUDE_HANDOVER_FEATURE, AWAY_RUNS_FEATURE, EXEC_FEATURE,
  type TaskPrsRequestFrame, type TaskPrWatchRequestFrame, type TaskReviewMaterialRequestFrame,
  type TokenUsage, type WorkspaceSettleFrame,
} from "@pier/shared/protocol";

import { startBackgroundProcesses, startMarkOf } from "./background/backgroundProcesses.ts";
import { createWakeReports } from "./background/wakeReports.ts";
import { startDaemonExecs, type ExecStandIns } from "./execs/daemonExecs.ts";
import { runnerDigest } from "./link/runnerDigest.ts";
import { connectToServer, leftAnswers, leftToSend, openOutbox, type ServerLinkOptions } from "./link/serverLink.ts";
import { timeLogLines } from "./logTimes.ts";
import { createPanelRunner } from "./panels/panelRunner.ts";
import { loadRuntimeDriver } from "./runtime/oarAdapter.ts";
import { loginGates, type LoginGate } from "./runtime/loginGate.ts";
import { createRuntimeLogins, loginReportName } from "./runtime/runtimeLogins.ts";
import { followClaudeAccounts } from "./runtime/claudeAccounts.ts";
import { fitted, LIST_MODELS_TIMEOUT_MS, reportRuntimeModels, RUNTIME_MODELS_INTERVAL_MS, runtimeModelsLister } from "./runtimeModels.ts";
import { createUsageReads } from "./usageReads.ts";
import { checkSandboxOnce } from "./runtime/sandboxCheck.ts";
import { isRuntimeKind, RUNTIME_LIST, type ModelUsage, type RunUsage, type RuntimeDriver, type RuntimeKind } from "./runtime/runtimeSession.ts";
import { pierVersions } from "./release/pierVersions.ts";
import { DebugLog } from "./runs/debugLog.ts";
import { IDLE_LIMIT_MS, type RunEvent, type RunSupervisorOptions, type StopReason } from "./runs/runSupervisor.ts";
import { runInThisProcess } from "./runs/host/launchRunProcess.ts";
import { startRunProcesses, type RunProcessesOptions } from "./runs/host/runProcesses.ts";
import { contextOfRuns } from "./runs/contextParts.ts";
import { createMcpReader } from "./runs/mcpCalls.ts";
import { rememberPerFile } from "./runs/perFile.ts";
import { rememberTranscripts } from "./runs/transcriptPlaces.ts";
import { pruneTranscripts, readTranscript } from "./runs/transcripts.ts";
import { createMachineReader, type MachineReading } from "./machine/machineReading.ts";
import { DRAIN_STATUS_EVERY_MS, drainReport, removeDrainStatus, writeDrainStatus, type DrainReported } from "./service/drainStatus.ts";
import { stepTimes } from "./stepTimes.ts";
import { followMainCheckouts } from "./workspaces/mainCheckouts.ts";
import { watchPullRequests } from "./workspaces/prWatch.ts";
import { answerReleaseWatch } from "./workspaces/releaseWatch.ts";
import { answerRepoItems } from "./workspaces/repoItems.ts";
import { answerRepoPulls } from "./workspaces/repoPulls.ts";
import { extractReviewMaterial } from "./workspaces/reviewMaterial.ts";
import { readPullRequests } from "./workspaces/taskPrs.ts";
import { usableRepos } from "./workspaces/taskRepos.ts";

// As this loads, not in `startDaemon`: why `pier daemon run` refuses to start is in the service's log too.
timeLogLines(process.env.PIER_HOME || join(homedir(), ".pier"));

export interface DaemonOptions {
  /** Base URL of the Pier server. */
  readonly serverUrl: string;
  readonly runnerToken: string;
  /**
   * The token was in the environment this process was started with. The system shows that to every process of this user for as
   * long as this one runs, whatever is changed since, so no model is called here (`pier exec`).
   */
  readonly tokenFromEnvironment?: boolean;
  /** The daemon's state directory, normally `~/.pier`. */
  readonly pierHome: string;
  /** Absolute path of the built CLI, `packages/cli/dist/pier.js`. */
  readonly cliEntry: string;
  /** How each Run's own process is started (T-1138). Without `processEntry` (build.ts), as in tests, in this one. */
  readonly runProcess?: Pick<RunProcessesOptions, "processEntry" | "driverModule" | "orphanLimitMs" | "stopLimits">;
  readonly version: string;
  /** The full commit it was built from, reported to the server beside the version. */
  readonly buildSha?: string | undefined;
  /** How a runtime is loaded. Tests and the smoke check pass a scripted one. */
  readonly loadDriver?: (kind: RuntimeKind) => Promise<RuntimeDriver>;
  /** How an agent's memory is kept. Default: under git, exchanged with the server. */
  readonly openMemory?: RunSupervisorOptions["openMemory"];
  /** How long a session rests before it may be asked to tidy its agent's memory or shorten MEMORY.md. Default 10 seconds. */
  readonly memoryTidyRestMs?: number;
  /** How often an agent is asked to tidy its memory when it has changed; 0: never. Default one week. */
  readonly memoryTidyIntervalMs?: number;
  /** How long a Run may sit quiet after a turn before it is stopped. Default an hour; 0: never. */
  readonly idleLimitMs?: number;
  /** How often each Run's sign of life is reported, which renews its lease. Default 20 seconds. */
  readonly runHeartbeatMs?: number;
  /** Shortest gap between summary updates for one Run; rapid tool steps coalesce into the latest. Default 5 seconds. */
  readonly runActivityThrottleMs?: number;
  readonly killGraceMs?: number;
  readonly link?: Pick<ServerLinkOptions, "heartbeatMs" | "reconnectBaseMs" | "reconnectMaxMs">;
  /** Reads a Task's open and merged pull requests; tests give one that does not ask GitHub. */
  readonly readPrs?: typeof readPullRequests;
  /** Reads how the watched Tasks' pull requests stand; tests give one that does not ask GitHub. */
  readonly watchPrs?: typeof watchPullRequests;
  /** Extracts immutable git commit SHAs and static diffs for `pier task review`; tests may supply a scripted one. */
  readonly readReviewMaterial?: typeof extractReviewMaterial;
  /** Tests can script what the machine reports. */
  readonly readMachine?: (pierHome: string) => Promise<MachineReading>;
  /** How often the machine's memory and disk are reported while connected. Default `MACHINE_REPORT_INTERVAL_MS`. */
  readonly machineReportMs?: number;
  /** How often the runtimes are asked again what they offer while connected. Default `RUNTIME_MODELS_INTERVAL_MS`. */
  readonly runtimeModelsMs?: number;
  /** Tests: called models without a sandbox. */
  readonly execs?: ExecStandIns;
  /** How often the folders of the Claude accounts are looked at. Default `CLAUDE_ACCOUNTS_LOOK_MS`. */
  readonly claudeAccountsLookMs?: number;
}

export interface Daemon {
  /** Runs an earlier daemon left that this one could not take over: what was left of them was ended. */
  readonly recoveredRunIds: readonly string[];
  /** Whether the daemon has a connection to the server now. */
  readonly connected: boolean;
  /** The pause the server holds the runner in, which the daemon drains for; undefined while it takes work. */
  readonly pause: RunnerPauseDto | undefined;
  /** Whether the daemon, paused, has nothing running and nothing on its way (`service/drainStatus.ts`). */
  quiet(): boolean;
  /** Tells the server, leaves every Run running for the next daemon to take over, and disconnects. */
  close(): Promise<void>;
}

/**
 * The four counts every server reads, as daemons always sent them (a cache count not reported as 0, `input_new`
 * the rest), and the whole input with the counts not reported, for a server that tells the two apart.
 */
export function wireUsage(usage: RunUsage): TokenUsage {
  const unreported = CACHE_COUNTS.filter((count) => (count === "cache_read" ? usage.cacheRead : usage.cacheWrite) === null);
  const cacheRead = usage.cacheRead ?? 0;
  const cacheWrite = usage.cacheWrite ?? 0;
  return {
    input_new: Math.max(0, usage.input - cacheRead - cacheWrite),
    cache_read: cacheRead,
    cache_write: cacheWrite,
    output: usage.output,
    input: usage.input,
    ...(unreported.length === 0 ? {} : { unreported }),
  };
}

/** The largest parts first, as many as a frame takes; the rest is reported in the total alone. */
const wireUsageByModel = (parts: readonly ModelUsage[] | undefined): { by_model?: ModelUsageDto[] } =>
  parts === undefined || parts.length === 0
    ? {}
    : {
        by_model: parts
          .toSorted((a, b) => b.usage.input + b.usage.output - (a.usage.input + a.usage.output))
          .slice(0, MODEL_USAGE_LIMIT)
          .map((part) => ({ model: part.model.slice(0, 200), usage: wireUsage(part.usage) })),
      };

const wireModel = (model: string | undefined): { model?: string } => (model === undefined || model === "" ? {} : { model: model.slice(0, 200) });

export async function startDaemon(options: DaemonOptions): Promise<Daemon> {
  const heartbeatMs = options.runHeartbeatMs ?? 20_000;
  const activityThrottleMs = options.runActivityThrottleMs ?? 5_000;
  interface ReportedRun {
    reportedLeaseAt: number;
    reportedSummary: string | null | undefined;
    lastSummarySentAt: number;
    sentSinceHeartbeat: boolean;
    /** When the Run was last reported at rest: since its last turn, and on the open connection. */
    restSentAt?: number | undefined;
    throttleTimer?: NodeJS.Timeout | undefined;
  }
  /** What was last reported for each Run on the open connection, and any coalesced summary timer. */
  const loadDriver = options.loadDriver ?? ((kind: RuntimeKind) => loadRuntimeDriver(kind, options.pierHome));
  const reportedRuns = new Map<string, ReportedRun>();
  /** How often the server connected to wants to hear of a Run at rest; undefined until it says: at every heartbeat. */
  let idleReportMs: number | undefined;
  const clearThrottle = (state: ReportedRun | undefined): void => {
    if (state?.throttleTimer !== undefined) {
      clearTimeout(state.throttleTimer);
      state.throttleTimer = undefined;
    }
  };
  const stateOf = (runId: string): ReportedRun => {
    let state = reportedRuns.get(runId);
    if (state === undefined) {
      state = { reportedLeaseAt: 0, reportedSummary: undefined, lastSummarySentAt: 0, sentSinceHeartbeat: false };
      reportedRuns.set(runId, state);
    }
    return state;
  };
  /** Frames for one Run are handled in the order they came; Runs do not wait for each other. */
  const workByRun = new Map<string, Promise<void>>();
  /** Runs whose `run:start` is not yet handled: named in `runner:ready` all the same, or the server ends them as lost. */
  const starting = new Set<string>();
  /** For each Run, the number of the last delivery of messages that reached this daemon. */
  const receivedThrough = new Map<string, number>();
  /** What the daemon has in hand outside any Run's frames: a paused runner is quiet only once these are done. */
  const inFlight = { sideQuestions: 0, limitResets: 0, settles: 0, accounts: 0 };
  const counted = async <T>(kind: keyof typeof inFlight, work: () => Promise<T>): Promise<T> => {
    inFlight[kind] += 1;
    try {
      return await work();
    } finally {
      inFlight[kind] -= 1;
    }
  };
  /**
   * Set while the server holds the runner paused: no work comes, and the daemon begins none of its own, such as
   * tidying memory, so that it comes to rest and `pier daemon upgrade` can stop it. Its standing is written to
   * `runner/drain.json` for that command (service/drainStatus.ts). Neither pause stops a Run: each runs in a process
   * of its own, which the next daemon takes over (T-1138).
   */
  // `reported`: the last `runner:drain` sent on this connection (service/drainStatus.ts).
  let drain: { readonly pause: RunnerPauseDto; readonly timer: NodeJS.Timeout; reported?: DrainReported | undefined } | undefined;
  let statusWrites: Promise<void> = Promise.resolve();
  const ownStartMark = startMarkOf(process.pid);

  let linked = false;
  const wakeReports = createWakeReports({ connected: () => linked && link.connected, send: (frame) => link.send(frame), owed: () => background.owed(), taken: (ids) => background.taken(ids) });
  const steps = stepTimes();
  // A change is sent as it happens; a connection that missed one gets the whole list with runner:ready.
  const background = await startBackgroundProcesses({
    pierHome: options.pierHome,
    // Before the link exists there is nobody to tell; runner:ready carries the list.
    onChange: (processes, ended) => {
      if (linked) link.send({ type: "bg:snapshot", processes, ended });
      wakeReports.send();
    },
    grantWake: (runId) => wakeReports.grant(runId),
    ...(options.killGraceMs === undefined ? {} : { graceMs: options.killGraceMs }),
  });
  steps.done("background processes");

  const debugLog = new DebugLog();
  const versions = pierVersions({
    serverUrl: options.serverUrl,
    runnerToken: options.runnerToken,
    daemon: { version: options.version, sha: options.buildSha },
  });
  const gates = loginGates();
  const gateOf = (runtime: string): LoginGate | undefined => gates.get(runtime);
  // Signing a runtime in by a code, also what became of one an earlier daemon left (runtimeLogins.ts).
  const outbox = await openOutbox(join(options.pierHome, "outbox.json"), options.runnerToken);
  const leftReports = leftToSend(outbox);
  const logins = await createRuntimeLogins({
    pierHome: options.pierHome, runner: runnerDigest(options.runnerToken),
    gateOf, settled: (runtime) => resetsByRuntime.get(runtime) ?? Promise.resolve(),
    signIn: async (runtime) => (isRuntimeKind(runtime) ? (await loadDriver(runtime)).signIn : undefined),
    reported: (loginId) => leftReports.has(loginReportName(loginId)),
    send: (frame, ended) => link.send(frame, ended ? { keep: true, repeatAs: loginReportName(frame.login_id) } : undefined),
    kept: () => link.flushed(),
    finishing: (work) => counted("accounts", work),
    onEnded(runtime) {
      usageReads.forget(runtime);
      runtimeModels.again();
    },
  });
  steps.done("sign-ins");
  // Before the link exists, a Run taken over from an earlier daemon may report: held until there is one to send by.
  const early: [string, RunEvent][] = [];
  const linkMade = Promise.withResolvers<void>();
  const supervisor = await startRunProcesses({
    background,
    loginOf: gateOf, loginUnsettled: logins.unsettled,
    version: options.version,
    buildSha: options.buildSha,
    debugLog,
    ...options.runProcess, ...(options.runProcess?.processEntry === undefined ? { launch: runInThisProcess(options.loadDriver) } : {}),
    versions,
    persisted: () => linkMade.promise.then(() => link.flushed()),
    serverUrl: options.serverUrl,
    runnerToken: options.runnerToken,
    pierHome: options.pierHome,
    cliEntry: options.cliEntry,
    onEvent: report,
    onActivityChanged: scheduleActivityReport,
    ...(options.loadDriver === undefined ? {} : { loadDriver: options.loadDriver }),
    ...(options.openMemory === undefined ? {} : { openMemory: options.openMemory }),
    ...(options.killGraceMs === undefined ? {} : { killGraceMs: options.killGraceMs }),
    ...(options.memoryTidyRestMs === undefined ? {} : { memoryTidyRestMs: options.memoryTidyRestMs }),
    ...(options.memoryTidyIntervalMs === undefined ? {} : { memoryTidyIntervalMs: options.memoryTidyIntervalMs }),
    ...(options.idleLimitMs === undefined ? {} : { idleLimitMs: options.idleLimitMs }),
  });
  steps.done(`${supervisor.activity().length} Runs taken over`);
  // Before the server can give a Run taken over more to do: one still on an account signed out since must know.
  await logins.tookOver();
  steps.done("Runs told of sign-ins");
  console.info(`The start took ${steps.all()}.`);
  // Nothing waits for it: a first look at thousands of files can take a busy disk half a minute (T-2376).
  void pruneTranscripts(options.pierHome);
  /** The main checkouts Runs here may not change, moved on to their remote's default branch (T-1258). */
  const mainCheckouts = followMainCheckouts({ pierHome: options.pierHome });
  // Only where Runs have processes of their own, which are what is put in a sandbox: not in tests.
  const sandboxCheck = options.runProcess?.processEntry === undefined ? undefined : checkSandboxOnce({ pierHome: options.pierHome, onOpen: () => debugLog.recordSandboxOpen() });

  /** What the runs of reviews and of called models have in common. */
  const answering = {
    pierHome: options.pierHome, loginOf: gateOf, loadDriver, wireUsage,
    send(...[frame, sendOptions]: Parameters<typeof link.send>) {
      if (frame.type === "panel:answer" && frame.error_class === CLAUDE_ACCOUNT_CHANGED) runtimeModels.again();
      link.send(frame, sendOptions);
    },
    connected: () => linked && link.connected,
    activityThrottleMs,
    ...(options.killGraceMs === undefined ? {} : { killGraceMs: options.killGraceMs }),
  };
  const execs = await startDaemonExecs({
    ...answering, wireUsageByModel, serverUrl: options.serverUrl, runnerToken: options.runnerToken,
    persisted: () => link.flushed(), answered: leftAnswers(outbox), changed: () => runtimeModels.again(), processEntry: options.runProcess?.processEntry, standIns: options.execs,
    tokenFromEnvironment: options.tokenFromEnvironment,
  });
  const panels = createPanelRunner({
    ...answering,
    onCountChanged: () => {
      if (drain !== undefined) writeStanding();
    },
  });

  const link = connectToServer({
    serverUrl: options.serverUrl,
    runnerToken: options.runnerToken,
    ready: () => {
      const activities = supervisor.activity();
      const runIds = [...new Set([...activities.map((run) => run.runId), ...starting])];
      const panelRunIds = [...panels.activeIds(), ...execs.activeIds()];
      const now = Date.now();
      const runActivities: Record<string, RunActivityReport> = {};
      idleReportMs = undefined;
      for (const run of activities) {
        const state = stateOf(run.runId);
        clearThrottle(state);
        state.sentSinceHeartbeat = false;
        state.restSentAt = undefined;
        if (run.atWork && (run.summary !== null || run.lastRuntimeEventAt !== null)) {
          runActivities[run.runId] = {
            summary: run.summary,
            last_activity_at: run.lastRuntimeEventAt === null ? null : new Date(run.lastRuntimeEventAt).toISOString(),
          };
          state.reportedSummary = run.summary;
          state.lastSummarySentAt = now;
        } else {
          state.reportedSummary = null;
        }
      }
      return {
        type: "runner:ready",
        runner_version: options.version,
        default_idle_stop_minutes: (options.idleLimitMs ?? IDLE_LIMIT_MS) / 60_000,
        active_run_ids: runIds,
        active_panel_run_ids: panelRunIds,
        // A delivery the server sent as the connection went never arrives: what a Run's process or this daemon has.
        received_through: Object.fromEntries(runIds.map((runId) => [runId, Math.max(receivedThrough.get(runId) ?? 0, supervisor.receivedThrough(runId))])),
        background: background.list(),
        background_ended: background.ended(),
        ...(Object.keys(runActivities).length === 0 ? {} : { run_activities: runActivities }),
        features: [TASK_PRS_FEATURE, TASK_PR_WATCH_FEATURE, RUN_CONTEXT_FEATURE, RUN_MCP_FEATURE, FRESH_SESSION_FEATURE, STEER_FEATURE, RUNTIME_LOGIN_FEATURE, LIMIT_RESET_FEATURE, PANEL_RUN_FEATURE, RELEASE_WATCH_FEATURE, REPO_PULLS_FEATURE, REPO_ITEMS_FEATURE, CLAUDE_ACCOUNTS_FEATURE, CLAUDE_HANDOVER_FEATURE, AWAY_RUNS_FEATURE, EXEC_FEATURE],
        protocols: RUNNER_PROTOCOLS,
        ...(options.buildSha === undefined ? {} : { build_sha: options.buildSha }),
      };
    },
    onFrame: handle,
    outbox,
    ...options.link,
  });
  linked = true;
  linkMade.resolve();
  // Sent before the first announcement: the server reads what the Runs did before it is told which are here.
  for (const [runId, event] of early.splice(0)) report(runId, event);
  void logins.linked();

  function sendRunEvent(
    run: {
      readonly runId: string;
      readonly atWork: boolean;
      readonly lastActivityAt: number;
      readonly summary: string | null;
      readonly lastRuntimeEventAt: number | null;
    },
    source: "summary" | "heartbeat",
    now: number,
  ): void {
    if (!linked || !link.connected) return;
    const state = stateOf(run.runId);
    clearThrottle(state);
    state.reportedLeaseAt = run.lastActivityAt;
    state.sentSinceHeartbeat = source === "summary";
    state.restSentAt = run.atWork ? undefined : now;
    if (run.atWork) {
      state.reportedSummary = run.summary;
      state.lastSummarySentAt = now;
      const frame: RunEventFrame = {
        type: "run:event",
        run_id: run.runId,
        summary: run.summary,
        last_activity_at: run.lastRuntimeEventAt === null ? null : new Date(run.lastRuntimeEventAt).toISOString(),
      };
      link.send(frame);
    } else {
      state.reportedSummary = null;
      link.send({ type: "run:event", run_id: run.runId });
    }
  }

  function scheduleActivityReport(runId: string): void {
    if (!linked || !link.connected) return;
    const current = supervisor.activity().find((run) => run.runId === runId);
    const state = stateOf(runId);
    if (current === undefined || !current.atWork) {
      clearThrottle(state);
      return;
    }
    if (current.summary === state.reportedSummary) {
      clearThrottle(state);
      return;
    }
    const now = Date.now();
    const waitMs = activityThrottleMs - (now - state.lastSummarySentAt);
    if (waitMs <= 0) {
      sendRunEvent(current, "summary", now);
      return;
    }
    if (state.throttleTimer !== undefined) return;
    state.throttleTimer = setTimeout(() => {
      state.throttleTimer = undefined;
      const latest = supervisor.activity().find((run) => run.runId === runId);
      if (latest !== undefined && latest.atWork && latest.summary !== state.reportedSummary) {
        sendRunEvent(latest, "summary", Date.now());
      }
    }, waitMs);
    state.throttleTimer.unref();
  }

  /** What each runtime here offers: asked on each connection and every `runtimeModelsMs` (`runtimeModels.ts`). */
  const claudeAccounts = followClaudeAccounts({ pierHome: options.pierHome, loadDriver, fitted, listTimeoutMs: LIST_MODELS_TIMEOUT_MS, changed: () => runtimeModels.again(), lookMs: options.claudeAccountsLookMs });
  const listModels = runtimeModelsLister(loadDriver, options.pierHome, LIST_MODELS_TIMEOUT_MS, claudeAccounts.report);
  const runtimeModels = reportRuntimeModels({
    list: () => listModels().then(execs.offered),
    connected: () => linked && link.connected,
    send: (frame) => link.send(frame),
    everyMs: options.runtimeModelsMs ?? RUNTIME_MODELS_INTERVAL_MS,
  });

  const readMachine = options.readMachine ?? createMachineReader();
  let readingMachine = false;
  function sendMachine(): void {
    if (readingMachine || !linked || !link.connected) return;
    readingMachine = true;
    Promise.all([readMachine(options.pierHome), usableRepos(options.pierHome)])
      .then(([reading, repositories]) => {
        if (link.connected) link.send({ type: "runner:machine", ...reading, repositories });
      })
      .catch((error: unknown) => console.error("Reading the machine's memory, disk and repositories failed:", error))
      .finally(() => {
        readingMachine = false;
      });
  }
  const machineReport = setInterval(sendMachine, options.machineReportMs ?? MACHINE_REPORT_INTERVAL_MS);
  machineReport.unref();

  function report(runId: string, event: RunEvent): void {
    if (!linked) return void early.push([runId, event]);
    switch (event.kind) {
      case "turn_began":
        // Kept and sent again like the turn's end, so that the server hears of the two in the order they happened.
        link.send({ type: "run:turn_start", run_id: runId, turn_seq: event.turnSeq }, { keep: true, repeatAs: `turn_start ${runId}` });
        break;
      case "turn_ended": {
        const state = reportedRuns.get(runId);
        clearThrottle(state);
        if (state !== undefined) Object.assign(state, { reportedSummary: null, restSentAt: undefined } satisfies Partial<ReportedRun>);
        const { outcome } = event;
        if (outcome.kind === "failed") debugLog.record(runId, outcome.failure);
        link.send(
          {
            type: "run:turn_end",
            run_id: runId,
            outcome: outcome.kind === "completed" ? "ok" : outcome.kind === "failed" ? "error" : "aborted",
            ...(outcome.kind === "failed"
              ? {
                  error_class: outcome.failure,
                  reason: outcome.reason.slice(0, 2_000),
                  ...(outcome.resetsAt === undefined ? {} : { resets_at: outcome.resetsAt }),
                  ...(outcome.limitType === undefined ? {} : { limit_type: outcome.limitType.slice(0, 100) }),
                }
              : {}),
            runtime_session_id: event.sessionId,
            usage: wireUsage(event.usage),
            ...wireUsageByModel(event.usageByModel),
            ...wireModel(event.model),
            delivered_through: event.deliveredThrough,
            ...(event.turnSeq === undefined ? {} : { turn_seq: event.turnSeq }),
            context_tokens: event.contextTokens,
            ended_at: new Date(event.endedAt).toISOString(),
            ...(event.accountSwitched === true ? { account_switched: true } : {}),
            ...(event.steered === undefined ? {} : { steered: event.steered.slice(0, STEERS_PER_END) }),
            ...(event.steering === undefined ? {} : { steering: event.steering.slice(0, STEERS_PER_END) }),
          },
          // An end that names steers is kept apart: the next turn's must not take its place before the server has it.
          { keep: true, repeatAs: event.steered === undefined && event.steering === undefined ? `turn_end ${runId}` : `turn_end ${runId} ${event.turnSeq ?? event.endedAt}` },
        );
        break;
      }
      case "start_failed": {
        debugLog.record(runId, event.code);
        if (event.code === CLAUDE_ACCOUNT_CHANGED) runtimeModels.again();
        const state = reportedRuns.get(runId);
        clearThrottle(state);
        if (state !== undefined) state.reportedSummary = null;
        link.send(
          {
            type: "run:turn_end",
            run_id: runId,
            outcome: "error",
            error_class: event.code,
            reason: event.reason.slice(0, 2_000),
            usage: wireUsage(event.usage),
            ...wireUsageByModel(event.usageByModel),
            ...wireModel(event.model),
          },
          { keep: true, repeatAs: `turn_end ${runId}` },
        );
        break;
      }
      case "given":
        // Not kept for the next connection: a receipt is made up for when the turn ends, and a turn stopped without it
        // has its agent given the messages once more.
        link.send({
          type: "run:received",
          run_id: runId,
          message_ids: event.messageIds,
          ...(event.deliverySeq === undefined ? {} : { delivery_seq: event.deliverySeq }),
        });
        break;
      case "stopped":
        clearThrottle(reportedRuns.get(runId));
        reportedRuns.delete(runId);
        receivedThrough.delete(runId);
        link.send(
          {
            type: "run:stopped",
            run_id: runId,
            reason: event.reason,
            usage: wireUsage(event.usage),
            ...wireUsageByModel(event.usageByModel),
            ...wireModel(event.model),
          },
          { keep: true, repeatAs: `stopped ${runId}` },
        );
        break;
    }
  }

  /** Does `work` after what came before for the Run; `failure` is the code `pier debug report` shows if it fails. */
  function inRunOrder(runId: string, work: () => Promise<void>, failure: "start_failed" | "delivery_failed" | "stop_failed"): void {
    const done = (workByRun.get(runId) ?? Promise.resolve()).then(work).catch((error: unknown) => {
      debugLog.record(runId, failure);
      console.error(`Run ${runId}: handling a frame from the server failed.`, error);
    });
    workByRun.set(runId, done);
    void done.then(() => {
      if (workByRun.get(runId) === done) workByRun.delete(runId);
    });
  }

  /** Stops a Run after what came before for it, which may never end: its limit, and its Task's wait for it, begin now. */
  function stopInRunOrder(runId: string, reason: StopReason): void {
    supervisor.stopAsked(runId);
    inRunOrder(runId, () => supervisor.stop(runId, reason), "stop_failed");
  }

  async function start(frame: RunStartFrame): Promise<void> {
    const refuse = (errorClass: string, reason: string): void =>
      link.send(
        {
          type: "run:turn_end",
          run_id: frame.run_id,
          outcome: "error",
          error_class: errorClass,
          reason,
          usage: { input_new: 0, cache_read: 0, cache_write: 0, output: 0 },
        },
        { keep: true, repeatAs: `turn_end ${frame.run_id}` },
      );

    if (!isRuntimeKind(frame.runtime)) {
      return refuse("unsupported_runtime", `This daemon runs ${RUNTIME_LIST}, not "${frame.runtime}".`);
    }
    try {
      // The agent's own directory: where it keeps its MEMORY.md, and works unless a Task's session starts in a worktree.
      const agentDir = join(options.pierHome, "agents", frame.agent_handle);
      await mkdir(agentDir, { recursive: true, mode: 0o700 });
      await supervisor.start({
        runId: frame.run_id,
        runtime: frame.runtime,
        handle: frame.agent_handle, ...(frame.current_handle === undefined ? {} : { currentHandle: frame.current_handle }),
        agentDir,
        ...(frame.idle_stop_minutes === undefined ? {} : { idleLimitMs: frame.idle_stop_minutes * 60_000 }),
        ...(frame.model === undefined ? {} : { model: frame.model }),
        ...(frame.effort === undefined ? {} : { effort: frame.effort }),
        ...(frame.resume === undefined ? {} : { resume: frame.resume }),
        ...(frame.task_ref === undefined ? {} : { taskRef: frame.task_ref }),
        ...(frame.repo === undefined ? {} : { repo: frame.repo }),
        ...(frame.claude_account === undefined ? {} : { account: frame.claude_account }),
        ...(frame.resume_account === undefined ? {} : { resumeAccount: frame.resume_account }),
        ...(frame.away === undefined ? {} : { away: frame.away }),
      });
    } catch (error) {
      refuse("start_failed", error instanceof Error ? error.message : String(error));
    }
  }

  async function deliver(frame: RunDeliverFrame): Promise<void> {
    const result = await supervisor.deliver(
      frame.run_id,
      {
        text: frame.text,
        urgent: frame.urgent,
        ...(frame.delivery_seq === undefined ? {} : { deliverySeq: frame.delivery_seq }),
        ...(frame.guide === undefined ? {} : { guide: frame.guide }),
        ...(frame.fresh_session === true ? { freshSession: true } : {}),
      },
      frame.seen,
    );
    if (result === "closed") {
      receivedThrough.delete(frame.run_id);
      link.send({ type: "run:stopped", run_id: frame.run_id, reason: "unknown" }, { keep: true, repeatAs: `stopped ${frame.run_id}` });
    } else if (result === "refused" && frame.mode === "inline") {
      // The server counts these messages as given to the turn. They were not, so the Run must not go on as if they were.
      await supervisor.stop(frame.run_id, "failed");
    }
  }

  /** Into the turn running now, or nowhere: the server lists a refused one again with a later delivery (T-1462). */
  async function steer({ run_id: runId, text, steer_id: steerId }: RunDeliverFrame): Promise<void> {
    if (steerId === undefined) return;
    const result = await supervisor.steer(runId, text, steerId);
    if (result === "closed") link.send({ type: "run:stopped", run_id: runId, reason: "unknown" }, { keep: true, repeatAs: `stopped ${runId}` });
    else if (result === "refused") link.send({ type: "run:steer_refused", run_id: runId, steer_id: steerId }, { keep: true });
  }

  async function settle(frame: WorkspaceSettleFrame): Promise<void> {
    const settled = await mainCheckouts.settling(frame.path, () => supervisor.settleWorkspace({ taskRef: frame.task_ref, repoPath: frame.repo_path, path: frame.path }));
    // Nothing is said while the Task is at work here: the server asks again once it is closed and at rest.
    if (settled === undefined) return;
    link.send({ type: "workspace:settled", task_ref: frame.task_ref, path: frame.path, ...settled }, { keep: true });
  }

  /** Answers with what this machine kept of the Run, and how full its context is (T-1174); an unreadable transcript as empty, so no one waits. */
  const transcripts = rememberTranscripts();
  async function sendLogs(frame: RunLogsRequestFrame): Promise<void> {
    const found = await readTranscript(options.pierHome, frame.run_id, frame.after, transcripts).catch((error: unknown) => {
      console.error(`Reading the transcript of Run ${frame.run_id} failed:`, error);
      return { first: 0, entries: [], total: 0 };
    });
    link.send({ type: "run:logs", request_id: frame.request_id, ...found, context: supervisor.context(frame.run_id) });
  }

  /** What the Runs' transcripts record, by part (T-586); one this machine cannot read is left out, so no one waits. */
  const contexts = rememberPerFile<RunContextPartsDto | undefined>();
  async function sendContext(frame: RunContextRequestFrame): Promise<void> {
    const runs = await contextOfRuns(options.pierHome, frame.run_ids, contexts).catch((error: unknown) => {
      console.error("Adding up transcripts failed:", error);
      return [];
    });
    link.send({ type: "run:context", request_id: frame.request_id, runs });
  }

  /** Which MCP tools the Runs' transcripts record calls of (T-603); one this machine cannot read is left out. */
  const mcpReader = createMcpReader(options.pierHome);
  async function sendMcp(frame: RunMcpRequestFrame): Promise<void> {
    const runs = await mcpReader.read(frame.run_ids);
    link.send({ type: "run:mcp", request_id: frame.request_id, runs });
  }

  /** Which of a Task's pull requests are still open, and which merged, read from GitHub with this machine's `gh` (T-39, T-108). */
  async function sendOpenPrs(frame: TaskPrsRequestFrame): Promise<void> {
    const found = await (options.readPrs ?? readPullRequests)(frame).catch((error: unknown) => ({
      open_prs: [],
      error: error instanceof Error ? error.message.slice(0, 2_000) : String(error).slice(0, 2_000),
    }));
    link.send({ type: "task:prs", request_id: frame.request_id, ...found });
  }

  /** How the pull requests of the Tasks asked about stand now (T-209); a fault answers every Task with it, so no one waits. */
  async function sendPrWatch(frame: TaskPrWatchRequestFrame): Promise<void> {
    const tasks = await (options.watchPrs ?? watchPullRequests)(frame).catch((error: unknown) => {
      const said = error instanceof Error ? error.message.slice(0, 2_000) : String(error).slice(0, 2_000);
      return frame.tasks.map((task) => ({ task_ref: task.task_ref, prs: [], error: said }));
    });
    link.send({ type: "task:pr_watch", request_id: frame.request_id, tasks });
  }

  async function sendReviewMaterial(frame: TaskReviewMaterialRequestFrame): Promise<void> {
    const result = await (options.readReviewMaterial ?? extractReviewMaterial)(frame).catch((error: unknown) => ({
      outcome: "invalid_repo" as const,
      reason: (error instanceof Error ? error.message : String(error)).slice(0, 2_000),
    }));
    link.send({ type: "task:review_material", request_id: frame.request_id, ...result });
  }

  /**
   * Answers a side question. Sent again on each later connection until the server has it, as a turn's end is:
   * what the question spent counts even when the connection dropped as it was sent, and nobody waits any more.
   */
  async function answerSideQuestion(frame: RunSideQuestionFrame): Promise<void> {
    const result = await supervisor.askSideQuestion(frame.run_id, frame.question).catch((error: unknown) => ({
      outcome: "failed" as const,
      reason: error instanceof Error ? error.message : String(error),
      usage: null,
    }));
    const { usage, ...answer } = result;
    link.send(
      {
        type: "run:side_answer",
        request_id: frame.request_id,
        ...(answer.outcome === "answered" ? answer : { outcome: answer.outcome, reason: answer.reason.slice(0, 2_000) }),
        ...(usage === null ? {} : { usage: wireUsage(usage) }),
      },
      { keep: true, repeatAs: `side_answer ${frame.request_id}`, keepUntil: Date.now() + SIDE_ANSWER_KEPT_MS },
    );
  }

  const usageReads = createUsageReads({ pierHome: options.pierHome, loadDriver, send: (frame) => link.send(frame) });

  /** Resets of one runtime are spent one at a time. */
  const resetsByRuntime = new Map<string, Promise<void>>();
  /**
   * Spends a limit reset, as the server asked for its owner. The answer is sent again on each later connection
   * until the server has it, as a turn's end is: a reset may have been spent, and the server must learn so.
   */
  function spendReset(frame: RuntimeLimitResetFrame): void {
    const answer = (outcome: "unsupported" | "unknown" | "not_attempted", reason: string): void =>
      link.send(
        { type: "runtime:limit_reset_result", request_id: frame.request_id, runtime: frame.runtime, outcome, reason: reason.slice(0, 500) },
        { keep: true, repeatAs: `limit_reset ${frame.request_id}` },
      );
    const work = async (): Promise<void> => {
      if (!isRuntimeKind(frame.runtime)) return answer("unsupported", `This daemon runs ${RUNTIME_LIST}, not "${frame.runtime}".`);
      // Which account it would be spent on is not known until the sign-in is over (runtimeLogins.ts).
      if (logins.underWay(frame.runtime)) return answer("not_attempted", "This computer is being signed in to an account now. Nothing was spent; finish or cancel that first.");
      const driver = await loadDriver(frame.runtime);
      if (driver.redeemLimitReset === undefined) return answer("unsupported", "Pier does not spend this runtime's limit resets.");
      const result = await driver.redeemLimitReset({
        idempotencyKey: frame.idempotency_key,
        ...(frame.reset_id === undefined ? {} : { resetId: frame.reset_id }),
        timeoutMs: RUNTIME_USAGE_TIMING.resetTimeoutMs,
      });
      // A read under way began before the reset: the next request reads anew.
      usageReads.forget(frame.runtime);
      link.send(
        {
          type: "runtime:limit_reset_result",
          request_id: frame.request_id,
          runtime: frame.runtime,
          outcome: result.outcome,
          ...(result.reason === undefined ? {} : { reason: result.reason.slice(0, 500) }),
        },
        { keep: true, repeatAs: `limit_reset ${frame.request_id}` },
      );
    };
    inFlight.limitResets += 1;
    const done = (resetsByRuntime.get(frame.runtime) ?? Promise.resolve())
      .then(work)
      .catch((error: unknown) => answer("unknown", error instanceof Error ? error.message : String(error)))
      .finally(() => {
        inFlight.limitResets -= 1;
      });
    resetsByRuntime.set(frame.runtime, done);
    void done.then(() => {
      if (resetsByRuntime.get(frame.runtime) === done) resetsByRuntime.delete(frame.runtime);
    });
  }

  /** What keeps the daemon from being quiet: what it has in hand, and under an owner's pause its busy Runs, named only then (T-1138). */
  function standing() {
    const busy = drain?.pause.by === "upgrade" ? [] : supervisor.busy();
    const inHand =
      workByRun.size > 0 ||
      panels.count() > 0 || execs.preparing() ||
      inFlight.sideQuestions > 0 ||
      inFlight.limitResets > 0 ||
      inFlight.settles > 0 ||
      inFlight.accounts > 0;
    return { busy, quiet: !inHand && busy.length === 0 };
  }

  function writeStanding(): void {
    const pause = drain?.pause;
    statusWrites = statusWrites
      .then(async () => {
        if (pause === undefined || drain?.pause !== pause) return;
        const { busy, quiet } = standing();
        const drainFrame = link.connected ? drainReport(drain, busy, quiet, Date.now()) : undefined;
        if (drainFrame !== undefined) link.send(drainFrame);
        await writeDrainStatus(options.pierHome, {
          pause_id: pause.id,
          pid: process.pid,
          start_mark: (await ownStartMark) ?? null,
          written_at: Date.now(),
          quiet,
          keeps_runs: true,
          busy: busy.map((run) => ({ run_id: run.runId, agent: run.handle, task: run.taskRef ?? null, why: run.why })),
          in_flight: { frames: workByRun.size, side_questions: inFlight.sideQuestions, limit_resets: inFlight.limitResets, settles: inFlight.settles, accounts: inFlight.accounts },
        });
      })
      .catch((error: unknown) => console.error("Writing how the daemon stands while it drains failed.", error));
  }

  /** The server paused the runner: everything it gave was sent before this, and nothing more comes until it is resumed. */
  function paused(pause: RunnerPauseDto): void {
    if (drain?.pause.id === pause.id) return;
    if (drain !== undefined) clearInterval(drain.timer);
    console.info(`The server paused this runner (${pause.reason || pause.id}): finishing what is running, beginning nothing new.`);
    supervisor.setDraining(true);
    const timer = setInterval(writeStanding, DRAIN_STATUS_EVERY_MS);
    timer.unref();
    drain = { pause, timer };
    writeStanding();
  }

  function resumed(): void {
    if (drain === undefined) return;
    console.info("The server resumed this runner: it takes work again.");
    clearInterval(drain.timer);
    drain = undefined;
    supervisor.setDraining(false);
    statusWrites = statusWrites.then(() => removeDrainStatus(options.pierHome)).catch(() => {});
  }

  function handle(frame: ServerFrame): void {
    switch (frame.type) {
      case "runner:welcome": {
        // A deployment always drops the connection: what the server runs is asked again on each one.
        versions.refresh();
        idleReportMs = frame.idle_report_ms;
        supervisor.welcomed();
        wakeReports.send({ again: true });
        // Says on each connection whether the runner is paused: a pause lifted while the daemon was away is over.
        // A new connection is told how the daemon drains again.
        if (drain !== undefined) drain.reported = undefined;
        if (frame.pause === undefined) resumed();
        else paused(frame.pause);
        runtimeModels.welcomed();
        logins.welcomed();
        sendMachine();
        const live = new Set(frame.live_run_ids);
        // Also a Run with a frame still being handled: one that is being started is not yet among the running ones.
        const here = new Set([...supervisor.activity().map((run) => run.runId), ...workByRun.keys()]);
        for (const runId of here) {
          if (!live.has(runId)) stopInRunOrder(runId, "fenced");
        }
        panels.reconcileWelcome(frame.live_panel_run_ids);
        execs.reconcileWelcome(frame.live_panel_run_ids);
        break;
      }
      case "runner:paused":
        paused(frame.pause);
        break;
      case "runner:resumed":
        resumed();
        break;
      case "run:start":
        debugLog.noteRun(frame.run_id, { handle: frame.agent_handle, runtime: frame.runtime });
        starting.add(frame.run_id);
        inRunOrder(frame.run_id, () => start(frame).finally(() => starting.delete(frame.run_id)), "start_failed");
        break;
      case "run:deliver":
        if (frame.mode === "steer") {
          inRunOrder(frame.run_id, () => steer(frame), "delivery_failed");
          break;
        }
        if (frame.delivery_seq !== undefined) {
          receivedThrough.set(frame.run_id, Math.max(receivedThrough.get(frame.run_id) ?? 0, frame.delivery_seq));
        }
        inRunOrder(frame.run_id, () => deliver(frame), "delivery_failed");
        break;
      case "run:stop":
        if (frame.when_quiet === true) inRunOrder(frame.run_id, async () => supervisor.retire(frame.run_id), "stop_failed");
        else stopInRunOrder(frame.run_id, frame.reason === "ended" ? "fenced" : "requested");
        break;
      case "workspace:settle":
        counted("settles", () => settle(frame)).catch((error: unknown) => {
          console.error(`Settling the worktree of ${frame.task_ref} at ${frame.path} failed.`, error);
        });
        break;
      case "run:logs_request":
        void sendLogs(frame);
        break;
      case "run:context_request":
        void sendContext(frame);
        break;
      case "run:mcp_request":
        void sendMcp(frame);
        break;
      case "task:prs_request":
        void sendOpenPrs(frame);
        break;
      case "task:pr_watch_request":
        void sendPrWatch(frame);
        break;
      case "release:watch_request":
        void answerReleaseWatch(frame).then((answer) => link.send(answer));
        break;
      case "repo:pulls_request":
        void answerRepoPulls(frame).then((answer) => link.send(answer));
        break;
      case "repo:items_request":
        void answerRepoItems(frame).then((answer) => link.send(answer));
        break;
      case "task:review_material_request":
        void sendReviewMaterial(frame);
        break;
      case "panel:start":
        panels.start(frame);
        break;
      case "panel:stop":
        if (!execs.stop(frame.panel_run_id)) panels.stop(frame.panel_run_id);
        break;
      case "exec:code_request":
      case "exec:start":
        execs.handle(frame);
        break;
      case "run:side_question":
        void counted("sideQuestions", () => answerSideQuestion(frame));
        break;
      case "runtime:usage_request":
        void usageReads.answer(frame);
        break;
      case "runtime:limit_reset":
        spendReset(frame);
        break;
      case "runtime:login_request":
        void logins.request(frame);
        break;
      case "bg:stop":
        background.stop(frame.id).catch((error: unknown) => console.error(`Stopping background process ${frame.id} failed.`, error));
        break;
      case "bg:wake_answer":
      case "bg:wakes_taken":
        wakeReports.answered(frame);
        break;
      case "bg:output_request":
        void background.output(frame.id, frame.lines).then((output) => link.send({ type: "bg:output", request_id: frame.request_id, output }));
        break;
      case "ping":
      case "pong":
        break;
      default:
        frame satisfies never;
    }
  }

  // A Run between turns is alive as long as the daemon is. A Run at work is alive
  // only while its runtime keeps reporting, so that one stuck in a turn loses its lease;
  // when a summary update already went out recently, the two merge instead of sending twice.
  const heartbeat = setInterval(() => {
    const now = Date.now();
    for (const run of supervisor.activity()) {
      const state = stateOf(run.runId);
      if (run.atWork) {
        if (state.sentSinceHeartbeat) {
          state.sentSinceHeartbeat = false;
          continue;
        }
        if (run.lastActivityAt <= state.reportedLeaseAt && run.summary === state.reportedSummary) continue;
        sendRunEvent(run, "heartbeat", now);
      } else {
        state.sentSinceHeartbeat = false;
        if (idleReportMs !== undefined && state.restSentAt !== undefined && now - state.restSentAt < idleReportMs - heartbeatMs / 2) continue;
        sendRunEvent(run, "heartbeat", now);
      }
    }
  }, heartbeatMs);
  heartbeat.unref();

  let closing: Promise<void> | undefined;
  return {
    recoveredRunIds: supervisor.recoveredRunIds,
    get connected() {
      return link.connected;
    },
    get pause() {
      return drain?.pause;
    },
    quiet: () => standing().quiet,
    close() {
      closing ??= (async () => {
        clearInterval(heartbeat);
        clearInterval(machineReport);
        runtimeModels.close();
        claudeAccounts.close();
        wakeReports.close();
        if (drain !== undefined) clearInterval(drain.timer);
        drain = undefined;
        for (const state of reportedRuns.values()) clearThrottle(state);
        link.send({ type: "runner:draining" });
        await Promise.allSettled([...workByRun.values(), logins.close()]);
        // Until the link is closed, what the server sends still goes to the Runs, whose processes go on (T-1138).
        await link.close();
        await Promise.allSettled(workByRun.values());
        await Promise.all([panels.close(), execs.close()]);
        await supervisor.close();
        // After the last settle: a merge already begun is waited for, never cut off.
        await mainCheckouts.close();
        await sandboxCheck?.close();
        // Background processes outlive the daemon on purpose; the next one picks them up.
        await background.close();
        await statusWrites;
        await removeDrainStatus(options.pierHome);
      })();
      return closing;
    },
  };
}

