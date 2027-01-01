/**
 * The server as one unit: the HTTP API and the web page, the daemon and browser
 * connections on the same port, and the orchestrator that decides which Runs exist. `main.ts` runs it
 * as a process; tests and the smoke check run it in theirs.
 */

import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";

import { getRequestListener } from "@hono/node-server";

import { DAEMON_CONNECT_PATH, WEB_SOCKET_PATH, type ClaudeAccountsReport } from "@pier/shared/protocol";

import { setDeployedCommit, startRequestCounts, timeRequests } from "./slowOperations.ts";
import { twoFactorKeyFile } from "./auth/twoFactorKey.ts";
import type { EmailSender } from "./email/sender.ts";
import { createDaemonHub, type GiveUpWait } from "./daemon/daemonHub.ts";
import type { DbPool } from "./db/client.ts";
import type { FileStore } from "./attachments/store.ts";
import { recordRunnerMachine, recordRuntimeModels } from "./admin.ts";
import { daemonItems } from "./github/daemonItems.ts";
import { createBell, createItemReader } from "./github/itemReader.ts";
import { databaseWebhookSecretStore, githubWebhookKeys } from "./github/webhookKeys.ts";
import { createBackgroundRegistry } from "./background/backgroundRegistry.ts";
import { createLiveReleases, hasTrackedRelease, loadRelease, type RuntimeRelease } from "./release.ts";
import type { RunnerPackage } from "./http/runnerPackage.ts";
import { peopleRowsReady } from "./obligations/peopleAtStart.ts";
import { startPushDelivery } from "./push/delivery.ts";
import { createApp } from "./http/app.ts";
import { routeUpgrades, type UpgradeHandler } from "./http/upgrades.ts";
import { accountInKey } from "./runs/claudeAccounts.ts";
import { createOrchestrator, DEFAULT_ORCHESTRATOR_CONFIG, type Orchestrator, type OrchestratorConfig } from "./runs/orchestrator.ts";
import { createRunActivityRegistry } from "./runs/runActivity.ts";
import { createWaitingWakesRegistry } from "./runs/waitingWakes.ts";
import { createRunLogs } from "./runs/runLogs.ts";
import { createSideQuestions } from "./runs/sideQuestions.ts";
import { createExecs } from "./execs/service.ts";
import { createPanels } from "./panels/service.ts";
import { createEarlierSwitches } from "./runs/earlierSwitches.ts";
import { createRuntimeLogins, type RuntimeLogins } from "./runs/runtimeLogins.ts";
import { createAccountUsages } from "./runs/accountUsage.ts";
import { createRuntimeUsage } from "./runs/runtimeUsage.ts";
import { startReleaseAnnouncement } from "./tasks/announceRelease.ts";
import { publish, readDeployments, releaseRounds } from "./tasks/releaseWatch.ts";
import { eachInTurn, repoPullRounds } from "./tasks/repoPulls.ts";
import { startPrWatch } from "./tasks/prWatch.ts";
import { createTaskPrs } from "./tasks/taskPrs.ts";
import { DEFAULT_WAKE_LIMITS, WAKES_UNCHANGED, type WakeLimits } from "./wakes/wakes.ts";
import { createWebHub } from "./web/webHub.ts";

