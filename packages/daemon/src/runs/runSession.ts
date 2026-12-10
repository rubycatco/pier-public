/**
 * One Run's conversation with its runtime: decides what reaches the agent, when,
 * and what is reported back. It holds the protections that keep a busy channel
 * or a broken runtime from burning tokens:
 *
 * - A new session's first input starts with `<memory-index>`; a resumed one never gets it.
 *   A session that goes on gets `<memory-update>` when its agent's MEMORY.md was changed meanwhile.
 * - Below that, a session is told the versions of Pier it works with once, and later what changed in them,
 *   and is shown the guide of the channel it works in once, and later what changed in it, with the next input
 *   from its conversation, whether that starts a turn or joins one.
 * - While a turn runs, ordinary deliveries collapse into one notice until the
 *   agent reads its conversations. Urgent ones always get through.
 * - Nothing is sent while the runtime compacts its context; it is held until the compaction ends.
 * - A runtime that will not take input gets one new session and one more try, then the Run is reported failed.
 * - A session idle past its limit is reported, so that its process can be stopped.
 * - A session that has been at rest for a while may be given one turn of its own to look after its agent's
 *   memory: to tidy it now and then, or to shorten a MEMORY.md that has outgrown what new sessions are shown.
 *   It is never interrupted for that, and such a turn does not lead to another.
 *
 * It does not kill processes or talk to the server; `runSupervisor.ts` does both.
 */

import type { RunLogEntry } from "@pier/shared/protocol";

import type { SessionGuides, GuideState } from "../guide/sessionGuides.ts";
import type { AgentMemory, NoteOutcome } from "../memory/agentMemory.ts";
import type { ReleaseBlock, RunReleases } from "../release/sessionReleases.ts";
import {
  addModelUsage,
  addUsage,
  NO_USAGE,
  ResumeTargetMissingError,
  RuntimeRefusedError,
  type InputResult,
  type ModelUsage,
  type RunUsage,
  type RuntimeDriver,
  type RuntimeEvent,
  type RuntimeSession,
  type TurnOutcome,
} from "../runtime/runtimeSession.ts";

export interface RunSessionOptions {
  readonly driver: RuntimeDriver;
  readonly cwd: string;
  readonly env: Readonly<Record<string, string | null>>;
  readonly systemPrompt: string;
  readonly model?: string;
  readonly effort?: string;
  /** The runtime session of an earlier Run to continue. */
  readonly resume?: string;
  /** The agent's memory: shown to the session, and brought up to date around each of its turns. */
  readonly memory?: AgentMemory;
  /** Which version of its channel's guide each session has been shown. Absent: no guide is shown. */
  readonly guides?: SessionGuides;
  /** Which versions of Pier each session has been told. Absent: none are told. */
  readonly releases?: RunReleases;
  /**
   * When the session has been at rest this long after a turn that ended well, and its agent's memory is
   * due to be tidied or its MEMORY.md to be shortened, it is given a turn for that. The wait lets whatever was waiting for the session
   * arrive first. Absent: never; a Task's session is not asked, its context is the Task.
   */
  readonly tidyMemoryAfterRestMs?: number;
  /**
   * Report `idle_limit` once the session has been quiet this long after its last turn: no turn running, no
   * input on its way in or held, no task of the runtime's (a background command, a subagent) unfinished.
   * Absent: never.
   */
  readonly idleLimitMs?: number;
  readonly onEvent: (event: RunSessionEvent) => void;
  /** The transcript of every session the Run opens, in order. */
  readonly onLog?: (entry: RunLogEntry) => void;
  /** Told whenever the root agent's one-line summary changes during an open turn. */
  readonly onActivityChanged?: () => void;
  /** `<pierHome>/worktrees/<T-n>` for a Task's session. */
  readonly worktreesRoot?: string;
  /** The Run's own non-DM conversation target (such as `#dev` or `T-27`), when known. */
  readonly visibleTarget?: () => string | undefined;
  /** `T-42` when the session serves a Task. */
  readonly taskRef?: string;
}

