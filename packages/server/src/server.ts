/**
 * The server as one unit: the HTTP API and the web page, the daemon and browser
 * connections on the same port, and the orchestrator that decides which Runs exist. `main.ts` runs it
 * as a process; tests and the smoke check run it in theirs.
 */

import type { McpConnections } from "./mcp/connections.ts";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";

import { getRequestListener } from "@hono/node-server";

import { DAEMON_CONNECT_PATH, WEB_SOCKET_PATH } from "@pier/shared/protocol";

import { setDeployedCommit, startRequestCounts, timeRequests } from "./slowOperations.ts";
import type { MemoryRoot } from "./memory/sharedMemory.ts";
import { twoFactorKeyFile, type TwoFactorKey } from "./auth/twoFactorKey.ts";
import type { EmailSender } from "./email/sender.ts";
import { createDaemonHub } from "./daemon/daemonHub.ts";
import type { DbPool } from "./db/client.ts";
import type { FileStore } from "./attachments/store.ts";
import { recordRunnerMachine, recordRuntimeModels } from "./admin.ts";
import { databaseWebhookSecretStore, githubWebhookKeys } from "./github/webhookKeys.ts";
import { createBackgroundRegistry } from "./background/backgroundRegistry.ts";
import { createLiveReleases, hasTrackedRelease, loadRelease, type RuntimeRelease } from "./release.ts";
import type { RunnerPackage } from "./http/runnerPackage.ts";
import { startPeopleShadow } from "./obligations/peopleShadow.ts";
import { startPushDelivery } from "./push/delivery.ts";
import { createApp } from "./http/app.ts";
import { routeUpgrades, type UpgradeHandler } from "./http/upgrades.ts";
import { createOrchestrator, DEFAULT_ORCHESTRATOR_CONFIG, type Orchestrator, type OrchestratorConfig } from "./runs/orchestrator.ts";
import { createRunActivityRegistry } from "./runs/runActivity.ts";
import { createWaitingWakesRegistry } from "./runs/waitingWakes.ts";
import { createRunLogs } from "./runs/runLogs.ts";
import { createSideQuestions } from "./runs/sideQuestions.ts";
import { createPanels } from "./panels/service.ts";
import { createRuntimeAccounts, type RuntimeAccounts } from "./runs/runtimeAccounts.ts";
import { createRuntimeUsage } from "./runs/runtimeUsage.ts";
import { startReleaseAnnouncement } from "./tasks/announceRelease.ts";
import { publish, readDeployments, releaseRounds } from "./tasks/releaseWatch.ts";
import { eachInTurn, repoPullRounds } from "./tasks/repoPulls.ts";
import { startPrWatch } from "./tasks/prWatch.ts";
import { createTaskPrs } from "./tasks/taskPrs.ts";
import { DEFAULT_WAKE_LIMITS, type WakeLimits } from "./wakes/wakes.ts";
import { createWebHub } from "./web/webHub.ts";

export interface ServerOptions {
  readonly db: DbPool;
  readonly runnerPackage?: RunnerPackage | undefined;
  /** 0 picks a free port. */
  readonly port: number;
  readonly hostname: string;
  readonly orchestrator?: Partial<OrchestratorConfig>;
  /**
   * Compare what needs people on the record of who owes a response with what needs them by the inbox's rules, and log
   * how they differ (obligations/peopleShadow.ts, T-1254): `main.ts` sets it, tests do not.
   */
  readonly comparePeople?: boolean;
  /** How far ahead a wake may be set, and how many an agent may have still to come. How many hops is the orchestrator's `wakeDepthLimit` (four times that for changes to Tasks). */
  readonly wakes?: Partial<Pick<WakeLimits, "maxDelayMs" | "maxTaskDelayMs" | "maxPending">>;
  /** How often daemon and browser connections are pinged. */
  readonly heartbeatMs?: number;
  /** Directory of the built web page. Without it the server is the API alone. */
  readonly webRoot?: string | undefined;
  /** Local directory or shared repository checkout. Omit to disable memory. */
  readonly memoryRoot?: MemoryRoot | undefined;
  /** Sign-in and email link key. Embedded servers may supply a local key path instead. */
  readonly twoFactorKey?: TwoFactorKey;
  readonly twoFactorKeyPath?: string | undefined;
  readonly attachmentsRoot?: string | undefined;
  readonly attachmentStore?: FileStore | undefined;
  /** The remote MCP servers this server calls for agents. Without it there is none. */
  readonly mcp?: McpConnections | undefined;
  /** Bundled release metadata and changelog; defaults to `release/manifest.json` when present. */
  readonly release?: RuntimeRelease | undefined;
  /** How often daemons are asked how the Tasks' pull requests stand (T-209). Default `PR_WATCH_INTERVAL_MS`. */
  readonly prWatchIntervalMs?: number;
  /**
   * `PIER_GITHUB_WEBHOOK_SECRET`: GitHub's signed deliveries bring those questions forward (T-688). Without it, the
   * secret the owner made on the Manage page does (T-887); without either they are not taken.
   */
  readonly githubWebhookSecret?: string | undefined;
  /** How the server sends email (email/sender.ts). Without it, nothing that emails is offered. */
  readonly emailSender?: EmailSender | undefined;
}