export interface ServerOptions {
  readonly db: DbPool;
  readonly runnerPackage?: RunnerPackage | undefined;
  /** 0 picks a free port. */
  readonly port: number;
  readonly hostname: string;
  readonly orchestrator?: Partial<OrchestratorConfig>;
  /** How far ahead a wake may be set, and how many an agent may have still to come. How many hops is the orchestrator's `wakeDepthLimit` (four times that for changes to Tasks). */
  readonly wakes?: Partial<Pick<WakeLimits, "maxDelayMs" | "maxTaskDelayMs" | "maxPending">>;
  /** How often daemon and browser connections are pinged. */
  readonly heartbeatMs?: number;
  /** The wait before a daemon's connection is closed because what it reported could not be recorded (daemon/daemonHub.ts). */
  readonly daemonGiveUpWait?: GiveUpWait | undefined;
  /** Directory of the built web page. Without it the server is the API alone. */
  readonly webRoot?: string | undefined;
  /** Directory the agents' memory repositories are kept in. Without it the server serves none. */
  readonly memoryRoot?: string | undefined;
  /** The file two-factor sign-in's key is kept in (auth/twoFactorKey.ts); without it two-factor sign-in cannot be turned on. */
  readonly twoFactorKeyPath?: string | undefined;
  readonly attachmentsRoot?: string | undefined;
  readonly attachmentStore?: FileStore | undefined;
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

/** The server without its listening socket: what answers requests and connections, and the work behind them. */
interface PierApp {
  readonly orchestrator: Orchestrator;
  /** Answers an HTTP request. */
  readonly listener: (request: IncomingMessage, response: ServerResponse) => void;
  /** The WebSocket upgrades it takes, by path. */
  readonly upgrades: Readonly<Record<string, UpgradeHandler>>;
  /** Starts the orchestrator and the background work: push delivery, release announcement. */
  start(): void;
  /** From now on `/readyz` fails. */
  drain(): void;
  /**
   * Ends what the server does on its own and its connections: background work, daemon and browser connections, the
   * orchestrator. Requests still in flight finish; Runs are left as they are, for the next server.
   */
  stopWork(): Promise<void>;
}

function createPierApp(options: Omit<ServerOptions, "port">): PierApp {
  let draining = false;
  const release = options.release ?? loadRelease();
  setDeployedCommit(release?.build.commit);
  // What is live: this build, from its image, and other repositories' deployments, read with the PR watch (T-1305).
  const liveReleases = createLiveReleases(release);
  const heartbeat = options.heartbeatMs === undefined ? {} : { heartbeatMs: options.heartbeatMs };
  const browsers = createWebHub({ db: options.db, ...heartbeat });
  const daemons = createDaemonHub({
    db: options.db,
    onFrame: (runnerId, frame, connection) => {
      if (frame.type === "bg:snapshot") return background.reported(runnerId, frame.processes, frame.ended);
      if (frame.type === "bg:output") return background.answered(runnerId, frame);
      if (frame.type === "bg:wake_request") return void background.wakeRequested(runnerId, frame);
      if (frame.type === "bg:wakes") return void background.endedToWake(runnerId, frame.wakes);
      if (frame.type === "run:logs" || frame.type === "run:context" || frame.type === "run:mcp") return runLogs.answered(runnerId, frame);
      if (frame.type === "task:prs" || frame.type === "task:pr_watch" || frame.type === "release:watch" || frame.type === "repo:pulls" || frame.type === "repo:items") return taskPrs.answered(runnerId, frame);
      if (frame.type === "task:review_material") return panels.materialAnswered(runnerId, frame);
      if (frame.type === "exec:code") return execs.codeAnswered(runnerId, frame);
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
      if (frame.type === "runtime:account_result") return earlierSwitch(runnerId, frame);
      if (frame.type === "runtime:login") return runtimeLogins.reported(runnerId, frame);
      if (frame.type === "runner:models") {
        execs.offered(runnerId, frame);
        recordRuntimeModels(options.db, runnerId, frame.runtimes).catch((error: unknown) => {
          console.error(`Recording the models of runner ${runnerId} failed:`, error);
        });
        if (frame.claude_accounts !== undefined) {
          claudeAccountsReported(runnerId, frame.claude_accounts).catch((error: unknown) => {
            console.error(`Recording the Claude accounts of runner ${runnerId} failed:`, error);
          });
        }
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
        runtimeUsage.ready(runnerId, frame.features);
        runtimeLogins.ready(runnerId, frame.features);
        runLogs.ready(runnerId, frame.features);
        panels.ready(runnerId, frame.features, frame.active_panel_run_ids).catch((error: unknown) => {
          console.error(`Reconciling panels of runner ${runnerId} failed:`, error);
        });
        execs.ready(runnerId, frame.features).catch((error: unknown) => {
          console.error(`Stopping executors on runner ${runnerId} again failed:`, error);
        });
      }
      orchestrator.handleFrame(runnerId, frame, connection).catch((error: unknown) => {
        console.error(`Handling ${frame.type} from runner ${runnerId} failed:`, error);
      });
    },
    onDisconnect: (runnerId, { restarting }) => {
      background.disconnected(runnerId);
      runLogs.disconnected(runnerId);
      taskPrs.disconnected(runnerId);
      panels.disconnected(runnerId);
      execs.disconnected(runnerId);
      runtimeUsage.disconnected(runnerId);
      accountUsage.disconnected(runnerId);
      runtimeLogins.disconnected(runnerId);
      // A daemon cut off by a restart sends its answers again once the server is back (T-849).
      sideQuestions.disconnected(runnerId, { restarting }).catch((error: unknown) => {
        console.error(`Ending the side questions of runner ${runnerId} failed:`, error);
      });
      orchestrator.runnerDisconnected(runnerId);
    },
    giveUpWait: options.daemonGiveUpWait,
    ...heartbeat,
  });
  // Shown on the Runs panel and, with the Runs, in conversations, so a change is announced the way a Run's is.
  const background = createBackgroundRegistry({
    db: options.db,
    send: (runnerId, frame) => daemons.send(runnerId, frame),
    onChange: () => browsers.runsChanged(),
    onEndSaid: ({ conversationId, wakes }) => {
      browsers.conversationUpdated(conversationId, WAKES_UNCHANGED);
      if (wakes) orchestrator.taskChanged();
    },
    wakeDepthLimit: options.orchestrator?.wakeDepthLimit ?? DEFAULT_ORCHESTRATOR_CONFIG.wakeDepthLimit,
  });
  const runLogs = createRunLogs({ db: options.db, send: (runnerId, frame) => daemons.send(runnerId, frame) });
  const taskPrs = createTaskPrs({ send: (runnerId, frame) => daemons.send(runnerId, frame), isRunnerOnline: (runnerId) => daemons.isConnected(runnerId) });
  // How the pull requests and issues on the owner's page stand (T-2720). When GitHub rings, what was read is outdated,
  // and the page is told if it asked for any since it last was.
  const items = createItemReader({ source: daemonItems(taskPrs) });
  const itemsBell = createBell(() => {
    if (items.outdate()) browsers.githubChanged();
  });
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
    isSigningIn: (runnerId, runtime) => runtimeLogins.underWay(runnerId, runtime),
    knowsClaudeAccounts: (runnerId) => orchestrator.knowsClaudeAccounts(runnerId),
  });
  /** What the choice among an agent's Claude accounts knows of their usage; the pass that found it missing is made again. */
  const accountUsage = createAccountUsages({
    usage: runtimeUsage,
    isRunnerOnline: (runnerId) => daemons.isConnected(runnerId),
    onRead: () => {
      orchestrator.taskChanged();
      browsers.runsChanged();
    },
  });
  /** Whoever was signed in under a name that is somebody else's now, or nobody's, leaves no usage behind either. */
  const claudeAccountsReported = async (runnerId: string, report: ClaudeAccountsReport): Promise<void> => {
    const replaced = await orchestrator.claudeAccountsReported(runnerId, report);
    await Promise.all(replaced.map((name) => runtimeUsage.forget(runnerId, "claude", accountInKey(name))));
  };
  // The owner signed a machine's runtime in to another account by a code: the old account's waits end in order with the
  // daemon's frames, and what was read of it is not shown again. A sign-in and a limit reset of one runtime keep apart.
  const runtimeLogins: RuntimeLogins = createRuntimeLogins({
    runtimeEnabled,
    db: options.db,
    send: (runnerId, frame) => daemons.send(runnerId, frame),
    // Also when it is not known how it ended: the usage shown, and the resets it offers, may be another account's.
    onMoved: (runnerId, runtime) => runtimeUsage.forget(runnerId, runtime),
    onSwitched: async (runnerId, runtime) => {
      await orchestrator.accountSwitched(runnerId, runtime);
      await runtimeUsage.forget(runnerId, runtime);
      browsers.runsChanged();
    },
    resetBeingSpent: (runnerId, runtime) => runtimeUsage.resetBeingSpent(runnerId, runtime),
  });
  const earlierSwitch = createEarlierSwitches((runnerId, runtime) => runtimeUsage.forget(runnerId, runtime));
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
    // Welcomed, the daemon no longer says that an account changed: the old one's usage must be gone from the database by then.
    beforeWelcome: (runnerId) => runtimeUsage.forgotten(runnerId),
    onRunsChanged: () => browsers.runsChanged(),
    // As it stands once the browsers to tell are known: nothing when the turn has ended by then.
    onRunActivity: ({ id, conversationId }) => browsers.runActivityChanged(id, conversationId, () => runActivity.get(id)),
    onConversationUpdated: (conversationId, said) => browsers.conversationUpdated(conversationId, said),
    bringsBack: () => background.bringsBack(),
    onReceiptsChanged: (conversationId) => browsers.receiptsUpdated(conversationId),
    onTasksChanged: (workroomIds) => browsers.tasksChanged({ workroomIds }),
    onTraced: tracesChanged,
    accountUsage,
    runActivity,
    waitingWakes,
    ...(options.orchestrator === undefined ? {} : { config: options.orchestrator }),
  });
  const panels = createPanels({
    runtimeEnabled,
    db: options.db,
    send: (runnerId, frame) => daemons.send(runnerId, frame),
    isRunnerOnline: (runnerId) => daemons.isConnected(runnerId),
    acceptsWork: (runnerId) => orchestrator.acceptsWork(runnerId),
    knowsClaudeAccounts: (runnerId) => orchestrator.knowsClaudeAccounts(runnerId),
    accountUsage,
    taskPrs,
    wakeDepthLimit: options.orchestrator?.wakeDepthLimit ?? DEFAULT_ORCHESTRATOR_CONFIG.wakeDepthLimit,
    now: options.orchestrator?.now ?? DEFAULT_ORCHESTRATOR_CONFIG.now,
    onRunsChanged: () => browsers.runsChanged(),
    onRunActivity: ({ id, conversationId, activity }) => browsers.runActivityChanged(id, conversationId, () => activity),
    onTasksChanged: (workroomIds) => browsers.tasksChanged({ workroomIds }),
    onConversationUpdated: (conversationId) => browsers.conversationUpdated(conversationId, WAKES_UNCHANGED),
    onInboxChanged: (actorId) => browsers.inboxChanged(actorId),
    onTaskWake: () => orchestrator.taskChanged(),
    onTraced: tracesChanged,
  });
  const execs = createExecs({
    db: options.db,
    send: (runnerId, frame) => daemons.send(runnerId, frame),
    isRunnerOnline: (runnerId) => daemons.isConnected(runnerId),
    acceptsWork: (runnerId) => orchestrator.acceptsWork(runnerId),
    runtimeEnabled,
    accountOn: (runnerId, agent) => orchestrator.accountOn(runnerId, agent),
    answered: (runnerId, frame) => panels.answered(runnerId, frame),
    wakeDepthLimit: options.orchestrator?.wakeDepthLimit ?? DEFAULT_ORCHESTRATOR_CONFIG.wakeDepthLimit,
    now: options.orchestrator?.now ?? DEFAULT_ORCHESTRATOR_CONFIG.now,
    onRunsChanged: () => browsers.runsChanged(),
    onConversationUpdated: (conversationId) => browsers.conversationUpdated(conversationId, WAKES_UNCHANGED),
  });
  const wakeDepthLimit = options.orchestrator?.wakeDepthLimit ?? DEFAULT_ORCHESTRATOR_CONFIG.wakeDepthLimit;
  const saidOfPrs = (conversationId: string, wakes: boolean): void => {
    browsers.conversationUpdated(conversationId, WAKES_UNCHANGED);
    if (wakes) orchestrator.taskChanged();
  };
  // What became of the Tasks' pull requests, said in their workrooms as the daemons that hold them read it, and sooner
  // when GitHub says something changed (github/webhook.ts). Started before the routes that ring it.
  const prWatch = startPrWatch({
    db: options.db,
    taskPrs,
    wakeDepthLimit,
    now: options.orchestrator?.now ?? DEFAULT_ORCHESTRATOR_CONFIG.now,
    onWritten: (conversationId, wakes) => {
      saidOfPrs(conversationId, wakes);
      // Its row shows the pull requests watched and merged, and pages read a Task again only when it is named (T-2122).
      browsers.tasksChanged({ workroomIds: [conversationId] });
    },
    live: liveReleases.current,
    onOpenPrs: (taskId, prs) => panels.reviewOpenPrs(taskId, prs),
    alsoEachRound: eachInTurn(
      releaseRounds({
        db: options.db,
        taskPrs,
        live: liveReleases,
        own: hasTrackedRelease(release) ? release.repo.toLowerCase() : undefined,
        now: options.orchestrator?.now ?? DEFAULT_ORCHESTRATOR_CONFIG.now,
        wakeDepthLimit,
        onWritten: saidOfPrs,
        // What is live is shown on every Task whose pull request it has, which nothing here knows.
        onTasksChanged: () => browsers.tasksChanged(),
      }),
      // The pull requests closed in the repositories channels follow (T-1344), whatever became of the reading above.
      repoPullRounds({
        db: options.db,
        taskPrs,
        now: options.orchestrator?.now ?? DEFAULT_ORCHESTRATOR_CONFIG.now,
        onWritten: (conversationId) => browsers.conversationUpdated(conversationId, WAKES_UNCHANGED),
      }),
    ),
    ...(options.prWatchIntervalMs === undefined ? {} : { intervalMs: options.prWatchIntervalMs }),
  });
  const peopleReady = peopleRowsReady(options.db);
  const app = createApp({
    release,
    peopleReady,
    liveReleases: liveReleases.current,
    db: options.db,
    isDraining: () => draining,
    // One limit on hops and one clock, for what the orchestrator wakes and for what the API lets an agent set.
    wakeLimits: { ...DEFAULT_WAKE_LIMITS, ...options.wakes, depthLimit: options.orchestrator?.wakeDepthLimit ?? DEFAULT_ORCHESTRATOR_CONFIG.wakeDepthLimit },
    now: options.orchestrator?.now ?? DEFAULT_ORCHESTRATOR_CONFIG.now,
    onMessageSent: (message, said) => {
      browsers.conversationUpdated(message.conversation_id, said);
      orchestrator.messageSent(message);
      // The request may have recorded that the message woke nobody it would have (runs/notWoken.ts).
      tracesChanged();
    },
    onTaskChanged: (change) => {
      // What happened to a Task is recorded in its workroom, and in those of the Tasks it no longer holds up.
      const workroomId = change.task.workroom_conversation_id;
      browsers.conversationUpdated(workroomId, change.calledOffWakes === true ? undefined : WAKES_UNCHANGED);
      for (const unblockedId of change.unblockedWorkroomIds) browsers.conversationUpdated(unblockedId, WAKES_UNCHANGED);
      browsers.tasksChanged({ workroomIds: [workroomId], shown: change.shown });
      if (change.editingChanged === true || change.docChange?.startsEditing === true) browsers.runsChanged();
      if (change.endedRun !== undefined) orchestrator.runEnded(change.endedRun);
      if (change.stoppedPanelRuns !== undefined) panels.stopRuns(change.stoppedPanelRuns, "ended");
      orchestrator.taskChanged();
    },
    onDocChanged: (actorId, doc) => (doc === undefined ? browsers.docsChanged(actorId) : browsers.docChanged(doc)),
    onActorsChanged: (actorId) => browsers.actorsChanged(actorId),
    onChannelsChanged: (actorId) => browsers.channelsChanged(actorId),
    // Its Tasks show their Home archived, and its wakes were called off: nobody names all of them.
    onChannelArchivedChanged: (conversationId) => { browsers.channelsChangedFor(conversationId); browsers.tasksChanged(); },
    onReachChanged: (conversationId) => browsers.channelsChangedFor(conversationId),
    onMembershipChanged: (actorIds) => browsers.tasksChangedFor(actorIds),
    onWakeCalledOff: (conversationId) => browsers.conversationUpdated(conversationId),
    onInboxChanged: (actorId) => browsers.inboxChanged(actorId),
    onLaterChanged: (actorId, conversationId) => { browsers.inboxChanged(actorId); browsers.tasksChanged({ workroomIds: [conversationId] }); },
    onChannelRenamed: (conversationId) => browsers.channelRenamed(conversationId),
    onThreadDeleted: (deleted) => {
      browsers.threadDeleted(deleted);
      // What woke agents there is gone with it; the orchestrator's next pass reads what is left.
      orchestrator.taskChanged();
    },
    onReceiptsChanged: (conversationId) => browsers.receiptsUpdated(conversationId),
    onRunEnded: (run) => orchestrator.runEnded(run),
    onRunsChanged: () => browsers.runsChanged(),
    background,
    runLogs,
    taskPrs,
    sideQuestions,
    panels,
    execs,
    runtimeUsage,
    runtimeLogins,
    runActivity,
    waitingWakes,
    isRunnerOnline: (runnerId) => daemons.isConnected(runnerId),
    runnerPauses: orchestrator,
    shownAccounts: () => orchestrator.claudeAccountsShown(),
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
    runnerPackage: options.runnerPackage,
    emailSender: options.emailSender,
    githubWebhook: { keys: githubWebhookKeys({ envSecret: options.githubWebhookSecret, store: databaseWebhookSecretStore(options.db) }), ring: () => { prWatch.soon(); itemsBell.ring(); } },
    githubItems: { reader: items, readers: () => taskPrs.repoItemsReaders?.().length ?? 0 },
  });

  const listener = getRequestListener(app.fetch, { hostname: options.hostname });
  let stopPush: (() => Promise<void>) | undefined;
  let announcement: { stop(): Promise<void> } | undefined;

  return {
    orchestrator,
    listener,
    upgrades: { [DAEMON_CONNECT_PATH]: daemons.handleUpgrade, [WEB_SOCKET_PATH]: browsers.handleUpgrade },
    start() {
      orchestrator.start();
      stopPush = startPushDelivery(options.db, {
        ready: peopleReady,
        onLaterReturned: (returned) => {
          for (const actorId of new Set(returned.map((row) => row.actorId))) browsers.inboxChanged(actorId);
          browsers.tasksChanged({ workroomIds: returned.map((row) => row.conversationId) });
        },
      });
      // Which Tasks' pull requests went live with this build, said where they are once it serves.
      announcement = startReleaseAnnouncement({
        db: options.db,
        release,
        wakeDepthLimit,
        onWritten: saidOfPrs,
      });
      // What was last read of other repositories, for the pages until the first round reads it again.
      readDeployments(options.db)
        .then((deployments) => publish(liveReleases, deployments))
        .catch((error: unknown) => console.error("Reading what is live of other repositories failed:", error));
    },
    drain() {
      draining = true;
    },
    async stopWork() {
      draining = true;
      await announcement?.stop();
      itemsBell.stop();
      await prWatch.stop();
      await stopPush?.();
      sideQuestions.close();
      execs.close();
      panels.close();
      runtimeLogins.close();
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