export type RunSessionEvent =
  /**
   * A turn ended. `usage` is the Run's total so far, over every session it has opened. `deliveredThrough` is the
   * number of the last numbered delivery that this turn or one before it was given; 0 when none was.
   * `contextTokens` is how large the context of `sessionId` is now, null when the runtime cannot say; `endedAt`
   * when the turn ended, in epoch milliseconds.
   */
  | {
      readonly kind: "turn_ended";
      readonly outcome: TurnOutcome;
      readonly sessionId: string;
      readonly usage: RunUsage;
      /** The parts of `usage` that a model the runtime named spent. */
      readonly usageByModel?: readonly ModelUsage[];
      /** The model the runtime last named for the Run's session. */
      readonly model?: string;
      readonly deliveredThrough: number;
      /** The number its `turn_began` carried; absent when no turn was reported as begun. */
      readonly turnSeq?: number;
      readonly contextTokens: number | null;
      readonly endedAt: number;
    }
  /**
   * A turn began: with input from the server or the daemon, or the runtime went straight on with what it had queued.
   * Always reported before that turn's end. The server may not know of it otherwise, such as for a notice.
   */
  | { readonly kind: "turn_began"; readonly turnSeq: number }
  /**
   * Messages of the server's that were held during a compaction were refused when they were handed over.
   * The server counts them as given to the Run, and they were not: the Run cannot go on.
   */
  | { readonly kind: "delivery_refused" }
  /** The runtime could not be given the input, even after one new session. The Run cannot go on. */
  | {
      readonly kind: "start_failed";
      readonly code: string;
      readonly reason: string;
      readonly usage: RunUsage;
      readonly usageByModel?: readonly ModelUsage[];
      readonly model?: string;
    }
  | { readonly kind: "idle_limit" };

export interface Delivery {
  readonly text: string;
  /** A person addressed the agent directly. Never collapsed into an earlier notice. */
  readonly urgent: boolean;
  /** The server's number for a delivery of messages, larger on each later one. A notice has none. */
  readonly deliverySeq?: number;
  /**
   * Called once a turn has the text: at once when it starts a turn or joins the running one, at the end of the
   * running turn when the runtime put it in its queue for after that, and when it is handed over at last when it
   * was held. Never for a delivery that was folded or refused.
   */
  readonly onGiven?: () => void;
  /** The guide of the channel the delivery's conversation belongs to, as it stands; see `GuideState`. */
  readonly guide?: GuideState;
}

export type DeliveryResult =
  /** The text began a new turn. */
  | "started_turn"
  /** The text entered the running turn, or the runtime's queue for after it. */
  | "added_to_turn"
  /** Not sent: the agent already has a notice it has not acted on. The messages stay unread on the server. */
  | "folded"
  /** Kept until the runtime finishes compacting, then sent. */
  | "held"
  /** The runtime refused the text. For a new turn, `start_failed` was reported. */
  | "refused"
  | "closed";

interface OpenSession {
  readonly session: RuntimeSession;
  /** No input has been accepted yet, and the conversation is new: the next input carries the memory index. */
  awaitsFirstInput: boolean;
  /** A turn began whose end has not been reported. */
  turnOpen: boolean;
  /**
   * The session under whose id it is recorded what this conversation has seen of the agent's memory:
   * the one it resumes until a turn of its own has begun. A runtime may give a resumed conversation a new id.
   */
  memorySeenAs: string;
  exited: boolean;
  /** The turn now running began with a note of Pier's own about the memory. */
  maintenanceTurn: boolean;
}

/** How soon a session that was due to be stopped, but still had something unfinished, is looked at again. */
export const IDLE_RECHECK_MS = 10 * 60 * 1_000;

const RUNTIME_EXITED: TurnOutcome = {
  kind: "failed",
  failure: "runtime_exited",
  reason: "The runtime's process ended before the turn did.",
};