export interface PierServer {
  /** `http://<host>:<port>`, as a client on this machine reaches it. */
  readonly url: string;
  readonly orchestrator: Orchestrator;
  /** From now on `/readyz` fails, so that no new work is routed here. */
  drain(): void;
  /**
   * Stops accepting requests and connections, and resolves when those in flight
   * are done. Runs are left as they are: their daemon reconnects to the next
   * server and reports them.
   */
  close(): Promise<void>;
}

/** What a primary of several adds to the server (ha/, T-849). A single server passes none. */
export interface PrimaryHooks {
  /** Whether frames may go to daemons now: this process is the primary, by its own clock. */
  readonly canSend: () => boolean;
  /** Before a request makes a daemon change its machine: the database still says this process is the primary. */
  readonly confirm: () => Promise<void>;
}

/** The server without its listening socket: what answers requests and connections, and the work behind them. */
export interface PierApp {
  readonly orchestrator: Orchestrator;
  /** Answers an HTTP request. */
  readonly listener: (request: IncomingMessage, response: ServerResponse) => void;
  /** The WebSocket upgrades it takes, by path. */
  readonly upgrades: Readonly<Record<string, UpgradeHandler>>;
  /** Starts the orchestrator and the background work: push delivery, release announcement. */
  start(): void;
  /** From now on `/readyz` fails. */
  drain(): void;
  /** Requests whose handler has not finished yet, however their connection fares. */
  inFlight(): number;
  /** Resolves true once no handler runs, or false when `timeoutMs` passes first. */
  whenIdle(timeoutMs: number): Promise<boolean>;
  /**
   * Ends what the server does on its own and its connections: background work, daemon and browser connections, the
   * orchestrator. Requests still in flight finish; Runs are left as they are, for the next server.
   */
  stopWork(): Promise<void>;
}

/** Wraps the methods named so that each first asks `confirm`. */
function confirmedBefore<T extends object>(service: T, methods: readonly (keyof T)[], confirm: (() => Promise<void>) | undefined): T {
  if (confirm === undefined) return service;
  const wrapped = { ...service };
  for (const method of methods) {
    const original = service[method];
    if (typeof original !== "function") continue;
    wrapped[method] = (async (...args: unknown[]) => {
      await confirm();
      return (original as (...a: unknown[]) => unknown).apply(service, args);
    }) as T[keyof T];
  }
  return wrapped;
}

