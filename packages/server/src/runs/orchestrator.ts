/**
 * Decides which Runs exist and what they are given (docs/DESIGN.md §4.2, §4.5).
 *
 * One loop, whose every round is `pass`, asks the database what needs each agent and compares
 * it with the Runs that are live: it starts a Run, hands a live one its next
 * messages, ends an idle one that another conversation needs, and ends Runs
 * whose lease ran out. A message being sent or a Task changing only makes the
 * next pass come sooner. A Run is started only for an agent with unread messages it should answer (wake.ts:
 * `read_states`, `messages.mentions`, Task assignment), no active Run for them, no wait there after a failure (failures.ts), an
 * account not waiting for a usage limit (credentialLimits.ts), and a free slot.
 *
 * While a Run works, a message elsewhere is sent to it as an `[Pier inbox notice]` only when it would wake the agent,
 * would have woken it but for the hop limit, or is news where it follows (a Task workroom, a Doc, a person's reply in a
 * thread); a top-level channel message that does not call for the agent stays in its inbox. Its own Task's workroom goes to that Task's Run.
 *
 * An agent has one Run for everything that is not a Task, and one more for each
 * Task it has that needs it: what is said and done in the Task's workroom goes
 * to that Run alone, so Tasks are worked on side by side. Nothing here is remembered between passes except which daemons are
 * connected, so a restart loses nothing. Each pass leaves word of what it could not start and why (waitingWakes.ts),
 * for people to see, and a record of what it did and what waits (wakeTraces.ts); no pass reads either.
 *
 * Passes and daemon frames are handled one at a time, in arrival order. That is enough because one server process
 * owns all Runs.
 */

import { isDeepStrictEqual } from "node:util";

import { and, eq, gte, inArray, isNull, notInArray, sql } from "drizzle-orm";

import {
  ACTIVE_RUN_STATUSES,
  AT_WORK_RUN_STATUSES,
  AWAY_RUNS_FEATURE,
  CLAUDE_ACCOUNTS_FEATURE,
  CLAUDE_HANDOVER_FEATURE,
  DEFAULT_TASK_SLOTS,
  formatDuration,
  IDLE_REPORT_MS,
  isRunAtWork,
  RUN_LEASE_MS,
  type ActiveRunStatus,
  type ClaudeAccountsReport,
  type MessageDto,
  type RunEventFrame,
  type RunnerDrainingFrame,
  type RunnerDrainFrame,
  type RunnerPauseDto,
  type RunnerResponse,
  type RunnerReadyFrame,
  type RunReceivedFrame,
  type RunStartFrame,
  type RunStoppedFrame,
  type RunTurnEndFrame,
  type RunSteerRefusedFrame,
  type RunTurnStartFrame,
  type ServerFrame,
  type WorkspaceSettledFrame,
  taskRef,
  FRESH_SESSION_FEATURE,
  STEER_FEATURE,
  PANEL_RUN_FEATURE,
  TASK_REPO_LABEL,
  CLAUDE_ACCOUNT_UNCONFIRMED,
  SESSION_NOT_CARRIED,
} from "@pier/shared/protocol";

import { operations, timeTick } from "../slowOperations.ts";
import { isRootOfConversation, root, targetFor, visibleTo } from "../conversations/access.ts";
import { isFollowedByChoice } from "../conversations/readState.ts";
import type { DaemonConnection } from "../daemon/daemonHub.ts";
import type { DbPool, DbTx } from "../db/client.ts";
import { runnerKeyOf } from "../actors/handles.ts";
import { actors, conversations, messages, panelRuns, readStates, runners, runs, type SessionStart } from "../db/schema.ts";
import { appendMessage } from "../messages/appendMessage.ts";
import { markReadMessages, markReceived, type ReceiptChanges } from "../messages/receipts.ts";
import { composeDelivery } from "./composeDelivery.ts";
import { disabledRuntimesOf, slotCounter } from "./runnerConfig.ts";
import { createRunActivityRegistry, type RunActivityRegistry } from "./runActivity.ts";
import { liftPause, pauseColumns, pauseOf, protocolsOf, setPause, speaksWith, type LiftOutcome, type PauseChange, type PauseOutcome, type PauseToLift } from "./runnerPause.ts";
import { answeredBy, createWaitingWakesRegistry, detailOf, sourcesOf, waitingFor, waitsFor, type WaitCause, type WaitingWake, type WaitingWakesRegistry } from "./waitingWakes.ts";
import { forgetSettled } from "../obligations/owed.ts";
import { recallUnanswered } from "../obligations/recall.ts";
import { switchFinisher } from "../obligations/switch.ts";
import { createTraceRecorder, forgetOldTraces, sourcesHandedTo, type TraceEntry, type Wait } from "./wakeTraces.ts";
import { createAccountChoice, type ChoosingAgent, type ShownAccounts } from "./accountChoice.ts";
import { NO_ACCOUNT_USAGE, type AccountUsages } from "./accountUsage.ts";
import { accountOfRun, createClaudeAccounts, isOnAccount, type WantedAccount } from "./claudeAccounts.ts";
import { createUnconfirmedAccounts } from "./unconfirmedAccounts.ts";
import {
  clearLimit,
  credentialKeyOf,
  endLimitRunOutBy,
  limitedCredentials,
  limitNotice,
  reachedLimit,
  recordLimit,
  type LimitPolicy,
  type ReachedLimit,
} from "./credentialLimits.ts";
import {
  acknowledgeDeliveries,
  addPending,
  admittedAt,
  beganAnewInstead,
  advancesDeliveries,
  deliverySeqOf,
  DEFAULT_FRESH_SESSION_POLICY,
  endRun,
  handedInto,
  keepForRetry,
  lastSessionOf,
  NOT_CARRIED,
  lastDeliverySeq,
  recordContext,
  pendingOf,
  recordUsage,
  resumeDecision,
  shownIn,
  splitPending,
  takenInto,
  tooLargeForEveryWakes,
  type EndedRun,
  type FreshSessionPolicy,
} from "./runLifecycle.ts";
import { pastFailures, recordFailure, waitsAfterFailures, type FailurePolicy } from "./failures.ts";
import { taskPlacement, whoOffers, type StartsOn } from "./placement.ts";
import { runsToEnd } from "./runsToEnd.ts";
import { signOfLife } from "./runLease.ts";
import { workspaceSettled, workspacesToSettle } from "../tasks/workspaces.ts";
import { CURRENT_PRICE_VERSION } from "../usage/prices.ts";
import { fireDueWakes, WAKES_UNCHANGED, type WakesUnchanged } from "../wakes/wakes.ts";
import { quietTaskCheck, type BringsBack } from "../tasks/checkIn.ts";
import { wasPassedToTask } from "../messages/passToTask.ts";
import {
  DEFAULT_WAKE_DEPTH_LIMIT,
  findNeeds,
  isPassedToTask,
  isWorkroomOfTaskOf,
  readStateOf,
  type Need,
} from "./wake.ts";
import { agentsWokenBy } from "./notWoken.ts";
import { withActiveTarget } from "./activeTarget.ts";
import { letSteerGo, steerNamed, type SteeredRun } from "./namedSteer.ts";
import { createMakeWay, type LeavingRun, type LeavingRuns } from "./makeWay.ts";
import { channelRootOf, deliveryFrame, standsAs, stillCarried, stillOpen, stillPicks, stillWrites, taskAsItStands } from "./stillStands.ts";
import { DEFAULT_TALKS_PER_AGENT, othersAtRest, rootsOfThreads, seatsOf, threadsToPlace, toldInPassing, type Seat } from "./talkSeats.ts";
import { choiceIn, choicesOf, fullNamesOf, isChosen, startedWithColumns, writingWith, type AskedModel, type TaskModel } from "../tasks/taskModel.ts";

export interface OrchestratorConfig extends FailurePolicy, LimitPolicy {
  /** A Run that nothing is heard of for this long is ended as failed. */
  readonly leaseMs: number;
  /** How often a pass runs when nothing asks for one sooner. */
  readonly reconcileIntervalMs: number;
  /** A message this many hops into a chain of agents waking agents wakes nobody. */
  readonly wakeDepthLimit: number;
  /**
   * Runs at work at once per runtime on a machine: one, plus `task_slots` from the runner's config or this.
   * Runs for Tasks never take the last one, so an agent can always be reached outside its Tasks.
   */
  readonly defaultTaskSlots: number;
  /** In how many conversations outside its Tasks an agent may be at work at once (talkSeats.ts). */
  readonly talksPerAgent: number;
  /** When a session left cold with a large context is not resumed, and a new one starts instead. */
  readonly freshSession: FreshSessionPolicy;
  readonly now: () => Date;
}

export const DEFAULT_ORCHESTRATOR_CONFIG: OrchestratorConfig = {
  leaseMs: RUN_LEASE_MS,
  reconcileIntervalMs: 5_000,
  wakeDepthLimit: DEFAULT_WAKE_DEPTH_LIMIT,
  defaultTaskSlots: DEFAULT_TASK_SLOTS,
  talksPerAgent: DEFAULT_TALKS_PER_AGENT,
  freshSession: DEFAULT_FRESH_SESSION_POLICY,
  backoffBaseMs: 15_000,
  backoffMaxMs: 10 * 60_000,
  giveUpAfterFailures: 5,
  limitBackoffBaseMs: 60_000,
  limitBackoffMaxMs: 60 * 60_000,
  now: () => new Date(),
};

export interface OrchestratorOptions {
  readonly db: DbPool;
  /** Sends a frame to the runner's daemon. False when it has no connection. */
  readonly send: (runnerId: string, frame: ServerFrame) => boolean;
  readonly config?: Partial<OrchestratorConfig>;
  /** Settles once all else the runner's daemon said before `runner:ready` is recorded too. When it rejects, there is no welcome. */
  readonly beforeWelcome?: (runnerId: string) => Promise<void>;
  /** A Run started, ended, or changed between working and waiting. */
  readonly onRunsChanged?: () => void;
  /** Only what a Run at work is doing changed (`runActivity`). */
  readonly onRunActivity?: (run: { readonly id: string; readonly conversationId: string }) => void;
  /** The orchestrator itself posted into a conversation: the notice of a failed Run, an agent's wake that came due. */
  readonly onConversationUpdated?: (conversationId: string, said?: WakesUnchanged) => void;
  /** Whether a background process brings an agent back to its Task (background/backgroundWakes.ts): then Pier does not check in. */
  readonly bringsBack?: BringsBack;
  /** What Tasks show changed, by workroom: a daemon said what became of a worktree, or what waits there changed; some may be no Task's. */
  readonly onTasksChanged?: (workroomIds: readonly string[]) => void;
  /** Ephemeral per-Run activity summaries reported by connected daemons. */
  readonly runActivity?: RunActivityRegistry;
  /** What needs an agent but got no Run in the last pass, and why. */
  readonly waitingWakes?: WaitingWakesRegistry;
  /** An agent received or read messages meant for it: their receipts in the conversation changed. */
  readonly onReceiptsChanged?: (conversationId: string) => void;
  /** Something new was recorded of what messages led to (wakeTraces.ts). */
  readonly onTraced?: () => void;
  /** What the Claude accounts in an agent's order have used. Without it none is used. */
  readonly accountUsage?: AccountUsages;
}