export class RunSession {
  readonly #options: RunSessionOptions;
  #open: OpenSession | null = null;
  /** The conversation to resume when a session must be opened: the Run's own once it has one. */
  #resume: string | undefined;
  #usageOfEarlierSessions: RunUsage = NO_USAGE;
  #usageByModelOfEarlierSessions: readonly ModelUsage[] = [];
  /** The model a session the Run closed last named. */
  #modelOfEarlierSessions: string | undefined;
  #unreadNoticePending = false;
  #held: Delivery[] = [];
  /** The number of the last delivery the runtime took. */
  #takenThrough = 0;
  /** The number of the last delivery that the turn now open, or one before it, was given. Later ones wait for the next turn. */
  #deliveredThrough = 0;
  /** Input is being handed to the runtime, and which turn it goes to is not known yet. */
  #handingOver = false;
  /** What to call when the running turn ends: the runtime has queued input for the turn after it. */
  #givenAfterTurn: (() => void)[] = [];
  /** A turn was reported as begun whose end has not been reported. */
  #turnReportedOpen = false;
  /** The number of the last turn reported as begun, counted on across every session the Run opens. */
  #turnSeq = 0;
  /** Turns whose end the runtime reported meanwhile. */
  #endedDuringHandOver: { readonly open: OpenSession; readonly outcome: TurnOutcome; readonly endedAt: number }[] = [];
  #idleTimer: NodeJS.Timeout | undefined;
  #tidyTimer: NodeJS.Timeout | undefined;
  #closed = false;
  /** Set while the machine drains for a new version: no turn of Pier's own, such as tidying memory, is begun. */
  #draining = false;
  #lastDeliveryAt = Date.now();
  /** Deliveries, flushes and the close run one at a time, in the order they were asked for. */
  #work: Promise<unknown> = Promise.resolve();
  /** How many of those have been asked for and not finished. */
  #workPending = 0;

  constructor(options: RunSessionOptions) {
    this.#options = options;
    this.#resume = options.resume;
  }

