/**
 * The server as one unit: the HTTP API and the web page, the daemon and browser
 * connections on the same port, and the orchestrator that decides which Runs exist. `main.ts` runs it
 * as a process; tests and the smoke check run it in theirs.
 */

import type { McpConnections } from "./mcp/connections.ts";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";

import { getRequestListener } from "@hono/node-server";

import { DAEMON_CONNECT_PATH, WEB_SOCKET_PATH } from "@pier/shared/protocol";

import { setDeployedCommit, startRequestCounts, timeRequests } from "./slowOperations.ts";
import { twoFactorKeyFile } from "./auth/twoFactorKey.ts";
import type { EmailSender } from "./email/sender.ts";
import { createDaemonHub } from "./daemon/daemonHub.ts";
import type { DbPool } from "./db/client.ts";
import type { FileStore } from "./attachments/store.ts";
import { recordRunnerMachine, recordRuntimeModels } from "./admin.ts";
import { createBackgroundRegistry } from "./background/backgroundRegistry.ts";
import { loadRelease, type RuntimeRelease } from "./release.ts";
import type { RunnerPackage } from "./http/runnerPackage.ts";
import { startPushDelivery } from "./push/delivery.ts";
import { createApp } from "./http/app.ts";
import { routeUpgrades } from "./http/upgrades.ts";
import { createOrchestrator, DEFAULT_ORCHESTRATOR_CONFIG, type Orchestrator, type OrchestratorConfig } from "./runs/orchestrator.ts";
import { createRunActivityRegistry } from "./runs/runActivity.ts";
import { createWaitingWakesRegistry } from "./runs/waitingWakes.ts";
import { createRunLogs } from "./runs/runLogs.ts";
import { createSideQuestions } from "./runs/sideQuestions.ts";
import { createRuntimeAccounts, type RuntimeAccounts } from "./runs/runtimeAccounts.ts";
import { createRuntimeUsage } from "./runs/runtimeUsage.ts";
import { startReleaseAnnouncement } from "./tasks/announceRelease.ts";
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
  /** How far ahead a wake may be set, and how many an agent may have still to come. How many hops is the orchestrator's `wakeDepthLimit` (four times that for changes to Tasks). */
  readonly wakes?: Partial<Pick<WakeLimits, "maxDelayMs" | "maxPending">>;
  /** How often daemon and browser connections are pinged. */
  readonly heartbeatMs?: number;
  /** Directory of the built web page. Without it the server is the API alone. */
  readonly webRoot?: string | undefined;
  /** Directory the agents' memory repositories are kept in. Without it the server serves none. */
  readonly memoryRoot?: string | undefined;
  /** The file two-factor sign-in's key is kept in (auth/twoFactorKey.ts); without it two-factor sign-in cannot be turned on. */
  readonly twoFactorKeyPath?: string | undefined;
  readonly attachmentsRoot?: string | undefined;
  readonly attachmentStore?: FileStore | undefined;
  /** The remote MCP servers this server calls for agents. Without it there is none. */
  readonly mcp?: McpConnections | undefined;
  /** Bundled release metadata and changelog; defaults to `release/manifest.json` when present. */
  readonly release?: RuntimeRelease | undefined;
  /** How often daemons are asked how the Tasks' pull requests stand (T-209). Default `PR_WATCH_INTERVAL_MS`. */
  readonly prWatchIntervalMs?: number;
  /** `PIER_GITHUB_WEBHOOK_SECRET`: GitHub's signed deliveries bring those questions forward (T-688). Without it they are not taken. */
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