/** What the daemon says again on its next connection unless a `runner:welcome` answered it: a welcome must mean it was recorded. */
const SAID_AGAIN: ReadonlySet<string> = new Set<OrchestratorFrame["type"]>(["runner:ready", "run:turn_start", "run:turn_end", "run:stopped"]);

type OrchestratorFrame =
  | RunnerReadyFrame
  | RunnerDrainingFrame
  | RunnerDrainFrame
  | RunEventFrame
  | RunReceivedFrame
  | RunTurnStartFrame
  | RunTurnEndFrame
  | RunSteerRefusedFrame
  | RunStoppedFrame
  | WorkspaceSettledFrame;

/** What a paused runner's daemon last said keeps it from coming to rest (`runner:drain`). */
export interface RunnerDrain {
  readonly pauseId: string;
  readonly busy: RunnerDrainFrame["busy"];
  readonly quiet: boolean;
  readonly reportedAt: Date;
}

export interface Orchestrator {
  /**
   * Handles a frame after those before it. `connection` is the one it came on, given up when the frame is one the
   * daemon sends again and could not be recorded; left out, it is taken to last until `runnerDisconnected`.
   */
  handleFrame(runnerId: string, frame: OrchestratorFrame, connection?: DaemonConnection): Promise<void>;
  runnerDisconnected(runnerId: string): void;
  /**
   * Pauses the runner (runnerPause.ts). Its daemon, if connected, is told after every frame already sent it,
   * and is sent no work from then on.
   */
  pauseRunner(runnerId: string, pause: { readonly id: string; readonly by: RunnerPauseDto["by"]; readonly reason: string }): Promise<PauseOutcome>;
  /** Lifts the runner's pause if it is the one asked for. A pass follows. */
  resumeRunner(runnerId: string, which: PauseToLift): Promise<LiftOutcome>;
  /**
   * Runs `work` in the queue where pauses change: it pauses a runner or lifts a pause in a transaction of its own,
   * which has committed when it resolves, and says which (an owner's approval of an admin agent's request, T-129).
   * The daemon hears of it then, as with `pauseRunner` and `resumeRunner`; when the work fails, nothing changed.
   */
  changePauseInOrder<T>(work: () => Promise<{ readonly value: T; readonly pause?: PauseChange | undefined }>): Promise<T>;
  /** Whether the runner is given work now: its daemon is connected and ready, speaks a protocol of the server's, and is neither shutting down nor paused. */
  acceptsWork(runnerId: string): boolean;
  /** Runtime changes commit between passes. Other dispatchers recheck the result immediately before sending. */
  changeRuntimeInOrder(work: () => Promise<RunnerResponse>): Promise<RunnerResponse>;
  runtimeEnabled(runnerId: string, runtime: string): boolean;
  /** While the runner is paused, which Runs its daemon last said keep it from coming to rest; undefined when it has not said. */
  drainOf(runnerId: string): RunnerDrain | undefined;
  /** The runner's runtime was signed in to another account (runtimeLogins.ts): its old account's waits end, in order with its frames. */
  accountSwitched(runnerId: string, runtime: string): Promise<void>;
  /**
   * A daemon said which Claude accounts are on its computer, in order with its frames (claudeAccounts.ts). Resolves to
   * the names whose sign-in is new, another or gone: what else is kept of those is to be dropped.
   */
  claudeAccountsReported(runnerId: string, report: ClaudeAccountsReport): Promise<readonly string[]>;
  /** Whether the runner's daemon, as now connected, can be told which Claude account to use. */
  knowsClaudeAccounts(runnerId: string): boolean;
  claudeAccountsShown(): Promise<ShownAccounts>;
  /** The account a turn of such an agent would be on there now, after reading what is missing of its usage (accountChoice.ts). */
  accountOn(runnerId: string, agent: ChoosingAgent): Promise<WantedAccount | undefined>;
  /** Only daemons that report a default can apply the owner's idle limit. */
  defaultIdleStopMinutes(runnerId: string): number | undefined;
  /** A message was stored. Running agents that should know are told; a pass follows. */
  messageSent(message: MessageDto): void;
  /** A Task was created or changed: whoever has it may need a Run. A pass follows. */
  taskChanged(): void;
  /** A Run was ended by someone else's transaction. Its daemon is told to stop its processes. */
  runEnded(run: Pick<EndedRun, "id" | "runnerId">): void;
  /** Runs one pass now and resolves when it is done. */
  reconcile(): Promise<void>;
  /** Starts the periodic passes. */
  start(): void;
  /** Resolves when the work in hand is done. Until `start` is called again, frames and requests for a pass are ignored. */
  stop(): Promise<void>;
}

interface LiveRun extends LeavingRun {
  readonly agentId: string;
  readonly status: ActiveRunStatus;
  /** How large its session's context was when its last root turn ended; null when unknown. */
  readonly lastContextTokens: number | null;
}

/** An agent as it works on what it is needed for: on a Task whose model was `chosen`, with that in place of its `own` (tasks/taskModel.ts). */
interface Agent extends ChoosingAgent, AskedModel {
  readonly id: string;
  readonly handle: string;
  readonly defaultRunnerId: string | null;
  readonly chosen: TaskModel | null;
  readonly own: AskedModel;
}

/**
 * What `serve` came to, besides what it did and recorded: something keeps the agent waiting, as people are shown
 * (waitingWakes.ts), or its Run here is at work and what agents said waits for the turn to end, which is only recorded.
 */
type Served =
  | { readonly kind: "wait"; readonly cause: WaitCause }
  | { readonly kind: "turn_in_flight"; readonly runId: string }
  | undefined;

const wait = (cause: WaitCause): Served => ({ kind: "wait", cause });

/** How often questions left unanswered are looked for. */
const RECALL_EVERY_MS = 30_000;