  /**
   * Whether a turn is running, when the Run last showed a sign of life (a
   * delivery handed over, or anything reported by the runtime), and what its
   * root agent is doing right now in an open turn.
   */
  get activity(): {
    readonly atWork: boolean;
    readonly lastActivityAt: number;
    readonly summary: string | null;
    readonly lastRuntimeEventAt: number | null;
  } {
    const open = this.#open;
    const live = open !== null && !open.exited;
    const atWork = live && open.session.state() !== "idle";
    const current = atWork ? open.session.currentActivity?.() : undefined;
    return {
      atWork,
      lastActivityAt: Math.max(this.#lastDeliveryAt, live ? open.session.lastActivityAt() : 0),
      summary: current?.summary ?? null,
      lastRuntimeEventAt: current?.lastEventAt ?? null,
    };
  }

  /**
   * The conversation the Run has, which a session of its took input in or will resume; undefined before it has
   * one. A session that was opened and given nothing yet has no conversation of its own to show.
   */
  get conversationId(): string | undefined {
    return this.#resume;
  }

  /** The Run's token usage so far. */
  get usage(): RunUsage {
    return addUsage(this.#usageOfEarlierSessions, this.#open?.session.usage() ?? NO_USAGE);
  }

  /** The parts of `usage` that a model the runtime named spent, over every session the Run has opened. */
  get usageByModel(): readonly ModelUsage[] {
    return addModelUsage(this.#usageByModelOfEarlierSessions, this.#open?.session.usageByModel?.() ?? []);
  }

  /** The model the runtime last named for the Run's session; undefined until one has. */
  get model(): string | undefined {
    return this.#open?.session.usageByModel?.()[0]?.model ?? this.#modelOfEarlierSessions;
  }

  deliver(delivery: Delivery): Promise<DeliveryResult> {
    return this.#inOrder(() => this.#deliver(delivery));
  }

  /**
   * Why the session is not quiet now, or undefined when it is: no turn running, no input on its way to the runtime
   * or waiting for its next turn, and no task the runtime runs on its own. The idle limit ends a session by this
   * rule, and a machine that drains for a new version waits for it.
   */
  get busyWith(): string | undefined {
    if (this.#closed) return undefined;
    const open = this.#open;
    const live = open !== null && !open.exited;
    if (live && open.session.state() !== "idle") return "a turn is running";
    return this.#busyBetweenTurns(live ? open : null);
  }

  /** While true, no turn of Pier's own is begun; one already begun is waited for like any turn. */
  setDraining(draining: boolean): void {
    this.#draining = draining;
  }

  /** What keeps a session that runs no turn from being quiet. */
  #busyBetweenTurns(live: OpenSession | null): string | undefined {
    if (this.#workPending > 0 || this.#handingOver) return "input is on its way to the runtime";
    if (this.#held.length > 0 || this.#givenAfterTurn.length > 0) return "input waits for its next turn";
    if (live !== null && live.session.unfinishedTasks() > 0) return "the runtime still runs tasks of its own";
    return undefined;
  }

  /** The agent has read its conversations: the next ordinary delivery is a notice again. */
  noticeRead(): void {
    this.#unreadNoticePending = false;
  }

  /** Ends the session. Later deliveries answer `closed`. */
  close(): Promise<void> {
    return this.#inOrder(async () => {
      this.#closed = true;
      this.#held = [];
      clearTimeout(this.#idleTimer);
      clearTimeout(this.#tidyTimer);
      await this.#disposeOpenSession();
    });
  }

  #inOrder<T>(work: () => Promise<T>): Promise<T> {
    this.#workPending += 1;
    const result = this.#work.then(work).finally(() => {
      this.#workPending -= 1;
    });
    this.#work = result.catch(() => {});
    return result;
  }

  async #deliver(delivery: Delivery): Promise<DeliveryResult> {
    const { text, urgent } = delivery;
    if (this.#closed) return "closed";
    this.#lastDeliveryAt = Date.now();
    // What a busy session is to be shown above the input is worked out first: nothing may be awaited between reading
    // the session's state and handing it the input, or it could begin to compact in between.
    const busy = this.#open !== null && !this.#open.exited && this.#open.session.state() !== "idle" ? this.#open : undefined;
    const above = busy === undefined ? undefined : await this.#above(busy, delivery);
    if (this.#closed) return "closed";
    const state = this.#open === null || this.#open.exited ? "idle" : this.#open.session.state();
    if (state === "idle") return this.#startTurn(delivery);
    // It was at rest a moment ago, or is another session now: look again.
    if (above === undefined || this.#open !== busy) return this.#deliver(delivery);

    if (!urgent) {
      if (this.#unreadNoticePending) return "folded";
      this.#unreadNoticePending = true;
    }
    if (state === "compacting") {
      this.#held.push(delivery);
      return "held";
    }
    const open = busy;
    const input = this.#withAbove(above.text, text);
    const result = await this.#handOver(above.delivery, { toIdleSession: false }, () => open.session.deliverNow(input));
    if (!result.accepted) {
      if (!urgent) this.#unreadNoticePending = false;
      return "refused";
    }
    if (result.landed === "new_turn") this.#turnBegan(open);
    return "added_to_turn";
  }

  /**
   * Hands input to the runtime and records which turn was given it. The runtime may report a turn's end before
   * it says where the input landed. Such an end is passed on afterwards, when it is known whether that turn
   * was given the input.
   */
  async #handOver(
    { deliverySeq = 0, onGiven }: Delivery,
    { toIdleSession }: { readonly toIdleSession: boolean },
    give: () => Promise<InputResult>,
  ): Promise<InputResult> {
    this.#handingOver = true;
    let result: InputResult | undefined;
    try {
      result = await give();
      return result;
    } finally {
      this.#handingOver = false;
      const ended = this.#endedDuringHandOver.splice(0);
      if (result?.accepted === true) {
        // Meant for a running turn, it began one of its own: that turn had just ended, and its end comes first, without this input.
        const before = result.landed === "new_turn" && !toIdleSession ? ended.shift() : undefined;
        if (before !== undefined) this.#turnEnded(before.open, before.outcome, before.endedAt);
        // Before the ends that follow: those are of the turn this input began.
        if (result.landed === "new_turn") this.#reportTurnBegan();
        this.#took(deliverySeq, { inOpenTurn: result.landed !== "queued" });
        if (onGiven !== undefined && result.landed === "queued") this.#givenAfterTurn.push(onGiven);
        else onGiven?.();
      }
      for (const end of ended) this.#turnEnded(end.open, end.outcome, end.endedAt);
    }
  }

  /** The runtime took a delivery: into the turn now open, or into its queue for the turn after that one. */
  #took(deliverySeq: number, { inOpenTurn }: { readonly inOpenTurn: boolean }): void {
    const nothingWaited = this.#deliveredThrough === this.#takenThrough;
    this.#takenThrough = Math.max(this.#takenThrough, deliverySeq);
    // One number cannot say "this one, and not the one before it": while an earlier delivery waits, so does this.
    if (inOpenTurn && nothingWaited) this.#deliveredThrough = this.#takenThrough;
  }

  async #startTurn(delivery: Delivery): Promise<DeliveryResult> {
    const { memory } = this.#options;
    await memory?.bringUpToDate();
    let refusal: Extract<InputResult, { accepted: false }> | undefined;
    for (const attempt of ["first", "after_reopen"] as const) {
      let open: OpenSession;
      try {
        // A process that ended while idle is no refusal: it gets a new session without using up the retry.
        if (this.#open?.exited === true) await this.#disposeOpenSession();
        open = this.#open ?? (await this.#openSession());
      } catch (error) {
        // A session the runtime refused for a cause it names, such as a used-up limit, is reported by that cause.
        const code = error instanceof RuntimeRefusedError ? error.failure : "open_failed";
        return this.#startFailed(code, error instanceof Error ? error.message : String(error));
      }

      let result: InputResult;
      try {
        result = await this.#prompt(open, delivery);
      } catch (error) {
        // The input could not be put together, such as when MEMORY.md cannot be read. Reported like a refusal,
        // so that the server ends the Run and gives its messages to a later one.
        return this.#startFailed("input_failed", error instanceof Error ? error.message : String(error));
      }
      if (result.accepted) {
        this.#turnBegan(open);
        return "started_turn";
      }
      // The session is fine and busy: someone else's turn. Nothing a new session would change.
      if (!result.reopenMayHelp) return "refused";
      refusal = result;
      if (attempt === "first") await this.#disposeOpenSession();
    }
    return this.#startFailed(refusal?.code ?? "refused", refusal?.reason ?? "The runtime refused the input.");
  }

  /**
   * Gives an idle session the input that starts its next turn, under what it has to be shown of the
   * agent's memory first. Accepted, the session has seen the memory as that input showed it.
   */
  async #prompt(open: OpenSession, delivery: Delivery, handOver?: { reached: boolean }): Promise<InputResult> {
    const { text } = delivery;
    const { memory } = this.#options;
    const shown = await (open.awaitsFirstInput ? memory?.indexBlock() : memory?.updateBlockFor(open.memorySeenAs));
    // The memory first, then the versions and the guide, then what the input is about.
    const above = await this.#above(open, delivery);
    const withAbove = this.#withAbove(above.text, text);
    const input = shown === undefined || shown.text === "" ? withAbove : `${shown.text}

${withAbove}`;
    // From here on the runtime may have the input, whatever happens next.
    if (handOver !== undefined) handOver.reached = true;
    const result = await this.#handOver(above.delivery, { toIdleSession: true }, () => open.session.prompt(input));
    if (result.accepted) {
      open.awaitsFirstInput = false;
      open.memorySeenAs = open.session.id;
      // As of what the input showed: another session may have taken in more while the runtime was given it.
      await memory?.markSeen(open.session.id, shown?.asOf);
      this.#resume = open.session.id;
    }
    return result;
  }

  /**
   * What the session is to be shown above the input: the versions of Pier it works with, then its channel's guide
   * in the state the delivery came with. With it, the delivery, such that the session counts as having seen both
   * once a turn has it: at once, or when the runtime takes it from its queue. Refused, or lost with the session,
   * they are shown again. A turn about the agent's memory is told no versions.
   */
  async #above(open: OpenSession, delivery: Delivery): Promise<{ readonly text: string; readonly delivery: Delivery }> {
    const { guides, releases } = this.#options;
    const fresh = open.awaitsFirstInput;
    // Under the id the session has had so far: a runtime may give a session it continues a new one once it takes input.
    const seenAs = open.memorySeenAs;
    const release: ReleaseBlock = releases === undefined || open.maintenanceTurn ? { text: "" } : await releases.blockFor(seenAs, { fresh });
    const guide = (await guides?.blockFor(seenAs, delivery.guide, { fresh })) ?? "";
    if (guides === undefined && releases === undefined) return { text: "", delivery };
    return {
      text: [release.text, guide].filter((block) => block !== "").join("\n\n"),
      delivery: {
        ...delivery,
        onGiven: () => {
          releases?.markSeen(seenAs, open.session.id, release);
          guides?.markSeen(seenAs, open.session.id, delivery.guide);
          delivery.onGiven?.();
        },
      },
    };
  }

  #withAbove(block: string, text: string): string {
    return block === "" ? text : `${block}\n\n${text}`;
  }