export async function startServer(options: ServerOptions): Promise<PierServer> {
  let draining = false;
  const release = options.release ?? loadRelease();
  const heartbeat = options.heartbeatMs === undefined ? {} : { heartbeatMs: options.heartbeatMs };
  const browsers = createWebHub({ db: options.db, ...heartbeat });
  const daemons = createDaemonHub({
    db: options.db,
    onFrame: (runnerId, frame) => {
      if (frame.type === "bg:snapshot") return background.reported(runnerId, frame.processes);
      if (frame.type === "run:logs" || frame.type === "run:context" || frame.type === "run:mcp") return runLogs.answered(runnerId, frame);
      if (frame.type === "task:prs" || frame.type === "task:pr_watch") return taskPrs.answered(runnerId, frame);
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
        background.reported(runnerId, frame.background ?? []);
        taskPrs.ready(runnerId, frame.features);
        runtimeAccounts.ready(runnerId, frame.features);
        runLogs.ready(runnerId, frame.features);
      }
      orchestrator.handleFrame(runnerId, frame).catch((error: unknown) => {
        console.error(`Handling ${frame.type} from runner ${runnerId} failed:`, error);
      });
    },
    onDisconnect: (runnerId) => {
      background.disconnected(runnerId);
      runLogs.disconnected(runnerId);
      taskPrs.disconnected(runnerId);
      runtimeUsage.disconnected(runnerId);
      runtimeAccounts.disconnected(runnerId);
      sideQuestions.disconnected(runnerId).catch((error: unknown) => {
        console.error(`Ending the side questions of runner ${runnerId} failed:`, error);
      });
      orchestrator.runnerDisconnected(runnerId);
    },
    ...heartbeat,
  });
  // Shown on the Runs panel, so a change is announced the way a Run's is.
  const background = createBackgroundRegistry({ db: options.db, send: (runnerId, frame) => daemons.send(runnerId, frame), onChange: () => browsers.runsChanged() });
  const runLogs = createRunLogs({ db: options.db, send: (runnerId, frame) => daemons.send(runnerId, frame) });
  const taskPrs = createTaskPrs({ send: (runnerId, frame) => daemons.send(runnerId, frame), isRunnerOnline: (runnerId) => daemons.isConnected(runnerId) });
  // Neither a side question nor a limit reset goes to a runner that takes no work, such as one paused for an upgrade.
  const isRunnerHeld = (runnerId: string): boolean => !orchestrator.acceptsWork(runnerId);
  const sideQuestions = createSideQuestions({
    db: options.db,
    send: (runnerId, frame) => daemons.send(runnerId, frame),
    isRunnerOnline: (runnerId) => daemons.isConnected(runnerId),
    isRunnerHeld,
  });
  const runtimeUsage = createRuntimeUsage({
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
    ...(options.prWatchIntervalMs === undefined ? {} : { intervalMs: options.prWatchIntervalMs }),
  });
  const app = createApp({
    release,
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
      orchestrator.taskChanged();
    },
    onDocChanged: (actorId, doc) => (doc === undefined ? browsers.docsChanged(actorId) : browsers.docChanged(doc)),
    onActorsChanged: (actorId) => browsers.actorsChanged(actorId),
    onChannelsChanged: (actorId) => browsers.channelsChanged(actorId),
    onChannelArchivedChanged: (conversationId) => browsers.channelsChangedFor(conversationId),
    onInboxChanged: (actorId) => browsers.inboxChanged(actorId),
    onLaterChanged: (actorId) => { browsers.inboxChanged(actorId); browsers.tasksChanged(); },
    onChannelRenamed: (conversationId) => browsers.channelRenamed(conversationId),
    onReceiptsChanged: (conversationId) => browsers.receiptsUpdated(conversationId),
    onRunEnded: (run) => orchestrator.runEnded(run),
    background,
    runLogs,
    taskPrs,
    sideQuestions,
    runtimeUsage,
    runtimeAccounts,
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
    ...(options.twoFactorKeyPath === undefined ? {} : { twoFactorKey: twoFactorKeyFile(options.twoFactorKeyPath) }),
    attachmentsRoot: options.attachmentsRoot,
    attachmentStore: options.attachmentStore,
    mcp: options.mcp,
    runnerPackage: options.runnerPackage,
    emailSender: options.emailSender,
    githubWebhook: options.githubWebhookSecret === undefined ? undefined : { secret: options.githubWebhookSecret, ring: () => prWatch.soon() },
  });

  const listener = getRequestListener(app.fetch, { hostname: options.hostname });
  setDeployedCommit(release?.build.commit);
  const server = createServer(timeRequests(listener));
  const stopRequestCounts = startRequestCounts();
  const port = await new Promise<number>((resolve, reject) => {
    server.once("error", reject);
    server.listen(options.port, options.hostname, () => resolve((server.address() as AddressInfo).port));
  });
  const stopUpgrades = routeUpgrades(server, {
    [DAEMON_CONNECT_PATH]: daemons.handleUpgrade,
    [WEB_SOCKET_PATH]: browsers.handleUpgrade,
  });
  orchestrator.start();
  const stopPush = startPushDelivery(options.db, {
    onLaterReturned: (actorIds) => { for (const actorId of actorIds) browsers.inboxChanged(actorId); browsers.tasksChanged(); },
  });
  // Which Tasks' pull requests went live with this build, said where they are once it serves.
  const announcement = startReleaseAnnouncement({
    db: options.db,
    release,
    onConversationUpdated: (conversationId) => browsers.conversationUpdated(conversationId),
  });

  const host = options.hostname.includes(":") ? `[${options.hostname}]` : options.hostname;
  return {
    url: `http://${host === "0.0.0.0" ? "127.0.0.1" : host}:${port}`,
    orchestrator,
    drain() {
      draining = true;
    },
    async close() {
      draining = true;
      stopRequestCounts();
      stopUpgrades();
      await announcement.stop();
      await prWatch.stop();
      await stopPush();
      sideQuestions.close();
      await Promise.all([daemons.close(), browsers.close()]);
      await orchestrator.stop();
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
        // WebSockets are closed above; this ends keep-alive HTTP connections that would hold the port.
        server.closeIdleConnections();
      });
    },
  };
}