export function createOrchestrator({
  db,
  send,
  config: overrides,
  beforeWelcome,
  onRunsChanged,
  onRunActivity,
  onConversationUpdated,
  bringsBack,
  onTasksChanged,
  runActivity = createRunActivityRegistry(),
  waitingWakes = createWaitingWakesRegistry(),
  onReceiptsChanged,
  onTraced,
  accountUsage = NO_ACCOUNT_USAGE,
}: OrchestratorOptions): Orchestrator {
  const config: OrchestratorConfig = { ...DEFAULT_ORCHESTRATOR_CONFIG, ...overrides };
  const traces = createTraceRecorder({ db, now: () => config.now(), onRecorded: onTraced });
  /** When records older than a week were last forgotten. */
  let tracesForgottenAt = 0;
  /** When questions left unanswered were last looked for. */
  let recalledAt = 0;
  /** For this pass's turns to be done again: what each failed Run was handed, by Run. */
  let handed: ReadonlyMap<string, readonly string[]> = new Map();
  /**
   * Runners whose daemon has said `runner:ready` on its current connection: whether it said it is shutting down
   * (`runner:draining`), whether it speaks a protocol version of the server's, and its pause (runnerPause.ts).
   */
  // `drain`: its daemon's last `runner:drain` for the pause it is under now, on this connection (T-737). `leaving`: the
  // Runs it was told to end once at rest (makeWay.ts).
  type ReadyRunner = LeavingRuns & { disabled: readonly string[]; draining: boolean; speaks: boolean; idleDefault: number | undefined; freshSession: boolean; steers: boolean; pause: RunnerPauseDto | undefined; pauseKnown: boolean; drain?: RunnerDrain | undefined; knowsAccounts: boolean; carries: boolean; startsAway: boolean };
  const readyRunners = new Map<string, ReadyRunner>();
  const claudeAccounts = createClaudeAccounts(db);
  const unconfirmed = createUnconfirmedAccounts(db, () => config.now());
  let queue: Promise<unknown> = Promise.resolve();
  let timer: NodeJS.Timeout | undefined;
  let passWaiting = false;
  /** Set by `stop`: from then on nothing new is begun, because the database may be about to go away. */
  let stopped = false;

  const inOrder = <T>(work: () => Promise<T>): Promise<T> => {
    const result = queue.then(work);
    queue = result.catch(() => {});
    return result;
  };

  /**
   * A pause set or lifted has committed: the runner is given work, or not, accordingly, and its daemon is told. Called
   * in the queue, after whatever earlier passes and frames sent: what the daemon has when this arrives is all it gets.
   */
  const pauseChanged = (change: PauseChange): void => {
    const runner = readyRunners.get(change.runnerId);
    if (change.kind === "paused") {
      if (runner !== undefined) {
        if (runner.pause?.id !== change.pause.id) runner.drain = undefined;
        runner.pause = change.pause;
      }
      send(change.runnerId, { type: "runner:paused", pause: change.pause });
      onRunsChanged?.();
      return;
    }
    if (runner !== undefined) {
      runner.pause = undefined;
      runner.drain = undefined;
    }
    send(change.runnerId, { type: "runner:resumed" });
    onRunsChanged?.();
    requestPassInBackground();
  };

  /** Asks for a pass. Any number of requests made while one waits are served by that one. */
  const requestPass = (): Promise<void> => {
    if (stopped) return Promise.resolve();
    if (passWaiting) return queue.then(() => {});
    passWaiting = true;
    return inOrder(async () => {
      passWaiting = false;
      await timeTick("reconcile", pass);
    });
  };
  const requestPassInBackground = (): void => {
    requestPass().catch((error: unknown) => console.error("A reconcile pass failed:", error));
  };

  const leaseFrom = (now: Date): Date => new Date(now.getTime() + config.leaseMs);
  /** Why the runner takes no work now, if it does not: paused while connected (and by whom), or away, shutting down and the like. */
  const notTakingWork = (runnerId: string): Extract<WaitCause, { reason: "runner_offline" | "runner_paused" }> | undefined => {
    const runner = readyRunners.get(runnerId);
    if (runner === undefined || runner.draining || !runner.speaks || !runner.pauseKnown) return { reason: "runner_offline", runnerId };
    return runner.pause === undefined ? undefined : { reason: "runner_paused", runnerId, by: runner.pause.by };
  };
  const runtimeEnabled = (runnerId: string, runtime: string): boolean => {
    const runner = readyRunners.get(runnerId);
    return runner?.pauseKnown === true && !runner.disabled.includes(runtime);
  };
  const acceptsRuns = (runnerId: string): boolean => notTakingWork(runnerId) === undefined;
  /** Whether a turn of `runtime` on the runner may be steered into (T-1462): as a notice may reach it, by a daemon that says `steer`. */
  const steersInto = async (run: SteeredRun): Promise<boolean> =>
    acceptsRuns(run.runnerId) && readyRunners.get(run.runnerId)?.steers === true && (run.runtime === null || (runtimeEnabled(run.runnerId, run.runtime) && (await accountChoice.keeps(run))));

  const limitsNow = () => limitedCredentials(db, config.now());
  const accountChoice = createAccountChoice({
    accountsOn: claudeAccounts.on,
    offered: claudeAccounts.offered,
    whoOffers: (chosen) => whoOffers(db, chosen),
    usages: accountUsage,
    daemonKnows: (runnerId) => readyRunners.get(runnerId)?.knowsAccounts,
    carriesSessions: (runnerId) => readyRunners.get(runnerId)?.carries === true,
    takesWork: (runnerId) => acceptsRuns(runnerId) && runtimeEnabled(runnerId, "claude"),
    limitsNow,
    now: () => config.now(),
  });

  /**
   * Sends on the connection the runner said it was `ready` on, and on no later one, where the daemon has said how things
   * stand before this could reach it. False when that connection is gone.
   */
  const sendWhileReady = (runnerId: string, ready: ReadyRunner | undefined, ...frames: readonly ServerFrame[]): boolean => {
    if (ready === undefined || readyRunners.get(runnerId) !== ready) return false;
    if (frames.every((frame) => send(runnerId, frame))) return true;
    // Closing, and about to be reported gone: it takes nothing more.
    readyRunners.delete(runnerId);
    return false;
  };
  const { leave: askToLeave, makeWay } = createMakeWay({
    db, daemon: (runnerId) => readyRunners.get(runnerId), notTaking: notTakingWork, steersInto,
    send: (runnerId, frame) => sendWhileReady(runnerId, readyRunners.get(runnerId), frame),
  });
  const failUnsent = (runId: string): Promise<void> =>
    failRun(runId, "a delivery to it was lost with the connection", { countsAsFailure: false, code: "delivery_lost", by: "server" });

  // --- One pass ---

  /**
   * Runs that another transaction ended while `startRun` may still have been finishing its commit:
   * prevents sending `run:start` after `runEnded` already sent `run:stop`.
   */
  const recentlyEnded = new Set<string>();
  const checkInOnQuietTasks = quietTaskCheck(db, config.wakeDepthLimit, bringsBack);
  // Nobody is handed anything until the switch this server's release makes is made (obligations/switch.ts).
  const switchMade = switchFinisher(db, config.now());

  async function pass(): Promise<void> {
    await endRunsNoLongerWanted();
    await settleWorkspacesOfClosedTasks();
    await fireWakesThatAreDue();
    await forgetTracesOnceAnHour();

    if (!(await switchMade())) return;
    await recallNowAndThen();
    const unconfirmedAt = unconfirmed.waits();
    const needs = await findNeeds(db, config.wakeDepthLimit);
    if (needs.length === 0) return showWaiting([]);
    const agentIds = [...new Set(needs.map((need) => need.agentId))];
    handed = await handedToFailedRuns(needs);

    const agents = await db
      .select({
        id: actors.id,
        handle: actors.handle,
        runtime: actors.runtime,
        model: actors.model,
        effort: actors.effort,
        defaultRunnerId: actors.defaultRunnerId,
        claudeAccounts: actors.claudeAccounts,
      })
      .from(actors)
      .where(inArray(actors.id, agentIds));
    const liveRuns = await selectLiveRuns(inArray(runs.agentId, agentIds));
    const slots = slotCounter(db, config.defaultTaskSlots);
    const limited = await limitsNow();
    const waiting: WaitingWake[] = [];
    const waits: Wait[] = [];
    const hold = (wanted: readonly Need[], run: LiveRun | undefined, cause: WaitCause): void => {
      waiting.push(...waitingFor(wanted, cause));
      waits.push(...waitsFor(wanted, run, handed, cause.reason, detailOf(cause)));
    };

    // Where a turn failed, or its account was not confirmed, it waits to be done again; what needs the agent elsewhere does not wait with it.
    const waitsUntil = await waitsAfterFailures(db, config.now(), config.wakeDepthLimit);
    const ready = needs.filter((need) => {
      const until = waitsUntil(need);
      const cause = until === undefined ? unconfirmedAt(need) : ({ reason: "backoff", until } as const);
      if (cause !== undefined) hold([need], undefined, cause);
      return cause === undefined;
    });

    const taskIds = [...new Set(ready.flatMap((need) => need.taskId ?? []))];
    const choices = await choicesOf(db, taskIds);
    const placeOf = taskPlacement(db, taskIds, {
      startsAway: (runnerId) => readyRunners.get(runnerId)?.startsAway,
      notTaking: (runnerId) => notTakingWork(runnerId)?.reason,
      accountOn: (runnerId, agent) => accountChoice.of(runnerId, agent, limited),
      slots,
    });

    const rootOf = await rootsOfThreads(db, threadsToPlace(ready, liveRuns, config.talksPerAgent));
    // One Run serves a Task, and one each a conversation outside the agent's Tasks (talkSeats.ts).
    // In the order their oldest message has been waiting, so a full machine serves the longest wait first.
    for (const { wanted, run: theirs, beside } of seatsOf(ready, liveRuns, config.talksPerAgent, rootOf)) {
      const oldest = wanted[0];
      const itself = agents.find((candidate) => candidate.id === oldest?.agentId);
      if (itself === undefined || oldest === undefined) continue;
      const agent: Agent = writingWith(itself, choices.get(oldest.taskId ?? "") ?? null);
      let run = theirs;
      if (run !== undefined && !isChosen(run.startedWith, agent.chosen, agent.own)) {
        const making = await makeWay(run, agent.claudeAccounts, wanted);
        if (making !== undefined) {
          hold(wanted, run, making);
          continue;
        }
        await stopRun(run.id, "stopped", { reason: "other_model", for: oldest });
        run = undefined;
      }
      const place = run === undefined && oldest.taskId !== null ? await placeOf(agent, oldest.taskId) : { runnerId: agent.defaultRunnerId };
      if ("unfit" in place) {
        hold(wanted, run, place.unfit);
        continue;
      }
      // An account waiting for a limit begins no turn: what its agents have to do stays here until it may be used.
      const runnerId = run?.runnerId ?? place.runnerId;
      const account = await accountChoice.of(runnerId, { ...agent, needs: oldest.taskId === null ? null : choiceIn(run?.startedWith ?? agent) }, limited, run !== undefined && isRunAtWork(run.status) ? run : undefined);
      if (agent.runtime !== null && runnerId !== null && account?.limited !== undefined) {
        hold(wanted, run, { reason: "usage_limit", runnerId, runtime: agent.runtime, ...(account.account === undefined ? {} : { account: account.account }), until: account.limited.until });
        continue;
      }
      try {
        const served = await serve(agent, wanted, run, slots, account, { ...place, beside });
        if (served?.kind === "wait") hold(wanted, run, served.cause);
        // At work in one conversation: the others wait for its turn to end.
        else if (run !== undefined && isRunAtWork(run.status)) {
          const elsewhere = wanted.filter((need) => need.conversationId !== run.targetConversationId);
          waiting.push(...waitingFor(elsewhere, { reason: "busy", runId: run.id }));
          waits.push(...waitsFor(elsewhere, run, handed, "busy", { run_id: run.id }));
          if (served?.kind === "turn_in_flight") {
            const here = wanted.filter((need) => need.conversationId === run.targetConversationId);
            waits.push(...waitsFor(here, run, handed, "turn_in_flight", { run_id: run.id }));
          }
        }
      } catch (error) {
        // One agent's trouble must not keep the others waiting.
        console.error(`Reconciling @${agent.handle} failed:`, error);
      }
    }
    showWaiting(waiting);
    await traces.recordWaits(waits);
  }

  /** Only for the record: a failure to read it leaves a turn done again answering what is unread alone. */
  async function handedToFailedRuns(needs: readonly Need[]): Promise<ReadonlyMap<string, readonly string[]>> {
    const failedTurns = needs.flatMap(({ retry }) =>
      retry?.runId === undefined ? [] : [{ runId: retry.runId, from: retry.from, through: retry.through }],
    );
    try {
      return await sourcesHandedTo(db, failedTurns);
    } catch (error) {
      console.error("Reading what failed Runs were handed failed:", error);
      return new Map();
    }
  }

  async function forgetTracesOnceAnHour(): Promise<void> {
    const now = config.now().getTime();
    if (now - tracesForgottenAt < 60 * 60_000) return;
    tracesForgottenAt = now;
    try {
      await forgetOldTraces(db, config.now());
      await forgetSettled(db, config.now(), config.wakeDepthLimit);
    } catch (error) {
      console.error("Forgetting old records of what messages led to, or of who owed a response, failed:", error);
    }
  }

  /**
   * A question left unanswered for hours is asked again (obligations/recall.ts): looked for every `RECALL_EVERY_MS`, not
   * every pass. A failed turn it would drop as done with meanwhile holds nothing up: `findNeeds` and `waitsAfterFailures`
   * leave it out themselves.
   */
  async function recallNowAndThen(): Promise<void> {
    const now = config.now();
    if (now.getTime() - recalledAt < RECALL_EVERY_MS) return;
    for (const workroomId of await recallUnanswered(db, now, config.wakeDepthLimit)) onConversationUpdated?.(workroomId, WAKES_UNCHANGED);
    recalledAt = now.getTime();
  }

  function showWaiting(waiting: readonly WaitingWake[]): void {
    const changedIn = waitingWakes.replace(waiting);
    if (changedIn === undefined) return;
    onRunsChanged?.();
    onTasksChanged?.(changedIn);
  }

  /**
   * Serves what an agent is wanted for; says why not when it has to wait for something other than the next pass.
   * What it does is recorded as it takes effect, in order: an idle Run stopped, then a new one started or not, on `startsOn`.
   */
  async function serve(
    agent: Agent,
    wanted: readonly Need[],
    run: LiveRun | undefined,
    slots: ReturnType<typeof slotCounter>,
    account: WantedAccount | undefined,
    startsOn: StartsOn & Pick<Seat<LiveRun>, "beside">,
  ): Promise<Served> {
    const computer = run?.runnerId ?? startsOn.runnerId;
    if (computer !== null && agent.runtime !== null && readyRunners.get(computer)?.disabled.includes(agent.runtime)) {
      return wait({ reason: "runtime_disabled", runnerId: computer, runtime: agent.runtime });
    }
    const oldest = wanted[0] as Need;
    const held = computer === null || agent.runtime === null || account === undefined ? undefined : heldByAccount(computer, agent.runtime, account, run);
    if (held !== undefined) return wait(held);
    if (run === undefined) return startRun(agent, oldest, slots, account, startsOn);

    const here = wanted.find((need) => need.conversationId === run.targetConversationId);
    if (run.status === "idle") {
      if (here !== undefined) return deliverInto(run, agent, here, slots, { beside: startsOn.beside });
      // Its process is waiting in another conversation. That session ends; this one gets its own.
      await stopRun(run.id, "stopped", { reason: "other_conversation", for: oldest });
      return startRun(agent, oldest, slots, account, startsOn);
    }
    // At work. What a person says in its conversation reaches the turn in flight, and what its agent passes on to its Task;
    // what else agents say waits for the turn to end. Other conversations wait for their own Run.
    // A machine that is gone holds up all of it, this conversation too.
    if (here !== undefined) return deliverInto(run, agent, here, slots, { onlyIntoTurn: true });
    const notTaking = notTakingWork(run.runnerId);
    return notTaking === undefined ? undefined : wait(notTaking);
  }

  /**
   * What keeps the agent waiting by the account it is to use: the account cannot be used now, or its live Run is on
   * another, or on an earlier sign-in to the same. That Run makes way (makeWay.ts), and the next is on the account wanted.
   */
  function heldByAccount(runnerId: string, runtime: string, account: WantedAccount, run: LiveRun | undefined): WaitCause | undefined {
    const { unavailable: obstacle, ref, until } = account;
    const leaves = run !== undefined && !isOnAccount(account, run) ? run : undefined;
    if (obstacle === undefined && leaves === undefined) return undefined;
    const notTaking = notTakingWork(runnerId);
    if (notTaking !== undefined) return notTaking;
    if (obstacle !== undefined) return { reason: "account_unavailable", runnerId, runtime, account: ref?.name ?? "", obstacle, until };
    if (leaves === undefined) return undefined;
    askToLeave(leaves);
    return { reason: "busy", runId: leaves.id };
  }

  async function startRun(agent: Agent, need: Need, slots: ReturnType<typeof slotCounter>, account: WantedAccount | undefined, { runnerId, passedOver = {}, beside }: StartsOn & Pick<Seat<LiveRun>, "beside">): Promise<Served> {
    const { runtime, defaultRunnerId } = agent;
    const away = runnerId !== defaultRunnerId;
    if (runtime === null || runnerId === null || account === undefined) return wait({ reason: "no_runner" });
    const notTaking = notTakingWork(runnerId);
    if (notTaking !== undefined) return wait(notTaking);
    const ready = readyRunners.get(runnerId);
    const now = config.now();
    const forTask = need.taskId !== null;
    const full = await slots.full(runnerId, runtime, forTask);
    if (full !== undefined) return wait({ reason: full, runnerId, runtime });

    // The Task as the delivery shows it. The Run is created only if the Task still stands so.
    const task = need.taskId === null ? undefined : await taskAsItStands(db, need.taskId);
    if (need.taskId !== null && task === undefined) return;
    // Weighed before the delivery: a session that starts afresh is shown what it cannot remember.
    const last = await lastSessionOf(db, agent.id, need, runnerId, runtime, (run) => isOnAccount(account, run), await accountChoice.sourceOf(runnerId, agent));
    const { leave, givenUp } = await pastFailures(db, agent.id, need.conversationId, last);
    const deliveryFor = (sessionStart: SessionStart) =>
      composeDelivery(db, agent, need.conversationId, { wakeDepthLimit: config.wakeDepthLimit, firstOfRun: true, sessionStart, retry: need.retry, givenUp, beside });
    let decision = resumeDecision(last, now, config.freshSession, { leave });
    let delivery = await deliveryFor(decision.sessionStart);
    // Weighed again for what the delivery turned out to be: only wakes with a rule coming back are no reason to go on.
    if (delivery?.onlyEveryWakes === true && decision.resume !== undefined) {
      const fresher = resumeDecision(last, now, config.freshSession, { onlyEveryWakes: true });
      const anew = fresher.resume === undefined ? await deliveryFor(fresher.sessionStart) : undefined;
      // Something else may have come in meanwhile: then the session goes on with what it was to be given.
      if (anew?.onlyEveryWakes === true) [decision, delivery] = [fresher, anew];
    }
    if (delivery === undefined) return;
    const { resume, sessionStart, why } = decision;
    // On another account it goes on in a copy with an id of its own: the one it is copied from is never written down as this Run's.
    const from = resume === undefined ? undefined : last?.from;
    const askedName = (await fullNamesOf(db, [agent])).on(runnerId, account.ref?.name, agent) ?? null;
    const channelRootId = need.taskId === null ? await channelRootOf(db, need.conversationId) : undefined;
    const run = await db.transaction(async (tx) => {
      if (!(await stillOpen(tx, channelRootId))) return null;
      // Shared with any other Run starting for this agent, exclusive of `agent move` and a switch of runtime or account (admin.ts):
      // one made since the agent was read sends this Run to the next pass, on the new runner, runtime or account, with the
      // session found anew; one made later waits and finds this Run.
      const [stillHere] = await tx
        .select({ runnerId: actors.defaultRunnerId, runtime: actors.runtime, claudeAccounts: actors.claudeAccounts, archivedAt: actors.archivedAt, handle: actors.handle, formerHandles: actors.formerHandles })
        .from(actors)
        .where(eq(actors.id, agent.id))
        .for("share");
      if (stillHere?.runnerId !== defaultRunnerId || stillHere.runtime !== agent.own.runtime || !isDeepStrictEqual(stillHere.claudeAccounts, agent.claudeAccounts)) return null;
      // Archived since the need was found (actors/agentArchive.ts): it starts no Run.
      if (stillHere.archivedAt !== null) return null;
      if (task !== undefined) {
        // Locked as a change to the Task locks it: one made since it was read moves this Run to the next pass, with a
        // delivery put together anew; one made later waits for this Run, finds it, and ends it if it has to.
        const current = await taskAsItStands(tx, task.id, { lock: true });
        if (!standsAs(current, task, agent.chosen)) return null;
        // The need was found before the Task was read: it may have gone to someone else in between.
        if (current.assigneeId !== agent.id) return null;
      }
      // A turn to be done again may have been settled or dropped since the need was found, as when its Task was
      // set waiting: dropped with the Task locked above, so what is read here stands until this Run is created.
      if (need.retry !== undefined) {
        const [stillToDo] = await tx
          .select({ id: runs.id })
          .from(runs)
          .where(
            and(
              eq(runs.agentId, agent.id),
              eq(runs.targetConversationId, need.conversationId),
              need.taskId === null ? isNull(runs.taskId) : eq(runs.taskId, need.taskId),
              gte(runs.retryThrough, need.retry.through),
            ),
          )
          .limit(1);
        if (stillToDo === undefined) return null;
      }
      // Last: what the delivery carries may have gone with a thread the owner deleted since (T-1493).
      if (!(await stillCarried(tx, need.conversationId, delivery))) return null;
      const [created] = await tx
        .insert(runs)
        .values({
          agentId: agent.id,
          taskId: need.taskId,
          targetConversationId: need.conversationId,
          runnerId,
          credentialKey: account.key,
          // What its cost is worked out with, whatever the agent is set to later (usage/prices.ts).
          runtime,
          askedModel: agent.model,
          askedEffort: agent.effort,
          askedByTask: agent.chosen !== null,
          askedName,
          priceVersion: CURRENT_PRICE_VERSION,
          status: "starting",
          ...(away ? { away } : {}),
          turnBegan: false,
          leaseExpiresAt: leaseFrom(now),
          lastEventAt: now,
          startedAt: now,
          pendingDeliveries: { [need.conversationId]: pendingOf(delivery, now) },
          turnFrom: delivery.from,
          wakeDepth: delivery.wakeDepth,
          sessionStart,
          // The session it continues, until its runtime names its own: should this Run end before its first turn
          // does, the next one weighs this session, unknown as of now, and not an older Run's account of it.
          ...(resume === undefined || from !== undefined ? {} : { runtimeSessionId: resume }),
        })
        .returning({ id: runs.id });
      if (created === undefined) throw new Error("Creating a Run returned no row");
      // Its names as they stand under the lock: a rename waits for this Run, or this Run for the rename (actors/handles.ts).
      return { id: created.id, names: { handle: stillHere.handle, formerHandles: stillHere.formerHandles } };
    });
    if (run === null || recentlyEnded.has(run.id)) return;
    if (why !== undefined) console.info(`@${agent.handle}${task === undefined ? "" : ` ${taskRef(task.taskNumber)}`}: ${why}`);
    const idle = slots.take(runnerId, runtime, forTask);
    onRunsChanged?.();

    const start: RunStartFrame = {
      type: "run:start",
      ...(idle === null || ready?.idleDefault === undefined ? {} : { idle_stop_minutes: idle }),
      run_id: run.id,
      // The handle its directory and memory are kept under on runners: the first it had.
      agent_handle: runnerKeyOf(run.names),
      ...(runnerKeyOf(run.names) === run.names.handle ? {} : { current_handle: run.names.handle }),
      runtime,
      ...(agent.model === null ? {} : { model: agent.model }),
      ...(agent.effort === null ? {} : { effort: agent.effort }),
      ...(resume === undefined ? {} : { resume }),
      ...(account.ref === undefined ? {} : { claude_account: account.ref }),
      ...(from === undefined ? {} : { resume_account: from }),
      ...(task === undefined ? {} : { task_ref: taskRef(task.taskNumber) }),
      ...(task?.labels[TASK_REPO_LABEL] === undefined ? {} : { repo: task.labels[TASK_REPO_LABEL] }),
      ...(away ? { away } : {}),
    };
    const told = sendWhileReady(runnerId, ready, start, deliveryFrame(run.id, delivery));
    await traces.record([
      {
        step: "run_started",
        agentId: agent.id,
        conversationId: need.conversationId,
        runId: run.id,
        deliverySeq: deliverySeqOf(delivery.pending),
        sources: answeredBy(need, delivery, handed),
        detail: {
          runner_id: runnerId,
          resumed: resume !== undefined,
          ...(account.ref === undefined ? {} : { account: account.ref.name }),
          ...(from === undefined ? {} : { from_account: from.name }),
          from_human: delivery.fromHuman,
          wake_depth: delivery.wakeDepth,
          ...(task === undefined ? {} : { task_ref: taskRef(task.taskNumber) }),
          ...(need.retry === undefined ? {} : { retry: need.retry.reason }),
          ...(away ? { away } : {}),
          ...(Object.keys(passedOver).length === 0 ? {} : { passed_over: passedOver }),
        },
      },
    ]);
    if (told) return undefined;
    await failUnsent(run.id);
    return wait({ reason: "runner_offline", runnerId });
  }

  async function deliverInto(
    run: LiveRun,
    agent: Agent,
    need: Need,
    slots: ReturnType<typeof slotCounter>,
    options: { readonly onlyIntoTurn?: boolean; readonly beside?: readonly string[] | undefined } = {},
  ): Promise<Served> {
    const notTaking = notTakingWork(run.runnerId);
    if (notTaking !== undefined) return wait(notTaking);
    const ready = readyRunners.get(run.runnerId);
    const conversationId = run.targetConversationId;
    const startsTurn = run.status === "idle";
    const forTask = run.taskId !== null;
    // What the rows the need was found by tell already is not read again to put together a delivery nobody gets (T-1748).
    // A turn to be done again is another matter: what it is given goes by more than those rows.
    if (need.retry === undefined) {
      const given = run.pending[conversationId]?.delivered ?? 0;
      if (need.causes.every((cause) => cause.convSeq <= given)) return undefined;
      if (options.onlyIntoTurn === true && (need.lastIntoTurn ?? 0) <= given) return { kind: "turn_in_flight", runId: run.id };
      if (startsTurn && agent.runtime !== null) {
        const full = await slots.full(run.runnerId, agent.runtime, forTask);
        if (full !== undefined) return wait({ reason: full, runnerId: run.runnerId, runtime: agent.runtime });
      }
    }
    // A new session is shown how the Task or the Doc stands, as the first one of a Run is.
    const deliveryFor = (sessionStart?: SessionStart) =>
      composeDelivery(db, agent, conversationId, {
        wakeDepthLimit: config.wakeDepthLimit, alreadyPending: run.pending[conversationId]?.delivered, firstOfRun: sessionStart !== undefined, sessionStart, retry: need.retry, beside: options.beside, namedPending: run.pending[conversationId]?.named?.map((message) => message.id),
      });
    let delivery = await deliveryFor();
    if (delivery === undefined) return;
    if (options.onlyIntoTurn === true && !delivery.goesIntoTurn) return { kind: "turn_in_flight", runId: run.id };

    // An idle session too large to be given only wakes with a rule coming back (`resumeDecision`): its daemon is asked to
    // begin the turn in a new one, which it does only when nothing of the old one's is running. Nothing held for the
    // turn in flight: the Run is idle, and a delivery that waits for its turn goes with it.
    let freshSession = false;
    const daemonHeeds = ready?.freshSession === true;
    if (startsTurn && delivery.onlyEveryWakes && run.pending[conversationId] === undefined && daemonHeeds && tooLargeForEveryWakes(run.lastContextTokens, config.freshSession)) {
      const anew = await deliveryFor("fresh_cold");
      if (anew?.onlyEveryWakes === true) [delivery, freshSession] = [anew, true];
    }
    if (startsTurn) {
      if (agent.runtime === null) return undefined;
      const full = await slots.full(run.runnerId, agent.runtime, forTask);
      if (full !== undefined) return wait({ reason: full, runnerId: run.runnerId, runtime: agent.runtime });
    }

    const now = config.now();
    const channelRootId = run.taskId === null ? await channelRootOf(db, conversationId) : undefined;
    const updated = await db.transaction(async (tx) => {
      if (!(await stillOpen(tx, channelRootId))) return [];
      // The Run's row before what the delivery carries, in the order a thread's deletion locks them (T-1493).
      const [stillLive] = await tx.select({ pending: runs.pendingDeliveries }).from(runs).where(and(eq(runs.id, run.id), eq(runs.status, run.status))).for("update");
      if (stillLive === undefined) return [];
      if (!(await stillPicks(tx, agent.id, agent.claudeAccounts)) || !(await stillWrites(tx, run.id))) return [];
      const earlier = stillLive.pending[conversationId]; // As it stands under the lock: a steer may be new in it (namedSteer.ts).
      if (!(await stillCarried(tx, conversationId, delivery))) return [];
      return tx
        .update(runs)
        .set({
          pendingDeliveries: { ...stillLive.pending, [conversationId]: addPending(earlier, startsTurn ? pendingOf(delivery, now) : handedInto(pendingOf(delivery, now), delivery.from)) },
          wakeDepth: delivery.wakeDepth,
          leaseExpiresAt: leaseFrom(now),
          ...(startsTurn ? { status: "running" as const } : {}),
          ...(earlier === undefined ? { turnFrom: delivery.from } : {}),
        })
        .where(and(eq(runs.id, run.id), eq(runs.status, run.status)))
        .returning({ id: runs.id });
    });
    if (updated.length === 0) return;
    if (startsTurn && agent.runtime !== null) slots.take(run.runnerId, agent.runtime, forTask);
    if (startsTurn) onRunsChanged?.();

    const told = sendWhileReady(run.runnerId, ready, deliveryFrame(run.id, delivery, { freshSession }));
    if (freshSession) console.info(`@${agent.handle}: a new session asked of Run ${run.id}: woken only by its own --every wake, context ${run.lastContextTokens} tokens`);
    await traces.record([
      {
        step: "delivered",
        agentId: agent.id,
        conversationId,
        runId: run.id,
        deliverySeq: deliverySeqOf(delivery.pending),
        sources: answeredBy(need, delivery, handed),
        detail: {
          starts_turn: startsTurn,
          ...(freshSession ? { fresh_session: true } : {}),
          from_human: delivery.fromHuman,
          wake_depth: delivery.wakeDepth,
          ...(need.retry === undefined ? {} : { retry: need.retry.reason }),
        },
      },
    ]);
    // A Run in a turn is left as it is: that turn may have ended, or end, well, and its end comes before the
    // `runner:ready` by which the delivery is found lost. Ended now, it would have its turn done again.
    if (told || !startsTurn) return undefined;
    await failUnsent(run.id);
    return wait({ reason: "runner_offline", runnerId: run.runnerId });
  }

  /**
   * Ends a Run that is still wanted by nobody, and has its daemon stop the processes. `why` is for the record: what
   * the Run was ended for, and the need it made way for.
   */
  async function stopRun(
    runId: string,
    status: "stopped" | "fenced",
    why: { readonly reason: string; readonly for?: Need; readonly onlyAtRest?: true },
  ): Promise<void> {
    const ended = await db.transaction(async (tx) => {
      // Given a turn meanwhile, it goes on.
      if (why.onlyAtRest && (await tx.select({ id: runs.id }).from(runs).where(and(eq(runs.id, runId), eq(runs.status, "idle"))).for("update")).length === 0) return undefined;
      return endRun(tx, runId, status, config.now());
    });
    runActivity.clear(runId);
    if (ended === undefined) return;
    send(ended.runnerId, { type: "run:stop", run_id: runId, reason: "requested" });
    onRunsChanged?.();
    await traces.record([
      {
        step: "run_stopped",
        reason: why.reason,
        agentId: ended.agentId,
        conversationId: ended.targetConversationId,
        runId,
        sources: why.for === undefined ? [] : sourcesOf(why.for, undefined),
        detail: { by: "server", ...(why.for === undefined ? {} : { for_conversation_id: why.for.conversationId }) },
      },
    ]);
  }

  /**
   * Ends a Run as failed. A turn in flight is done again by a new Run, after a wait when the failure counts
   * (failures.ts). Without a turn in flight there was nothing to fail at; a limit of the account's makes the account wait.
   */
  async function failRun(
    runId: string,
    reason: string,
    how: {
      readonly countsAsFailure: boolean;
      readonly limit?: ReachedLimit;
      /** For the record: a short name for the failure, and who decided it was one. */
      readonly code: string;
      readonly by: "server" | "daemon" | "runtime";
    },
  ): Promise<void> {
    const now = config.now();
    const { ended, toldConversation } = await db.transaction(async (tx) => {
      const run = await endRun(tx, runId, "failed", now);
      if (run === undefined) return { ended: run, toldConversation: false };
      const inFlight = Object.keys(run.pending).length > 0;
      if (inFlight) await keepForRetry(tx, run, reason);
      if (how.limit !== undefined) return { ended: run, toldConversation: await accountLimited(tx, run, how.limit, now) };
      const counts = how.countsAsFailure && inFlight;
      return { ended: run, toldConversation: counts && (await recordFailure(tx, run, reason, config, now)) };
    });
    runActivity.clear(runId);
    if (ended === undefined) return;
    send(ended.runnerId, { type: "run:stop", run_id: runId, reason: "ended" });
    onRunsChanged?.();
    if (toldConversation) onConversationUpdated?.(ended.targetConversationId, WAKES_UNCHANGED);
    await traces.record([
      {
        step: "failed",
        reason: how.code,
        agentId: ended.agentId,
        conversationId: ended.targetConversationId,
        runId,
        detail: {
          by: how.by,
          why: reason,
          turn_in_flight: Object.keys(ended.pending).length > 0,
          ...(how.limit === undefined ? {} : { limit: how.limit.failure }),
        },
      },
    ]);
  }

  /**
   * The account of the Run reached a limit. The Run's conversation is told the first time in a row, and again when
   * it is reached anew with a reset the runtime reported, as that says how long it now waits; not when other turns
   * reach it while the account waits, nor when Pier's own wait runs out into the same limit. Resolves to whether
   * it was told.
   */
  async function accountLimited(tx: DbTx, run: EndedRun, limit: ReachedLimit, now: Date): Promise<boolean> {
    const credential = limit.accountSwitched === true ? undefined : await accountOfRun(tx, run.id);
    if (credential === undefined) return false;
    const recorded = await recordLimit(tx, credential, limit, config, now);
    if (!recorded.fresh || (recorded.strikes > 1 && !recorded.resetReported)) return false;
    await appendMessage(tx, {
      conversationId: run.targetConversationId,
      senderId: run.agentId,
      kind: "event",
      content: await limitNotice(tx, run.agentId, credential, limit, recorded),
      // As the notice of a failed Run: the owner should see it, and no agent must have read it before posting.
      countsUnread: true,
      breaksFreshness: false,
    });
    return true;
  }

  async function endRunsNoLongerWanted(): Promise<void> {
    // Not that its daemon stopped, which nobody knows: a Run in a turn is reported only when its runtime does something.
    const unheard = `no update arrived for this Run by its deadline, normally at least ${formatDuration(config.leaseMs / 1_000)}`;
    for (const { id, reason } of await runsToEnd(db, config.now())) {
      if (reason === "lease_expired") await failRun(id, unheard, { countsAsFailure: true, code: reason, by: "server" });
      else await stopRun(id, reason === "task_closed" ? "stopped" : "fenced", { reason });
    }
  }

  /**
   * Posts the event of each wake whose time has come, where the agent set it, and checks in on open Tasks nothing
   * would bring their agent back to (tasks/checkIn.ts). The rest of this pass then finds each like any message
   * that needs an agent. A time that came while the server was down is found by the next pass that runs; whether
   * a daemon is connected or a slot is free plays no part here.
   */
  async function fireWakesThatAreDue(): Promise<void> {
    const posted = [...(await fireDueWakes(db, config.now())), ...(await checkInOnQuietTasks(config.now()))];
    for (const conversationId of posted) onConversationUpdated?.(conversationId);
  }

  /**
   * Has each daemon that takes work look at the worktrees of Tasks that are closed and at rest. Asked again each
   * pass until it answers; a paused one is asked once it is resumed, since settling changes its files.
   */
  async function settleWorkspacesOfClosedTasks(): Promise<void> {
    for (const { runnerId, frame } of await workspacesToSettle(db, [...readyRunners.keys()].filter(acceptsRuns))) send(runnerId, frame);
  }

  async function settled(runnerId: string, frame: WorkspaceSettledFrame): Promise<void> {
    const workroomId = await db.transaction((tx) => workspaceSettled(tx, runnerId, frame));
    if (workroomId === undefined) return;
    onConversationUpdated?.(workroomId, WAKES_UNCHANGED);
    onTasksChanged?.([workroomId]);
  }

  function selectLiveRuns(where: ReturnType<typeof and>): Promise<LiveRun[]> {
    return db
      .select({
        id: runs.id,
        agentId: runs.agentId,
        taskId: runs.taskId,
        runnerId: runs.runnerId,
        targetConversationId: runs.targetConversationId,
        status: sql<ActiveRunStatus>`${runs.status}`,
        pending: runs.pendingDeliveries,
        lastContextTokens: runs.lastContextTokens,
        credentialKey: runs.credentialKey,
        startedAt: runs.startedAt,
        startedWith: startedWithColumns,
      })
      .from(runs)
      .where(and(where, inArray(runs.status, ACTIVE_RUN_STATUSES)))
      .then((rows) => rows.map(withActiveTarget));
  }

  // --- What daemons report ---

  async function runnerReady(
    runnerId: string,
    {
      active_run_ids: activeRunIds,
      received_through: receivedThrough,
      run_activities: runActivities,
      runner_version: version,
      default_idle_stop_minutes: idleDefault,
      build_sha: buildSha,
      protocols,
      features,
    }: RunnerReadyFrame,
  ): Promise<void> {
    // Ready from now on, so that a disconnect while the database is asked removes it for good. A daemon that said it
    // is shutting down and connects again has thought better of it; a pause stays, and until it is read, the runner
    // takes nothing, not even what is sent outside the queue.
    const freshSession = features?.includes(FRESH_SESSION_FEATURE) === true;
    const steers = features?.includes(STEER_FEATURE) === true;
    const ready: ReadyRunner = { disabled: [], idleDefault, draining: false, speaks: speaksWith(protocolsOf(protocols)), freshSession, steers, knowsAccounts: features?.includes(CLAUDE_ACCOUNTS_FEATURE) === true, carries: features?.includes(CLAUDE_HANDOVER_FEATURE) === true, startsAway: features?.includes(AWAY_RUNS_FEATURE) === true, leaving: new Set(), lastWords: new Set(), pause: undefined, pauseKnown: false };
    readyRunners.set(runnerId, ready);
    const [row] = await db
      .update(runners)
      .set({ lastSeenAt: config.now(), version, buildSha: buildSha ?? null, protocols: protocols === undefined ? null : [...protocols] })
      .where(eq(runners.id, runnerId))
      .returning({ ...pauseColumns, config: runners.config });
    const pause = row === undefined ? undefined : pauseOf(row);
    ready.disabled = disabledRuntimesOf(row?.config);
    ready.pause = pause;
    ready.pauseKnown = true;

    // Runs the server thinks are live here and the daemon does not have: lost with a daemon that died.
    const lost = await selectLiveRuns(
      and(eq(runs.runnerId, runnerId), activeRunIds.length === 0 ? undefined : notInArray(runs.id, [...activeRunIds])),
    );
    for (const run of lost) await failRun(run.id, "its daemon restarted", { countsAsFailure: false, code: "daemon_restarted", by: "server" });

    // Runs the daemon has, but not everything they were sent: a delivery was recorded as given to a turn and
    // went out as the connection was lost. No turn will end for it, so the Run would wait for good, and the
    // messages count as handed over. The Run is ended; the next pass gives them to a new one.
    if (receivedThrough !== undefined) {
      for (const run of await selectLiveRuns(eq(runs.runnerId, runnerId))) {
        if (lastDeliverySeq(run.pending) > (receivedThrough[run.id] ?? 0)) await failUnsent(run.id);
      }
    }

    const live = await selectLiveRuns(eq(runs.runnerId, runnerId));
    const supportsPanels = features?.includes(PANEL_RUN_FEATURE) === true;
    const livePanels = supportsPanels
      ? await db
          .select({ id: panelRuns.id })
          .from(panelRuns)
          .where(and(eq(panelRuns.runnerId, runnerId), eq(panelRuns.status, "running")))
      : [];
    await beforeWelcome?.(runnerId);
    // Gone meanwhile: a welcome would answer the next connection, for frames of it that are still to be recorded.
    if (readyRunners.get(runnerId) !== ready) return;
    const liveAtWork = new Set(live.filter((run) => isRunAtWork(run.status)).map((run) => run.id));
    if (runActivity.reconcileRunner(runnerId, liveAtWork, runActivities)) onRunsChanged?.();
    sendWhileReady(runnerId, ready, {
      type: "runner:welcome",
      live_run_ids: live.map((run) => run.id),
      idle_report_ms: IDLE_REPORT_MS,
      ...(supportsPanels ? { live_panel_run_ids: livePanels.map((r) => r.id) } : {}),
      ...(pause === undefined ? {} : { pause }),
    });
  }

  /** The Run is alive: its lease is renewed when due (runLease.ts), and one starting is at work. A Run that has ended is told so. */
  async function runAlive(runnerId: string, frame: RunEventFrame): Promise<void> {
    const { run_id: runId } = frame;
    const run = await signOfLife(db, runnerId, runId, config.now(), config.leaseMs);
    if (run === undefined) {
      runActivity.clear(runId, runnerId);
      send(runnerId, { type: "run:stop", run_id: runId, reason: "ended" });
      return;
    }
    const activityChanged =
      run.status === "running"
        ? runActivity.recordEvent(runnerId, runId, { summary: frame.summary, lastActivityAt: frame.last_activity_at })
        : runActivity.clear(runId, runnerId);
    if (run.started || (activityChanged && run.status !== "running")) onRunsChanged?.();
    else if (activityChanged && run.conversationId !== null) onRunActivity?.({ id: runId, conversationId: run.conversationId });
  }

  /**
   * The daemon says a turn of the Run began. A Run starting or at rest is at work from now on, until its `run:turn_end`,
   * and counts among the runtime's slots: the turn may have begun with a notice, of which the server keeps no
   * account. One the server put to work already is, and one that has ended hears so at its next sign of life.
   */
  async function turnStarted(runnerId: string, { run_id: runId, turn_seq: turnSeq }: RunTurnStartFrame): Promise<void> {
    const now = config.now();
    const atWork = await db
      .update(runs)
      .set({ status: "running", leaseExpiresAt: leaseFrom(now), lastEventAt: now })
      .where(and(eq(runs.id, runId), eq(runs.runnerId, runnerId), inArray(runs.status, ["idle", "starting"])))
      .returning({ id: runs.id });
    if (atWork.length > 0) onRunsChanged?.();
    // Apart from that: a sign of life may have come first and put the Run to work, which is no turn. Never once it is over.
    await db.update(runs).set({ turnBegan: true }).where(and(eq(runs.id, runId), eq(runs.runnerId, runnerId), sql`${runs.turnBegan} IS NOT TRUE`, inArray(runs.status, ACTIVE_RUN_STATUSES)));

    // Recorded whatever the server had made of the Run's status: one it put to work itself begins its turn here too.
    // From a daemon that does not number its turns, only a turn that put the Run to work is known to be a new one.
    if (turnSeq === undefined && atWork.length === 0) return;
    const [run] = await db
      .select({ agentId: runs.agentId, conversationId: runs.targetConversationId })
      .from(runs)
      .where(and(eq(runs.id, runId), eq(runs.runnerId, runnerId)));
    if (run === undefined) return;
    await traces.record([
      {
        step: "turn_start",
        agentId: run.agentId,
        conversationId: run.conversationId,
        runId,
        turnSeq,
        ...(turnSeq === undefined ? {} : { dedupeKey: `turn_start ${runId} ${turnSeq}` }),
      },
    ]);
  }

  async function turnEnded(runnerId: string, frame: RunTurnEndFrame): Promise<void> {
    const now = config.now();
    const ok = frame.outcome === "ok";
    const receipts: ReceiptChanges = new Set();
    const { wasLive, known } = await db.transaction(async (tx) => {
      const [run] = await tx
        .select({ agentId: runs.agentId, taskId: runs.taskId, conversationId: runs.targetConversationId, status: runs.status, pending: runs.pendingDeliveries })
        .from(runs)
        .where(and(eq(runs.id, frame.run_id), eq(runs.runnerId, runnerId)))
        .for("update");
      if (run === undefined) return { wasLive: false, known: undefined };
      const facts = { agentId: run.agentId, outsideTasks: run.taskId === null, conversationId: run.conversationId, advances: false, through: lastDeliverySeq(run.pending) };
      const live = (ACTIVE_RUN_STATUSES as readonly string[]).includes(run.status);
      // Usage is real whatever became of the Run; a turn of its own is kept only while it is alive, so a runner
      // cannot keep adding turns to a Run long over.
      const { repeated } = await recordUsage(
        tx,
        frame.run_id,
        { usage: frame.usage, byModel: frame.by_model, model: frame.model, turnSeq: live ? frame.turn_seq : undefined, endedAt: frame.ended_at },
        frame.runtime_session_id,
        now,
      );
      await recordContext(tx, frame.run_id, {
        runtimeSessionId: frame.runtime_session_id,
        contextTokens: frame.context_tokens,
        endedAt: frame.ended_at,
      });
      if (!live) return { wasLive: false, known: facts };

      if (ok) {
        // A delivery sent as the turn was ending reached the daemon after it: the turn was not given it,
        // and it began a turn of its own. Until that one ends the Run is at work, with the delivery still to settle.
        // What steers listed counts once the end names them settled, and comes on while a turn the runtime began runs them (T-1462).
        const { given, toCome, later } =
          frame.delivered_through === undefined ? { given: run.pending, toCome: {}, later: {} } : splitPending(run.pending, frame.delivered_through, { ...frame, repeated });
        // Asked before they count as given: a report of the turn's end that the daemon repeats moves nothing.
        const advances = await advancesDeliveries(tx, run.agentId, given);
        facts.advances = advances;
        await acknowledgeDeliveries(tx, run.agentId, given, { markRead: true, receipts, runId: frame.run_id, ending: { toCome: later, endedAt: frame.ended_at } });
        // What this turn was shown in full it has read, wherever the read cursor stands. Not what an earlier turn
        // that failed was shown: that turn's record went with its Run.
        await markReadMessages(tx, run.agentId, shownIn(given), receipts);
        // A turn that was given something shows that its account may be used: every agent on it may start turns again.
        // Not on a repeated report of the turn's end, nor by a turn at work since before the account's wait ran out.
        if (advances && frame.account_switched !== true) {
          const credential = await accountOfRun(tx, frame.run_id);
          if (credential !== undefined) await endLimitRunOutBy(tx, credential.key, admittedAt(given) ?? credential.startedAt);
        }
        await tx
          .update(runs)
          .set({
            status: Object.keys(toCome).length > 0 ? "running" : "idle",
            pendingDeliveries: toCome,
            // The turn that delivery began starts where the one that ended was given up to.
            ...(Object.keys(toCome).length > 0 && frame.delivered_through !== undefined ? { turnFrom: frame.delivered_through } : {}),
            leaseExpiresAt: leaseFrom(now),
            lastEventAt: now,
          })
          .where(eq(runs.id, frame.run_id));
      }
      return { wasLive: true, known: facts };
    });
    if (known !== undefined) await recordTurnEnd(frame, known, wasLive);

    if (wasLive && ok) {
      runActivity.clear(frame.run_id);
      onRunsChanged?.();
      // Several were at work side by side: of those at rest outside its Tasks the agent keeps the last.
      if (config.talksPerAgent > 1 && known?.outsideTasks) for (const id of await othersAtRest(db, frame.run_id, known.agentId)) await stopRun(id, "stopped", { reason: "idle", onlyAtRest: true });
    }
    for (const conversationId of receipts) onReceiptsChanged?.(conversationId);
    if (wasLive && !ok) {
      // A turn that did not end well ends its Run: what it was given is tried again by a new one, after a wait.
      const said = frame.reason === undefined || frame.reason === "" ? undefined : await claudeAccounts.withoutDetails(runnerId, frame.reason);
      const limit = reachedLimit(frame, said);
      // Nothing ran: the turn is done again at once, in a new session that is told what this one was to know.
      const notCarried = frame.error_class === SESSION_NOT_CARRIED;
      if (notCarried) {
        console.info(`Run ${frame.run_id} begins anew on its account: ${frame.reason}`);
        await db.transaction((tx) => beganAnewInstead(tx, frame.run_id));
      }
      // Nothing ran here either, but the session stays: the turn is done again in it, after a while.
      const notSaid = frame.error_class === CLAUDE_ACCOUNT_UNCONFIRMED;
      if (notSaid) await unconfirmed.refused(frame.run_id);
      const why = notCarried ? NOT_CARRIED : [frame.error_class, said].filter((part) => part !== undefined && part !== "").join(": ");
      await failRun(frame.run_id, why === "" ? `the turn ended ${frame.outcome}` : why, {
        countsAsFailure: !notCarried && !notSaid,
        ...(limit === undefined ? {} : { limit }),
        code: frame.error_class ?? `turn_${frame.outcome}`,
        by: "runtime",
      });
    }
  }

  /**
   * The Run's runtime took a delivery: its messages meant for the agent are received, and the turn has it, should it be
   * stopped (stopRun.ts). Both take the Run's row first: once stopped, what was not said to be taken is owed already.
   */
  async function runReceived(runnerId: string, frame: RunReceivedFrame): Promise<void> {
    const receipts: ReceiptChanges = new Set();
    const run = await db.transaction(async (tx) => {
      const [live] = await tx
        .select({ agentId: runs.agentId, conversationId: runs.targetConversationId, pending: runs.pendingDeliveries })
        .from(runs)
        .where(and(eq(runs.id, frame.run_id), eq(runs.runnerId, runnerId), inArray(runs.status, ACTIVE_RUN_STATUSES)))
        .for("update");
      if (live === undefined) return undefined;
      const pendingDeliveries = takenInto(live.pending, { deliverySeq: frame.delivery_seq, messageIds: frame.message_ids });
      if (pendingDeliveries !== undefined) await tx.update(runs).set({ pendingDeliveries }).where(eq(runs.id, frame.run_id));
      await markReceived(tx, live.agentId, frame.message_ids, receipts);
      return live;
    });
    for (const conversationId of receipts) onReceiptsChanged?.(conversationId);
    if (run === undefined || frame.message_ids.length === 0) return;
    // Only what the runtime was shown in full: a message left out for its length is not among them.
    await traces.record([
      {
        step: "received",
        agentId: run.agentId,
        conversationId: run.conversationId,
        runId: frame.run_id,
        deliverySeq: frame.delivery_seq,
        sources: frame.message_ids,
        dedupeKey:
          frame.delivery_seq === undefined
            ? `received ${frame.run_id} ${frame.message_ids.length} ${frame.message_ids[0]} ${frame.message_ids.at(-1)}`
            : `received ${frame.run_id} ${frame.delivery_seq}`,
      },
    ]);
  }

  /**
   * Records the end of a turn once, however often the daemon reports it: by its number, or else by when it ended.
   * From a daemon that says neither, only an end that settled something or failed the Run is known to be new.
   */
  async function recordTurnEnd(
    frame: RunTurnEndFrame,
    run: { readonly agentId: string; readonly conversationId: string | null; readonly advances: boolean; readonly through: number },
    wasLive: boolean,
  ): Promise<void> {
    const dedupeKey =
      frame.turn_seq !== undefined
        ? `turn_end ${frame.run_id} ${frame.turn_seq}`
        : frame.ended_at !== undefined
          ? `turn_end ${frame.run_id} at ${frame.ended_at}`
          : undefined;
    if (dedupeKey === undefined && !(wasLive && (run.advances || frame.outcome !== "ok"))) return;
    await traces.record([
      {
        step: "turn_end",
        reason: frame.outcome,
        agentId: run.agentId,
        conversationId: run.conversationId,
        runId: frame.run_id,
        turnSeq: frame.turn_seq,
        // A daemon that leaves `delivered_through` out gave the turn everything the server sent.
        deliverySeq: frame.delivered_through ?? run.through,
        detail: {
          ...(frame.error_class === undefined ? {} : { error_class: frame.error_class }),
          ...(frame.delivered_through === undefined ? { delivered_through_assumed: true } : {}),
          ...(frame.ended_at === undefined ? {} : { ended_at: frame.ended_at }),
        },
        ...(dedupeKey === undefined ? {} : { dedupeKey }),
      },
    ]);
  }

  async function runStopped(runnerId: string, frame: RunStoppedFrame): Promise<void> {
    const [run] = await db
      .select({ id: runs.id })
      .from(runs)
      .where(and(eq(runs.id, frame.run_id), eq(runs.runnerId, runnerId)));
    if (run === undefined) return;
    await db.transaction((tx) => recordUsage(tx, frame.run_id, { usage: frame.usage, byModel: frame.by_model, model: frame.model }));

    switch (frame.reason) {
      case "failed":
        return failRun(frame.run_id, "the runtime would not go on", { countsAsFailure: true, code: "runtime_stopped", by: "runtime" });
      case "unknown":
        return failRun(frame.run_id, "its daemon does not have it", { countsAsFailure: false, code: "unknown_to_daemon", by: "daemon" });
      case "fenced":
      case "requested":
      case "idle": {
        const status = frame.reason === "fenced" ? "fenced" : "stopped";
        const ended = await db.transaction((tx) => endRun(tx, frame.run_id, status, config.now()));
        runActivity.clear(frame.run_id);
        if (ended === undefined) return;
        onRunsChanged?.();
        await traces.record([
          {
            step: "run_stopped",
            reason: frame.reason,
            agentId: ended.agentId,
            conversationId: ended.targetConversationId,
            runId: frame.run_id,
            detail: { by: "daemon" },
          },
        ]);
      }
    }
  }

  // --- Telling agents at work that something is new ---

  /**
   * Runs at work whose agent would see this message in its inbox get a short
   * notice; the daemon passes on one per turn. Nothing is recorded: the message
   * stays unread, and what needs the agent is delivered in full by a later pass.
   */
  async function noticeAgentsAtWork(sent: MessageDto): Promise<void> {
    await steerNamed({ db, send, steers: steersInto }, sent);
    const [message] = await db
      .select({ wakeDepth: messages.wakeDepth, senderKind: actors.kind, passed: isPassedToTask })
      .from(messages)
      .innerJoin(actors, eq(actors.id, messages.senderId))
      .where(eq(messages.id, sent.id));
    if (message === undefined || sent.kind !== "chat") return;

    const atWork = await db
      .select({
        id: runs.id,
        agentId: runs.agentId,
        runnerId: runs.runnerId,
        targetConversationId: runs.targetConversationId,
        runtime: actors.runtime,
        model: actors.model,
        credentialKey: runs.credentialKey,
        startedAt: runs.startedAt,
        pending: runs.pendingDeliveries,
        claudeAccounts: actors.claudeAccounts,
      })
      .from(runs)
      .innerJoin(actors, eq(actors.id, runs.agentId))
      // A Run for a Task attends to its Task; what is new elsewhere is for the agent's other Runs.
      .where(and(inArray(runs.status, AT_WORK_RUN_STATUSES), isNull(runs.taskId), sql`${runs.agentId} <> ${sent.sender_id}`));
    if (atWork.length === 0) return;
    const limited = await limitsNow();
    const calledOn = new Set((await agentsWokenBy(db, sent.id)).map((agent) => agent.id));
    const notices: TraceEntry[] = [];
    const wakesIts = (agentId: string): boolean => message.wakeDepth < config.wakeDepthLimit && calledOn.has(agentId);

    for (const run of await toldInPassing(db, atWork.map(withActiveTarget), sent.conversation_id, config.talksPerAgent, wakesIts)) {
      if (!acceptsRuns(run.runnerId) || (run.runtime !== null && !runtimeEnabled(run.runnerId, run.runtime))) continue;
      // A notice can begin a turn when the daemon finds the runtime at rest; an account waiting for a limit begins none, nor
      // does a Run on one its agent is no longer to use.
      if (run.runtime !== null && !(await accountChoice.keeps(run, limited))) continue;
      const [place] = await db
        .select({
          kind: conversations.kind,
          target: targetFor(run.agentId),
          following: sql<boolean>`coalesce(${readStates.following}, false)`,
          ownTask: sql<boolean>`${isWorkroomOfTaskOf(run.agentId)}`,
        })
        .from(messages)
        .innerJoin(conversations, eq(conversations.id, messages.conversationId))
        .innerJoin(root, isRootOfConversation)
        .leftJoin(readStates, readStateOf(run.agentId))
        .where(and(eq(messages.id, sent.id), visibleTo(run.agentId)));
      // What is said in the workroom of a Task the agent has goes to that Task's Run, in full.
      if (place === undefined || place.ownTask) continue;

      const mentioned = sent.mentions.includes(run.agentId);
      // Of what does not need it, only what would but for the hops, and news where it follows by choice (in a thread, a
      // person's reply: an agent's wakes only whom it names, T-952, and a notice can begin a turn; nor one passed to the Task
      // reporting there, which that Task hears, T-1097); a channel's chatter waits.
      const followed = isFollowedByChoice(place.kind) && place.following && (place.kind !== "thread" || message.senderKind === "human") && !message.passed;
      // Whom the message is on record as calling on, so a notice says "asks for you" exactly when it would wake the agent.
      const wakes = calledOn.has(run.agentId);
      const wakesNow = message.wakeDepth < config.wakeDepthLimit && wakes;
      // What needs the agent in the conversation it is working in arrives in full.
      if (wakesNow && run.targetConversationId === sent.conversation_id) continue;
      if (!wakes && !followed) continue;

      // A person asking for this agent is worth interrupting for; anything else can wait for the agent to look.
      const urgent = wakesNow && message.senderKind === "human";
      const notice: ServerFrame = {
        type: "run:deliver",
        run_id: run.id,
        mode: "notice",
        urgent,
        text: `[Pier inbox notice] New message from @${sent.sender_handle} in ${place.kind === "thread" ? "thread " : ""}${place.target}${
          mentioned ? ", mentioning you" : ""
        }: pier read '${place.target}' --unread${urgent ? " (answer it now, or leave it: Pier wakes you there for it after this turn)" : ""}`,
        seen: [],
      };
      // Sent while the choice of account is held: one saved since the agent was read leaves this Run out.
      if (await db.transaction(async (tx) => (await stillPicks(tx, run.agentId, run.claudeAccounts)) && send(run.runnerId, notice))) {
        notices.push({
          step: "inbox_notice",
          agentId: run.agentId,
          conversationId: sent.conversation_id,
          runId: run.id,
          sources: [sent.id],
          detail: { urgent, needs_agent: wakesNow, run_conversation_id: run.targetConversationId },
          dedupeKey: `inbox_notice ${sent.id} ${run.id}`,
        });
      }
    }
    await traces.record(notices);
  }

  /**
   * Records a message said where nobody is woken by it, so that what it led to can be looked up too: it only adds
   * to unread. Without the limit on hops, which says so itself (notWoken.ts). A reply
   * passed to the Task reporting in its thread is heard there: its record names that Task's Run (messages/passToTask.ts).
   */
  async function recordIfNobodyIsWoken(sent: MessageDto): Promise<void> {
    if (sent.kind !== "chat") return;
    if ((await agentsWokenBy(db, sent.id)).length > 0 || (await wasPassedToTask(db, sent.id))) return;
    await traces.record([
      {
        step: "broadcast_unread_only",
        conversationId: sent.conversation_id,
        sources: [sent.id],
        dedupeKey: `broadcast_unread_only ${sent.id}`,
      },
    ]);
  }

  /** Records a Run that another transaction ended: a person stopped it, a channel was archived, or a change to its Task did. */
  async function recordEndedElsewhere(runId: string): Promise<void> {
    const [run] = await db
      .select({
        agentId: runs.agentId,
        conversationId: runs.targetConversationId,
        status: runs.status,
        kind: conversations.kind,
        archivedAt: conversations.archivedAt,
        rootArchivedAt: root.archivedAt,
      })
      .from(runs)
      .innerJoin(conversations, eq(conversations.id, runs.targetConversationId))
      .innerJoin(root, isRootOfConversation)
      .where(eq(runs.id, runId));
    if (run === undefined) return;
    const archived = run.archivedAt !== null || (run.kind === "thread" && run.rootArchivedAt !== null);
    await traces.record([
      {
        step: "run_stopped",
        reason: run.status === "fenced" ? (archived ? "channel_archived" : "task_reassigned") : "requested",
        agentId: run.agentId,
        conversationId: run.conversationId,
        runId,
        detail: { by: "request", status: run.status },
        dedupeKey: `run_stopped ${runId}`,
      },
    ]);
  }

  return {
    handleFrame(runnerId, frame, connection) {
      if (stopped) return Promise.resolve();
      const handle = async (): Promise<void> => {
        switch (frame.type) {
          case "runner:ready":
            // Its connection went while it waited its turn: the daemon says on the next one how things stand.
            if (connection?.isCurrent() === false) break;
            await runnerReady(runnerId, frame);
            requestPassInBackground();
            break;
          case "runner:draining": {
            const runner = readyRunners.get(runnerId);
            if (runner !== undefined) runner.draining = true;
            break;
          }
          case "runner:drain": {
            // Only for the pause it is under now: one sent before it was lifted, or for another, says nothing.
            const runner = readyRunners.get(runnerId);
            if (runner?.pause?.id !== frame.pause_id) break;
            runner.drain = { pauseId: frame.pause_id, busy: frame.busy, quiet: frame.quiet, reportedAt: config.now() };
            onRunsChanged?.();
            break;
          }
          case "run:event":
            await runAlive(runnerId, frame);
            break;
          case "run:received":
            await runReceived(runnerId, frame);
            break;
          case "run:turn_start":
            await turnStarted(runnerId, frame);
            break;
          case "run:turn_end":
            await turnEnded(runnerId, frame);
            requestPassInBackground();
            break;
          case "run:steer_refused":
            await letSteerGo(db, runnerId, frame.run_id, frame.steer_id);
            break;
          case "run:stopped":
            await runStopped(runnerId, frame);
            requestPassInBackground();
            break;
          case "workspace:settled":
            await settled(runnerId, frame);
            break;
          default:
            frame satisfies never;
        }
      };
      return inOrder(async () => {
        try {
          await handle();
        } catch (error) {
          // Before the next in the queue, which may be the `runner:ready` whose welcome would say this was recorded.
          if (SAID_AGAIN.has(frame.type)) connection?.giveUp();
          throw error;
        }
      });
    },

    runnerDisconnected(runnerId) {
      readyRunners.delete(runnerId);
    },

    pauseRunner(runnerId, wanted) {
      return inOrder(async () => {
        const outcome = await setPause(db, runnerId, wanted, config.now());
        if (outcome.kind === "paused") pauseChanged({ runnerId, kind: "paused", pause: outcome.pause });
        return outcome;
      });
    },

    resumeRunner(runnerId, which) {
      return inOrder(async () => {
        const outcome = await liftPause(db, runnerId, which);
        if (outcome.kind === "lifted") pauseChanged({ runnerId, kind: "lifted" });
        return outcome;
      });
    },

    changePauseInOrder(work) {
      return inOrder(async () => {
        const { value, pause } = await work();
        if (pause !== undefined) pauseChanged(pause);
        return value;
      });
    },

    changeRuntimeInOrder(work) {
      return inOrder(async () => {
        const result = await work();
        const ready = readyRunners.get(result.runner.id);
        if (ready) ready.disabled = result.runner.disabled_runtimes ?? [];
        claudeAccounts.readAgain(result.runner.id);
        requestPassInBackground();
        return result;
      });
    },
    runtimeEnabled,
    acceptsWork: acceptsRuns,
    drainOf: (runnerId) => readyRunners.get(runnerId)?.drain,
    accountSwitched(runnerId, runtime) {
      return inOrder(async () => {
        if (await db.transaction((tx) => clearLimit(tx, credentialKeyOf(runnerId, runtime)))) onRunsChanged?.();
        requestPassInBackground();
      });
    },
    claudeAccountsReported(runnerId, report) {
      return inOrder(async () => {
        const outcome = await claudeAccounts.reported(runnerId, report, config.now());
        if (outcome?.changed === true) {
          onRunsChanged?.();
          requestPassInBackground();
        }
        return outcome?.replaced ?? [];
      });
    },
    knowsClaudeAccounts: (id) => readyRunners.get(id)?.knowsAccounts === true,
    claudeAccountsShown: accountChoice.shown,
    accountOn: accountChoice.read,
    defaultIdleStopMinutes: (id) => readyRunners.get(id)?.idleDefault,

    messageSent(message) {
      if (stopped) return;
      inOrder(() => operations.exit(noticeAgentsAtWork, message)).catch((error: unknown) =>
        console.error("Telling agents at work about a new message failed:", error),
      );
      inOrder(() => operations.exit(recordIfNobodyIsWoken, message)).catch((error: unknown) =>
        console.error("Recording a message that wakes nobody failed:", error),
      );
      requestPassInBackground();
    },

    taskChanged() {
      if (!stopped) requestPassInBackground();
    },

    runEnded(run) {
      if (stopped) return;
      recentlyEnded.add(run.id);
      runActivity.clear(run.id);
      send(run.runnerId, { type: "run:stop", run_id: run.id, reason: "ended" });
      onRunsChanged?.();
      inOrder(() =>
        operations.exit(recordEndedElsewhere, run.id).finally(() => {
          recentlyEnded.delete(run.id);
        }),
      ).catch((error: unknown) => console.error("Recording a Run that was ended failed:", error));
    },

    reconcile: requestPass,

    start() {
      stopped = false;
      timer ??= setInterval(requestPassInBackground, config.reconcileIntervalMs);
      timer.unref();
      requestPassInBackground();
    },

    async stop() {
      stopped = true;
      clearInterval(timer);
      timer = undefined;
      await queue;
    },
  };
}