  /**
   * The session has been at rest for a while. When it still is, with nothing held for it, and its agent's
   * memory is due to be tidied or its MEMORY.md to be shortened, it gets a turn for that. A runtime that
   * will not take the note is left alone; the memory is told which, and decides when to ask again.
   */
  async #tidyMemoryAtRest(open: OpenSession): Promise<void> {
    const { memory } = this.#options;
    const atRest =
      !this.#closed && !this.#draining && open === this.#open && !open.exited && open.session.state() === "idle" && this.#held.length === 0;
    if (memory === undefined || !atRest) return;
    const note = await memory.takeMaintenance(open.session.id);
    if (note === undefined) return;
    // A note of Pier's own is no delivery of the server's, and has no number.
    const handOver = { reached: false };
    let outcome: NoteOutcome;
    // Before the hand-over: the runtime may end the turn before it says that it took the note.
    open.maintenanceTurn = true;
    try {
      outcome = (await this.#prompt(open, { text: note.text, urgent: true }, handOver)).accepted ? "accepted" : "refused";
    } catch {
      // Before the hand-over, the input could not be put together and the runtime never saw it. During it, who knows.
      outcome = handOver.reached ? "unknown" : "refused";
    }
    // Before the turn's end is recorded: that is queued behind this.
    await note.settle(outcome);
    if (outcome !== "accepted") {
      open.maintenanceTurn = false;
      return;
    }
    this.#lastDeliveryAt = Date.now();
    this.#turnBegan(open);
  }