export function createPierApp(options: Omit<ServerOptions, "port">, primary?: PrimaryHooks): PierApp {
  let draining = false;
  const release = options.release ?? loadRelease();
  setDeployedCommit(release?.build.commit);
  // What is live: this build, from its image, and other repositories' deployments, read with the PR watch (T-1305).
  const liveReleases = createLiveReleases(release);
  const heartbeat = options.heartbeatMs === undefined ? {} : { heartbeatMs: options.heartbeatMs };
  const browsers = createWebHub({ db: options.db, ...heartbeat });
  const daemons = createDaemonHub({
    db: options.db,
    ...(primary === undefined ? {} : { canSend: primary.canSend }),
    onFrame: (runnerId, frame) => {
      if (frame.type === "bg:snapshot") return background.reported(runnerId, frame.processes, frame.ended);
      if (frame.type === "bg:output") return background.answered(runnerId, frame);
      if (frame.type === "run:logs" || frame.type === "run:context" || frame.type === "run:mcp") return runLogs.answered(runnerId, frame);
      if (frame.type === "task:prs" || frame.type === "task:pr_watch" || frame.type === "release:watch" || frame.type === "repo:pulls") return taskPrs.answered(runnerId, frame);
      if (frame.type === "task:review_material") return panels.materialAnswered(runnerId, frame);
      if (frame.type === "panel:event") {
        panels.eventReported(runnerId, frame).catch((error: unknown) => {
          console.error(`Recording panel event ${frame.panel_run_id} from runner ${runnerId} failed:`, error);
        });
        return;
      }
      if (frame.type === "panel:answer") {
        panels.answered(runnerId, frame).catch((error: unknown) => {
          console.error(`Recording panel answer ${frame.panel_run_id} from runner ${runnerId} failed:`, error);
        });
        return;
      }
      if (frame.type === "run:side_answer") {
        sideQuestions.answered(runnerId, frame).catch((error: unknown) => {
          console.error(`Recording the side answer ${frame.request_id} of runner ${runnerId} failed:`, error);
        });
        return;
      }
      if (frame.type === "runtime:usage") return runtimeUsage.answered(runnerId, frame);
      if (frame.type === "runtime:limit_reset_result") return runtimeUsage.resetAnswered(runnerId, frame);
      if (frame.type === "runtime:account_result") return runtimeAccounts.answered(runnerId, frame);
      if (frame.type === "runner:models") {
        recordRuntimeModels(options.db, runnerId, frame.runtimes).catch((error: unknown) => {
          console.error(`Recording the models of runner ${runnerId} failed:`, error);
        });
        return;
      }
      if (frame.type === "runner:machine") {
        recordRunnerMachine(options.db, runnerId, frame).catch((error: unknown) => {
          console.error(`Recording the memory and disk of runner ${runnerId} failed:`, error);
        });
        return;
      }
      if (frame.type === "runner:ready") {
        sideQuestions.ready(runnerId);
        background.reported(runnerId, frame.background ?? [], frame.background_ended);
        taskPrs.ready(runnerId, frame.features);
        runtimeAccounts.ready(runnerId, frame.features);
        runLogs.ready(runnerId, frame.features);
        panels.ready(runnerId, frame.features, frame.active_panel_run_ids).catch((error: unknown) => {
          console.error(`Reconciling panels of runner ${runnerId} failed:`, error);
        });
      }
      orchestrator.handleFrame(runnerId, frame).catch((error: unknown) => {
        console.error(`Handling ${frame.type} from runner ${runnerId} failed:`, error);
      });
    },
    onDisconnect: (runnerId, { restarting }) => {
      background.disconnected(runnerId);
      runLogs.disconnected(runnerId);
      taskPrs.disconnected(runnerId);
      panels.disconnected(runnerId);
      runtimeUsage.disconnected(runnerId);
      runtimeAccounts.disconnected(runnerId);
      // A daemon cut off by a restart sends its answers again to whichever server it reaches next (T-849).
      sideQuestions.disconnected(runnerId, { restarting }).catch((error: unknown) => {
        console.error(`Ending the side questions of runner ${runnerId} failed:`, error);
      });
      orchestrator.runnerDisconnected(runnerId);
    },
    ...heartbeat,
  });
  // Shown on the Runs panel and, with the Runs, in conversations, so a change is announced the way a Run's is.
  const background = createBackgroundRegistry({ db: options.db, send: (runnerId, frame) => daemons.send(runnerId, frame), onChange: () => browsers.runsChanged() });
  const runLogs = createRunLogs({ db: options.db, send: (runnerId, frame) => daemons.send(runnerId, frame) });
  const taskPrs = createTaskPrs({ send: (runnerId, frame) => daemons.send(runnerId, frame), isRunnerOnline: (runnerId) => daemons.isConnected(runnerId) });
  // Neither a side question nor a limit reset goes to a runner that takes no work, such as one paused for an upgrade.
  const isRunnerHeld = (runnerId: string): boolean => !orchestrator.acceptsWork(runnerId);
  const runtimeEnabled = (runnerId: string, runtime: string) => orchestrator.runtimeEnabled(runnerId, runtime);
  const sideQuestions = createSideQuestions({
    runtimeEnabled,
    db: options.db,
    send: (runnerId, frame) => daemons.send(runnerId, frame),
    isRunnerOnline: (runnerId) => daemons.isConnected(runnerId),
    isRunnerHeld,
  });
  const runtimeUsage = createRuntimeUsage({
    runtimeEnabled,
    db: options.db,
    send: (runnerId, frame) => daemons.send(runnerId, frame),
    isRunnerOnline: (runnerId) => daemons.isConnected(runnerId),
    isRunnerHeld,
    // A reset ended an account's wait for its limit: its agents' turns may begin now, and the Runs page says so.
    onAccountFreed: () => {
      orchestrator.taskChanged();
      browsers.runsChanged();
    },
    isSwitching: (runnerId, runtime) => runtimeAccounts.switching(runnerId, runtime),
  });
  // The owner switched a machine's account of a runtime: the old account's waits end in order with the daemon's
  // frames, and what was read of it is not shown again. A switch and a limit reset of one runtime keep apart.
  const runtimeAccounts: RuntimeAccounts = createRuntimeAccounts({
    runtimeEnabled,
    db: options.db,
    send: (runnerId, frame) => daemons.send(runnerId, frame),
    // Also when the switch could not be checked: the usage shown, and the resets it offers, may be another account's.
    onMoved: (runnerId, runtime) => {
      runtimeUsage.moved(runnerId, runtime);
      return runtimeUsage.forget(runnerId, runtime);
    },
    resetBeingSpent: (runnerId, runtime) => runtimeUsage.resetBeingSpent(runnerId, runtime),
    onSwitched: async (runnerId, runtime) => {
      await orchestrator.accountSwitched(runnerId, runtime);
      await runtimeUsage.forget(runnerId, runtime);
      browsers.runsChanged();
    },
  });
  const runActivity = createRunActivityRegistry();
  const waitingWakes = createWaitingWakesRegistry();
  // Owners hear of new records of what messages led to at most once in this long: a burst of them is one change.
  let tracesTimer: NodeJS.Timeout | undefined;
  const tracesChanged = (): void => {
    tracesTimer ??= setTimeout(() => {
      tracesTimer = undefined;
      browsers.tracesChanged();
    }, 500);
    tracesTimer.unref();
  };
  const orchestrator: Orchestrator = createOrchestrator({
    db: options.db,
    send: (runnerId, frame) => daemons.send(runnerId, frame),
    onRunsChanged: () => browsers.runsChanged(),
    onConversationUpdated: (conversationId) => browsers.conversationUpdated(conversationId),
    onReceiptsChanged: (conversationId) => browsers.receiptsUpdated(conversationId),
    onTasksChanged: () => browsers.tasksChanged(),
    onTraced: tracesChanged,
    runActivity,
    waitingWakes,
    mcp: options.mcp,
    ...(options.orchestrator === undefined ? {} : { config: options.orchestrator }),
  });
  const panels = createPanels({
    runtimeEnabled,
    db: options.db,
    send: (runnerId, frame) => daemons.send(runnerId, frame),
    isRunnerOnline: (runnerId) => daemons.isConnected(runnerId),
    acceptsWork: (runnerId) => orchestrator.acceptsWork(runnerId),
    taskPrs,
    wakeDepthLimit: options.orchestrator?.wakeDepthLimit ?? DEFAULT_ORCHESTRATOR_CONFIG.wakeDepthLimit,
    now: options.orchestrator?.now ?? DEFAULT_ORCHESTRATOR_CONFIG.now,
    onRunsChanged: () => browsers.runsChanged(),
    onTasksChanged: () => browsers.tasksChanged(),
    onConversationUpdated: (conversationId) => browsers.conversationUpdated(conversationId),
    onInboxChanged: (actorId) => browsers.inboxChanged(actorId),
    onTaskWake: () => orchestrator.taskChanged(),
    onTraced: tracesChanged,
  });
  // What became of the Tasks' pull requests, said in their workrooms as the daemons that hold them read it, and sooner
  // when GitHub says something changed (github/webhook.ts). Started before the routes that ring it.
  const prWatch = startPrWatch({
    db: options.db,
    taskPrs,
    wakeDepthLimit: options.orchestrator?.wakeDepthLimit ?? DEFAULT_ORCHESTRATOR_CONFIG.wakeDepthLimit,
    now: options.orchestrator?.now ?? DEFAULT_ORCHESTRATOR_CONFIG.now,
    onWritten: (workroomId, wakes) => {
      browsers.conversationUpdated(workroomId);
      if (wakes) orchestrator.taskChanged();
    },
    onOpenPrs: (taskId, prs) => panels.reviewOpenPrs(taskId, prs),
    alsoEachRound: eachInTurn(
      releaseRounds({
        db: options.db,
        taskPrs,
        live: liveReleases,
        own: hasTrackedRelease(release) ? release.repo.toLowerCase() : undefined,
        now: options.orchestrator?.now ?? DEFAULT_ORCHESTRATOR_CONFIG.now,
        onWritten: (conversationId) => browsers.conversationUpdated(conversationId),
        onTasksChanged: () => browsers.tasksChanged(),
      }),
      // The pull requests closed in the repositories channels follow (T-1344), whatever became of the reading above.
      repoPullRounds({
        db: options.db,
        taskPrs,
        now: options.orchestrator?.now ?? DEFAULT_ORCHESTRATOR_CONFIG.now,
        onWritten: (conversationId) => browsers.conversationUpdated(conversationId),
      }),
    ),
    ...(options.prWatchIntervalMs === undefined ? {} : { intervalMs: options.prWatchIntervalMs }),
  });
  const app = createApp({
    release,
    liveReleases: liveReleases.current,
    db: options.db,
    isDraining: () => draining,
    // One limit on hops and one clock, for what the orchestrator wakes and for what the API lets an agent set.
    wakeLimits: { ...DEFAULT_WAKE_LIMITS, ...options.wakes, depthLimit: options.orchestrator?.wakeDepthLimit ?? DEFAULT_ORCHESTRATOR_CONFIG.wakeDepthLimit },
    now: options.orchestrator?.now ?? DEFAULT_ORCHESTRATOR_CONFIG.now,
    onMessageSent: (message) => {
      browsers.conversationUpdated(message.conversation_id);
      orchestrator.messageSent(message);
      // The request may have recorded that the message woke nobody it would have (runs/notWoken.ts).
      tracesChanged();
    },
    onTaskChanged: (change) => {
      // What happened to a Task is recorded in its workroom, and in those of the Tasks it no longer holds up.
      for (const workroomId of [change.task.workroom_conversation_id, ...change.unblockedWorkroomIds]) {
        browsers.conversationUpdated(workroomId);
      }
      browsers.tasksChanged();
      if (change.endedRun !== undefined) orchestrator.runEnded(change.endedRun);
      if (change.stoppedPanelRuns !== undefined) panels.stopRuns(change.stoppedPanelRuns, "ended");
      orchestrator.taskChanged();
    },
    onDocChanged: (actorId, doc) => (doc === undefined ? browsers.docsChanged(actorId) : browsers.docChanged(doc)),
    onActorsChanged: (actorId) => browsers.actorsChanged(actorId),
    onChannelsChanged: (actorId) => browsers.channelsChanged(actorId),
    onChannelArchivedChanged: (conversationId) => browsers.channelsChangedFor(conversationId),
    onReachChanged: (conversationId) => browsers.channelsChangedFor(conversationId),
    onInboxChanged: (actorId) => browsers.inboxChanged(actorId),
    onLaterChanged: (actorId) => { browsers.inboxChanged(actorId); browsers.tasksChanged(); },
    onChannelRenamed: (conversationId) => browsers.channelRenamed(conversationId),
    onReceiptsChanged: (conversationId) => browsers.receiptsUpdated(conversationId),
    onRunEnded: (run) => orchestrator.runEnded(run),
    onRunsChanged: () => browsers.runsChanged(),
    // On a primary of several, what would change a machine is asked of the database first (T-849:26).
    background: confirmedBefore(background, ["stop"], primary?.confirm),
    runLogs,
    taskPrs,
    sideQuestions: confirmedBefore(sideQuestions, ["ask"], primary?.confirm),
    panels: confirmedBefore(panels, ["reviewTask", "consult"], primary?.confirm),
    runtimeUsage: confirmedBefore(runtimeUsage, ["redeem"], primary?.confirm),
    runtimeAccounts: confirmedBefore(runtimeAccounts, ["switchTo"], primary?.confirm),
    runActivity,
    waitingWakes,
    isRunnerOnline: (runnerId) => daemons.isConnected(runnerId),
    runnerPauses: orchestrator,
    defaultTaskSlots: options.orchestrator?.defaultTaskSlots ?? DEFAULT_ORCHESTRATOR_CONFIG.defaultTaskSlots,
    onRunnerChanged: () => {
      orchestrator.taskChanged();
      browsers.runsChanged();
    },
    webRoot: options.webRoot,
    memoryRoot: options.memoryRoot,
    twoFactorKey: options.twoFactorKey ?? (options.twoFactorKeyPath === undefined ? undefined : twoFactorKeyFile(options.twoFactorKeyPath)),
    attachmentsRoot: options.attachmentsRoot,
    attachmentStore: options.attachmentStore,
    mcp: options.mcp,
    runnerPackage: options.runnerPackage,
    emailSender: options.emailSender,
    githubWebhook: { keys: githubWebhookKeys({ envSecret: options.githubWebhookSecret, store: databaseWebhookSecretStore(options.db) }), ring: () => prWatch.soon() },
  });

  let handling = 0;
  const idle = new Set<() => void>();
  const listener = getRequestListener(
    async (request, env) => {
      handling += 1;
      try {
        return await app.fetch(request, env);
      } finally {
        handling -= 1;
        if (handling === 0) for (const resolve of idle) resolve();
      }
    },
    { hostname: options.hostname },
  );
  let stopPush: (() => Promise<void>) | undefined;
  let stopPeopleShadow: (() => Promise<void>) | undefined;
  let announcement: { stop(): Promise<void> } | undefined;

  return {
    orchestrator,
    listener,
    upgrades: { [DAEMON_CONNECT_PATH]: daemons.handleUpgrade, [WEB_SOCKET_PATH]: browsers.handleUpgrade },
    start() {
      orchestrator.start();
      stopPush = startPushDelivery(options.db, {
        onLaterReturned: (actorIds) => { for (const actorId of actorIds) browsers.inboxChanged(actorId); browsers.tasksChanged(); },
      });
      if (options.comparePeople === true) stopPeopleShadow = startPeopleShadow(options.db);
      // Which Tasks' pull requests went live with this build, said where they are once it serves.
      announcement = startReleaseAnnouncement({
        db: options.db,
        release,
        onConversationUpdated: (conversationId) => browsers.conversationUpdated(conversationId),
      });
      // What was last read of other repositories, for the pages until the first round reads it again.
      readDeployments(options.db)
        .then((deployments) => publish(liveReleases, deployments))
        .catch((error: unknown) => console.error("Reading what is live of other repositories failed:", error));
    },
    drain() {
      draining = true;
    },
    inFlight: () => handling,
    whenIdle(timeoutMs) {
      if (handling === 0) return Promise.resolve(true);
      return new Promise((resolve) => {
        const done = (): void => {
          clearTimeout(timer);
          idle.delete(done);
          resolve(true);
        };
        const timer = setTimeout(() => {
          idle.delete(done);
          resolve(false);
        }, timeoutMs);
        idle.add(done);
      });
    },
    async stopWork() {
      draining = true;
      await announcement?.stop();
      await prWatch.stop();
      await stopPush?.();
      await stopPeopleShadow?.();
      sideQuestions.close();
      panels.close();
      runtimeAccounts.close();
      await Promise.all([daemons.close(), browsers.close()]);
      await orchestrator.stop();
    },
  };
}

export async function startServer(options: ServerOptions): Promise<PierServer> {
  const pier = createPierApp(options);
  const server = createServer(timeRequests(pier.listener));
  const stopRequestCounts = startRequestCounts();
  const port = await new Promise<number>((resolve, reject) => {
    server.once("error", reject);
    server.listen(options.port, options.hostname, () => resolve((server.address() as AddressInfo).port));
  });
  const stopUpgrades = routeUpgrades(server, pier.upgrades);
  pier.start();

  const host = options.hostname.includes(":") ? `[${options.hostname}]` : options.hostname;
  return {
    url: `http://${host === "0.0.0.0" ? "127.0.0.1" : host}:${port}`,
    orchestrator: pier.orchestrator,
    drain: () => pier.drain(),
    async close() {
      pier.drain();
      stopRequestCounts();
      stopUpgrades();
      await pier.stopWork();
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
        // WebSockets are closed above; this ends keep-alive HTTP connections that would hold the port.
        server.closeIdleConnections();
      });
    },
  };
}