  #startFailed(code: string, reason: string): DeliveryResult {
    this.#options.onEvent({ kind: "start_failed", code, reason, ...this.#spending() });
    return "refused";
  }

  async #openSession(): Promise<OpenSession> {
    const { driver, cwd, env, systemPrompt, model, effort, onLog, worktreesRoot, visibleTarget, taskRef } = this.#options;
    const base = {
      cwd,
      env,
      systemPrompt,
      ...(model === undefined ? {} : { model }),
      ...(effort === undefined ? {} : { effort }),
      ...(onLog === undefined ? {} : { onLog }),
      ...(worktreesRoot === undefined ? {} : { worktreesRoot }),
      ...(visibleTarget === undefined ? {} : { visibleTarget }),
      ...(taskRef === undefined ? {} : { taskRef }),
      onActivityChanged: () => {
        if (this.#turnReportedOpen) this.#options.onActivityChanged?.();
      },
    };
    // Events arrive while `open` is still being assigned, so they find it through this holder.
    const holder: { open?: OpenSession } = {};
    const onEvent = (event: RuntimeEvent): void => {
      if (holder.open !== undefined) this.#onRuntimeEvent(holder.open, event);
    };

    let session: RuntimeSession;
    let resumed = this.#resume !== undefined;
    try {
      session = await driver.open(resumed ? { ...base, resume: this.#resume as string } : base, onEvent);
    } catch (error) {
      if (!(resumed && error instanceof ResumeTargetMissingError)) throw error;
      // The runtime no longer has the conversation. A new one, with the memory index, is the best that is left.
      resumed = false;
      this.#resume = undefined;
      session = await driver.open(base, onEvent);
    }
    holder.open = {
      session,
      awaitsFirstInput: !resumed,
      turnOpen: false,
      exited: false,
      maintenanceTurn: false,
      memorySeenAs: resumed ? (this.#resume as string) : session.id,
    };
    this.#open = holder.open;
    return holder.open;
  }

  async #disposeOpenSession(): Promise<void> {
    const open = this.#open;
    if (open === null) return;
    this.#open = null;
    this.#usageOfEarlierSessions = addUsage(this.#usageOfEarlierSessions, open.session.usage() ?? NO_USAGE);
    const byModel = open.session.usageByModel?.() ?? [];
    this.#usageByModelOfEarlierSessions = addModelUsage(this.#usageByModelOfEarlierSessions, byModel);
    this.#modelOfEarlierSessions = byModel[0]?.model ?? this.#modelOfEarlierSessions;
    await open.session.dispose();
  }

  #turnBegan(open: OpenSession): void {
    if (open.exited) {
      // The process ended before this turn could be recorded as begun; no `turn_ended` will come for it.
      this.#turnEnded(open, RUNTIME_EXITED);
    } else {
      open.turnOpen = open.session.state() !== "idle";
    }
  }

  #onRuntimeEvent(open: OpenSession, event: RuntimeEvent): void {
    // A session that was replaced or closed may still report; its Run has moved on.
    if (open !== this.#open) return;
    switch (event.kind) {
      case "turn_ended":
        this.#turnEnded(open, event.outcome);
        break;
      case "exited":
        open.exited = true;
        if (open.turnOpen) this.#turnEnded(open, RUNTIME_EXITED);
        break;
      case "compaction_ended":
        this.#sendHeld();
        break;
    }
  }

  /** The Run's usage so far, whole and by model, as its events report it. */
  #spending(): { usage: RunUsage; usageByModel?: readonly ModelUsage[]; model?: string } {
    const { model, usageByModel } = this;
    return {
      usage: this.usage,
      ...(usageByModel.length === 0 ? {} : { usageByModel }),
      ...(model === undefined ? {} : { model }),
    };
  }

  /** The id of the runtime session now open, if one is. */
  get sessionId(): string | undefined {
    return this.#open?.session.id;
  }

  /** Once per turn: a turn the runtime went straight on to is the one the input that began it is for. */
  #reportTurnBegan(): void {
    if (this.#turnReportedOpen) return;
    this.#turnReportedOpen = true;
    this.#turnSeq += 1;
    this.#options.onEvent({ kind: "turn_began", turnSeq: this.#turnSeq });
    if (this.activity.summary !== null) this.#options.onActivityChanged?.();
  }

  #turnEnded(open: OpenSession, outcome: TurnOutcome, endedAt = Date.now()): void {
    if (this.#handingOver) {
      this.#endedDuringHandOver.push({ open, outcome, endedAt });
      return;
    }
    // A runtime that goes straight on with what it had queued is in its next turn already: that one is open now.
    open.turnOpen = !open.exited && open.session.state() !== "idle";
    this.#unreadNoticePending = false;
    // At rest, every delivery the runtime took has had its turn. Otherwise one that waited is in the turn that follows.
    if (open.exited || open.session.state() === "idle") this.#deliveredThrough = this.#takenThrough;
    this.#options.onEvent({
      kind: "turn_ended",
      outcome,
      sessionId: open.session.id,
      ...this.#spending(),
      deliveredThrough: this.#deliveredThrough,
      ...(this.#turnReportedOpen ? { turnSeq: this.#turnSeq } : {}),
      contextTokens: open.session.contextTokens?.() ?? null,
      endedAt,
    });
    this.#turnReportedOpen = false;
    if (open.turnOpen) this.#reportTurnBegan();
    this.#deliveredThrough = this.#takenThrough;
    // What the runtime had queued is the next turn's input. A process that ended runs nothing more.
    const given = this.#givenAfterTurn.splice(0);
    if (!open.exited) for (const tell of given) tell();
    // Before whatever comes next for this session: what the turn wrote is recorded as known to it.
    const { memory } = this.#options;
    const endedWell = outcome.kind === "completed";
    if (memory !== undefined) void this.#inOrder(() => memory.afterTurn(open.session.id, endedWell));
    this.#sendHeld();
    // A turn about the memory does not lead to another: the next comes after a turn of the agent's own.
    const maintained = open.maintenanceTurn;
    open.maintenanceTurn = false;
    if (maintained) clearTimeout(this.#tidyTimer);
    else this.#armTidyTimer(open, outcome);
    this.#armIdleTimer();
  }

  /** What was held during a compaction goes out as one input: into the running turn, or as a new one. */
  #sendHeld(): void {
    if (this.#held.length === 0) return;
    const held = this.#held;
    this.#held = [];
    const text = held.map((delivery) => delivery.text).join("\n\n");
    const deliverySeq = Math.max(0, ...held.map((delivery) => delivery.deliverySeq ?? 0));
    const onGiven = (): void => {
      for (const delivery of held) delivery.onGiven?.();
    };
    // The guide as the latest of them that said anything of it found it: a null there counts as much as a Doc.
    const guide = held.findLast((delivery) => delivery.guide !== undefined)?.guide;
    // Urgent, so that it is not folded: it was already counted as the turn's notice when it was held.
    void this.#inOrder(async () => {
      const result = await this.#deliver({ text, urgent: true, deliverySeq, onGiven, ...(guide === undefined ? {} : { guide }) });
      // Whoever sent a delivery was told only that it was held. Notices may be lost; the server's messages may not.
      if (result === "refused" && deliverySeq > 0) this.#options.onEvent({ kind: "delivery_refused" });
    });
  }

  /** Counts from the end of a turn that ended well: after one that went wrong, the Run is about to be ended. */
  #armTidyTimer(open: OpenSession, outcome: TurnOutcome): void {
    const { tidyMemoryAfterRestMs } = this.#options;
    clearTimeout(this.#tidyTimer);
    if (tidyMemoryAfterRestMs === undefined || outcome.kind !== "completed") return;
    this.#tidyTimer = setTimeout(() => {
      this.#inOrder(() => this.#tidyMemoryAtRest(open)).catch((error: unknown) => {
        console.error("Asking a session to shorten MEMORY.md failed; it is left as it is.", error);
      });
    }, tidyMemoryAfterRestMs);
    this.#tidyTimer.unref();
  }

  /**
   * Counts from the end of a turn. A turn that is running when the time is up means the session was not idle:
   * the end of that turn counts again. Between turns, something unfinished is looked at again a while later.
   */
  #armIdleTimer(after = this.#options.idleLimitMs): void {
    const { idleLimitMs } = this.#options;
    if (idleLimitMs === undefined || after === undefined) return;
    clearTimeout(this.#idleTimer);
    this.#idleTimer = setTimeout(() => {
      if (this.#closed) return;
      const open = this.#open;
      const live = open !== null && !open.exited;
      if (live && open.session.state() !== "idle") return;
      if (this.#busyBetweenTurns(live ? open : null) === undefined) this.#options.onEvent({ kind: "idle_limit" });
      else this.#armIdleTimer(Math.min(idleLimitMs, IDLE_RECHECK_MS));
    }, after);
    this.#idleTimer.unref();
  }
}
