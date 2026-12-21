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
 * - A session opened before the machine's sign-in was switched to another account (loginGate.ts) is not given a new
 *   turn: what comes while it is at work is held, and the next turn goes to a session continued on the new sign-in.
 * - A runtime that will not take input gets one new session and one more try, then the Run is reported failed.
 * - A session idle past its limit is reported, so that its process can be stopped.
 * - A session that has been at rest for a while may be given one turn of its own to look after its agent's
 *   memory: to tidy it now and then, or to shorten a MEMORY.md that has outgrown what new sessions are shown.
 *   It is never interrupted for that, and such a turn does not lead to another.
 *
 * It does not kill processes or talk to the server; `runSupervisor.ts` does both.
 */

import { randomUUID } from "node:crypto";

import { BUSY } from "../service/drainStatus.ts";
import type { NoteOutcome } from "../memory/agentMemory.ts";
import type { ReleaseBlock } from "../release/sessionReleases.ts";
import {
  addModelUsage,
  addUsage,
  NO_USAGE,
  ResumeTargetMissingError,
  RuntimeRefusedError,
  type ContextReading,
  type InputOptions,
  type InputResult,
  type ModelUsage,
  type RunUsage,
  type RuntimeEvent,
  type RuntimeSession,
  type TurnOutcome,
} from "../runtime/runtimeSession.ts";
import type { Delivery, DeliveryResult, McpCallable, RunSessionOptions, SteerResult } from "./runSessionTypes.ts";
import { placeHandOverStep, runtimeWentOn, TurnAccounts, type HandOverStep, type ReportedStep } from "./turnAccounts.ts";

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
  /** Failure of a numbered queued or steered input dropped while another turn was open, reported once that turn ends. */
  droppedOutcome: { readonly outcome: TurnOutcome; readonly endedAt: number } | undefined;
  /** The remote MCP servers it was opened with an entry for, and the tools each had for it then. */
  readonly mcp: readonly McpCallable[];
  /** The generation of the sign-in it was opened on (loginGate.ts). */
  readonly login: number;
}

/** Whether `now` names a tool that `then` did not: one more to call, never one fewer, which the server refuses by itself. */
const hasNewTool = (now: readonly McpCallable[], then: readonly McpCallable[]): boolean =>
  now.some(({ name, tools }) => tools.some((tool) => then.find((each) => each.name === name)?.tools.includes(tool) !== true));

/** How soon a session that was due to be stopped, but still had something unfinished, is looked at again. */
export const IDLE_RECHECK_MS = 10 * 60 * 1_000;

const RUNTIME_EXITED: TurnOutcome = {
  kind: "failed",
  failure: "runtime_exited",
  reason: "The runtime's process ended before the turn did.",
};

/**
 * How long the end of a turn that may have left input for the next is held, to see whether the runtime begins a turn of
 * its own with it. Claude Code begins one within milliseconds; one that comes later is counted as if the input was run.
 */
export const WENT_ON_WITHIN_MS = 1_000;

type Reported = ReportedStep<OpenSession>;
type TakenUp = HandOverStep<OpenSession>;

export class RunSession {
  readonly #options: RunSessionOptions;
  #open: OpenSession | null = null;
  /** The remote MCP servers the Run may call, as the latest delivery said. */
  #mcp: readonly McpCallable[] = [];
  /** The conversation to resume when a session must be opened: the Run's own once it has one. */
  #resume: string | undefined;
  /** Whether a turn has been given `startNote`. */
  #startNoteGiven = false;
  /** The sessions `onSessionNamed` has been told of. */
  readonly #namedSessions = new Set<string>();
  #usageOfEarlierSessions: RunUsage = NO_USAGE;
  #usageByModelOfEarlierSessions: readonly ModelUsage[] = [];
  /** The model a session the Run closed last named. */
  #modelOfEarlierSessions: string | undefined;
  #unreadNoticePending = false;
  #held: Delivery[] = [];
  #flushQueued = false;
  /** Which turn each delivery the runtime took belongs to, with any queued `onGiven` callback. */
  readonly #accounts = new TurnAccounts();
  /** Input is being handed to the runtime, and which turn it goes to is not known yet. */
  #handingOver = false;
  /** A turn was reported as begun whose end has not been reported. */
  #turnReportedOpen = false;
  /** The number of the last turn reported as begun, counted on across every session the Run opens. */
  #turnSeq = 0;
  /** What the runtime reported meanwhile, taken up in order once it is known where the input went. */
  #reportedDuringHandOver: Reported[] = [];
  /** The end of a turn that may have left input for a turn the runtime begins itself, until that is known. */
  #endHeld: { readonly end: Extract<Reported, { kind: "ended" }>; readonly timer: NodeJS.Timeout; due: boolean } | undefined;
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
   * delivery handed over, or anything reported by the runtime), what its
   * root agent is doing right now in an open turn, and how full its context is.
   */
  get activity(): { readonly atWork: boolean; readonly lastActivityAt: number; readonly summary: string | null; readonly lastRuntimeEventAt: number | null; readonly context: ContextReading | null } {
    const open = this.#open;
    const live = open !== null && !open.exited;
    const atWork = live && open.session.state() !== "idle";
    const current = atWork ? open.session.currentActivity?.() : undefined;
    return {
      atWork,
      lastActivityAt: Math.max(this.#lastDeliveryAt, live ? open.session.lastActivityAt() : 0),
      summary: current?.summary ?? null,
      lastRuntimeEventAt: current?.lastEventAt ?? null,
      context: live ? (open.session.context?.() ?? null) : null,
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
   * Hands `text` into the turn running now, and nowhere else (T-1462): refused when no turn runs, while the runtime
   * compacts, in a session from before a sign-in switch, or when the runtime cannot steer. It never begins a turn nor
   * waits for one. The end of the turn that runs it names it as settled, or as left for a turn the runtime began itself.
   */
  steer(text: string, steerId: string): Promise<SteerResult> {
    return this.#inOrder(async () => {
      if (this.#closed) return "closed";
      const open = this.#open;
      const steer = open?.session.steer?.bind(open.session);
      // Read and handed over with nothing awaited between, so that the turn cannot end in between as far as Pier knows.
      if (open === null || open.exited || steer === undefined || this.#endHeld !== undefined || this.#onEarlierLogin(open)) return "refused";
      if (open.session.state() !== "running") return "refused";
      try {
        const result = await this.#handOver({ text, urgent: true }, { open, toIdleSession: false, steerId }, (given) => steer(text, given));
        return result.accepted ? "steered" : "refused";
      } catch {
        return "refused";
      }
    });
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
    if (live && open.session.state() !== "idle") return BUSY.turn;
    return this.#busyBetweenTurns(live ? open : null);
  }

  /** While true, no turn of Pier's own is begun; one already begun is waited for like any turn. */
  setDraining(draining: boolean): void {
    this.#draining = draining;
  }

  /** What keeps a session that runs no turn from being quiet. */
  #busyBetweenTurns(live: OpenSession | null): string | undefined {
    if (this.#endHeld !== undefined) return BUSY.turn;
    if (this.#workPending > 0 || this.#handingOver) return BUSY.inputOnItsWay;
    if (this.#held.length > 0 || (live !== null && this.#accounts.inSession)) return BUSY.inputWaits;
    if (live !== null && live.session.unfinishedTasks() > 0) return BUSY.background;
    return undefined;
  }

  /** The agent has read its conversations: the next ordinary delivery is a notice again. */
  noticeRead(): void {
    this.#unreadNoticePending = false;
  }

  /** Ends the session. Later deliveries answer `closed`. */
  close(): Promise<void> {
    return this.#inOrder(async () => {
      this.#releaseEnd({ wentOn: false });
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

  #mustHold(): boolean {
    const open = this.#open;
    if (open === null || open.exited) return false;
    const state = open.session.state();
    return state === "compacting" || (state !== "idle" && this.#onEarlierLogin(open));
  }

  async #deliver(delivery: Delivery): Promise<DeliveryResult> {
    if (this.#closed) return "closed";
    if (this.#held.length > 0 && !this.#mustHold()) await this.#flushHeld();
    return this.#deliverOne(delivery, false);
  }

  async #deliverOne(delivery: Delivery, fromFlush: boolean): Promise<DeliveryResult> {
    const { text, urgent } = delivery;
    if (this.#closed) return "closed";
    if (delivery.mcp !== undefined) this.#mcp = delivery.mcp;
    this.#lastDeliveryAt = Date.now();
    // What a busy session is to be shown above the input is worked out first: nothing may be awaited between reading
    // the session's state and handing it the input, or it could begin to compact in between.
    const busy = this.#open !== null && !this.#open.exited && this.#open.session.state() !== "idle" ? this.#open : undefined;
    const above = busy === undefined ? undefined : await this.#above(busy, delivery);
    if (this.#closed) return "closed";
    if (!fromFlush && this.#held.length > 0 && !this.#mustHold()) {
      await this.#flushHeld();
      return this.#deliverOne(delivery, false);
    }
    const state = this.#open === null || this.#open.exited ? "idle" : this.#open.session.state();
    if (state === "idle") return this.#startTurn(delivery);
    // It was at rest a moment ago, or is another session now: look again.
    if (above === undefined || this.#open !== busy) return this.#deliverOne(delivery, fromFlush);

    if (!urgent) {
      if (this.#unreadNoticePending) return "folded";
      this.#unreadNoticePending = true;
    }
    // Kept for the next turn, which a session on the sign-in the machine is on now takes.
    if (state === "compacting" || this.#onEarlierLogin(busy)) {
      this.#held.push(delivery);
      return "held";
    }
    const open = busy;
    const input = this.#withAbove(above.text, text);
    const result = await this.#handOver(above.delivery, { open, toIdleSession: false }, (given) => open.session.deliverNow(input, given));
    if (!result.accepted) {
      if (!urgent) this.#unreadNoticePending = false;
      this.#accounts.lost(delivery.deliverySeq ?? 0);
      return "refused";
    }
    return "added_to_turn";
  }

  /**
   * Hands input to the runtime, named so that a turn's end can say whether it ran it, and records where it went. The
   * runtime may report a turn's end, a turn it began, a dropped input, or its exit before it says where the input
   * landed: those are taken up afterwards in chronological order with this delivery's placement among them.
   */
  async #handOver(
    { deliverySeq = 0, onGiven }: Delivery,
    { open, toIdleSession, steerId }: { readonly open: OpenSession; readonly toIdleSession: boolean; readonly steerId?: string },
    give: (options: InputOptions) => Promise<InputResult>,
  ): Promise<InputResult> {
    const inputId = steerId ?? randomUUID();
    this.#handingOver = true;
    let result: InputResult | undefined;
    try {
      result = await give({ inputId });
      return result;
    } finally {
      this.#handingOver = false;
      const reported = this.#reportedDuringHandOver.splice(0);
      const stillRunning = !open.exited && open.session.state() !== "idle";
      const took = result?.accepted === true
        ? ({ kind: "took" as const, open, seq: deliverySeq, inputId, landed: result.landed, adapterQueued: result.adapterQueued === true, ...(onGiven === undefined ? {} : { onGiven }), ...(steerId === undefined ? {} : { steerId }) })
        : undefined;
      this.#takeUp(took === undefined ? reported : placeHandOverStep(reported, { toIdleSession, stillRunning }, took));
      const lastTurn = reported.findLast((each) => each.kind === "ended" || each.kind === "began");
      if (took?.landed === "queued" && !stillRunning && !open.exited && lastTurn?.kind === "ended" && lastTurn.outcome.kind !== "completed") {
        this.#accounts.dropped();
      }
      if (this.#endHeld?.due === true) this.#releaseEnd({ wentOn: false, rested: true });
    }
  }

  /** Replays buffered runtime reports and accepted deliveries in chronological order. */
  #takeUp(steps: readonly TakenUp[]): void {
    for (const [index, each] of steps.entries()) {
      if (each.kind === "began") this.#began(each.open, each.inputIds);
      else if (each.kind === "dropped") this.#inputDropped(each);
      else if (each.kind === "exited") this.#exited(each.open);
      else if (each.kind === "took") {
        this.#accounts.took(each.seq, each.inputId, each.landed, { adapterQueued: each.adapterQueued, ...(each.onGiven === undefined ? {} : { onGiven: each.onGiven }), steerId: each.steerId });
        if (each.landed === "new_turn") this.#began(each.open, [each.inputId]);
      } else this.#turnEnded(each, runtimeWentOn(steps, index + 1));
    }
  }

  async #startTurn(delivery: Delivery): Promise<DeliveryResult> {
    const seq = delivery.deliverySeq ?? 0;
    const { memory } = this.#options;
    await memory?.bringUpToDate();
    let refusal: Extract<InputResult, { accepted: false }> | undefined;
    for (const attempt of ["first", "after_reopen"] as const) {
      let open: OpenSession;
      try {
        // A process that ended while idle is no refusal: it gets a new session without using up the retry.
        if (this.#open?.exited === true) await this.#disposeOpenSession();
        if (attempt === "first" && delivery.freshSession === true) await this.#leaveQuietSession();
        // A tool the open session has not read, or a sign-in switched since it opened: closed and continued. Kept when not quiet.
        const stale = this.#open !== null && (hasNewTool(this.#mcp, this.#open.mcp) || this.#onEarlierLogin(this.#open));
        if (attempt === "first" && stale && this.#open !== null && this.#isQuiet(this.#open)) await this.#disposeOpenSession();
        open = this.#open ?? (await this.#openSession());
      } catch (error) {
        const code = error instanceof RuntimeRefusedError ? error.failure : "open_failed";
        return this.#startFailed(code, error instanceof Error ? error.message : String(error), seq);
      }

      let result: InputResult;
      try {
        result = await this.#prompt(open, delivery);
      } catch (error) {
        return this.#startFailed("input_failed", error instanceof Error ? error.message : String(error), seq);
      }
      if (result.accepted) return "started_turn";
      // The session is fine and busy: someone else's turn. Nothing a new session would change.
      if (!result.reopenMayHelp) {
        this.#accounts.lost(seq);
        return "refused";
      }
      refusal = result;
      // Not left for a new session while it holds input it has not run, which would be lost: the Run fails instead.
      if (attempt === "first" && !this.#accounts.holdingDelivery) await this.#disposeOpenSession();
      else break;
    }
    return this.#startFailed(refusal?.code ?? "refused", refusal?.reason ?? "The runtime refused the input.", seq);
  }

  /**
   * Closes the session so that the next one opened is new, when nothing of the old one's would be lost: no turn
   * running, no input waiting for it, no task of the runtime's own unfinished. A session that is not quiet is kept,
   * and the delivery goes to it. The Run, and whatever it started outside the runtime, goes on.
   */
  async #leaveQuietSession(): Promise<void> {
    const open = this.#open;
    if (open !== null && !open.exited) {
      if (!this.#isQuiet(open)) return;
      await this.#disposeOpenSession();
    }
    this.#resume = undefined;
    this.#startNoteGiven = false;
  }

  /** The machine's sign-in was switched since the session opened: it is still on the account it was opened with. */
  #onEarlierLogin(open: OpenSession): boolean {
    const { login } = this.#options;
    return login !== undefined && open.login !== login.generation();
  }

  /** Nothing of the session's would be lost by closing it: no turn, no held or queued input, no task of the runtime's. */
  #isQuiet(open: OpenSession): boolean {
    const waits = this.#held.length > 0 || this.#accounts.inSession;
    return open.session.state() === "idle" && this.#endHeld === undefined && !waits && open.session.unfinishedTasks() === 0;
  }

  /**
   * Gives an idle session the input that starts its next turn, under what it has to be shown of the
   * agent's memory first. Accepted, the session has seen the memory as that input showed it.
   */
  async #prompt(open: OpenSession, delivery: Delivery, handOver?: { reached: boolean }): Promise<InputResult> {
    const { text } = delivery;
    const { memory } = this.#options;
    const shown = await (open.awaitsFirstInput ? memory?.indexBlock() : memory?.updateBlockFor(open.memorySeenAs));
    const above = await this.#above(open, delivery);
    const withAbove = this.#withAbove(above.text, text);
    const input = shown === undefined || shown.text === "" ? withAbove : `${shown.text}\n\n${withAbove}`;
    if (handOver !== undefined) handOver.reached = true;
    const result = await this.#handOver(above.delivery, { open, toIdleSession: true }, (given) => open.session.prompt(input, given));
    if (result.accepted) {
      open.awaitsFirstInput = false;
      open.memorySeenAs = open.session.id;
      await memory?.markSeen(open.session.id, shown?.asOf);
      await this.#named(open.session.id);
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
    const { guides, releases, startNote } = this.#options;
    const fresh = open.awaitsFirstInput;
    const note = startNote === undefined || this.#startNoteGiven || open.maintenanceTurn ? "" : startNote;
    const seenAs = open.memorySeenAs;
    const release: ReleaseBlock = releases === undefined || open.maintenanceTurn ? { text: "" } : await releases.blockFor(seenAs, { fresh });
    const guide = (await guides?.blockFor(seenAs, delivery.guide, { fresh })) ?? "";
    if (guides === undefined && releases === undefined && note === "") return { text: "", delivery };
    return {
      text: [release.text, guide, note].filter((block) => block !== "").join("\n\n"),
      delivery: {
        ...delivery,
        onGiven: () => {
          if (note !== "") this.#startNoteGiven = true;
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
   * The session has been at rest for a while. When it still is, with nothing held or waiting in it, and its agent's
   * memory is due to be tidied or its MEMORY.md to be shortened, it gets a turn for that.
   */
  async #tidyMemoryAtRest(open: OpenSession): Promise<void> {
    const { memory } = this.#options;
    const atRest =
      !this.#closed && !this.#draining && open === this.#open && !open.exited &&
      open.session.state() === "idle" && this.#endHeld === undefined && this.#held.length === 0 && !this.#accounts.inSession && !this.#onEarlierLogin(open);
    if (memory === undefined || !atRest) return;
    const note = await memory.takeMaintenance(open.session.id);
    if (note === undefined) return;
    const handOver = { reached: false };
    let outcome: NoteOutcome;
    open.maintenanceTurn = true;
    try {
      outcome = (await this.#prompt(open, { text: note.text, urgent: true }, handOver)).accepted ? "accepted" : "refused";
    } catch {
      outcome = handOver.reached ? "unknown" : "refused";
    }
    await note.settle(outcome);
    if (outcome !== "accepted") {
      open.maintenanceTurn = false;
      return;
    }
    this.#lastDeliveryAt = Date.now();
  }

  #startFailed(code: string, reason: string, deliverySeq = 0): DeliveryResult {
    this.#releaseEnd({ wentOn: false });
    this.#accounts.lost(deliverySeq);
    this.#options.onEvent({ kind: "start_failed", code, reason, ...this.#spending() });
    return "refused";
  }

  async #named(sessionId: string): Promise<void> {
    if (this.#namedSessions.has(sessionId)) return;
    this.#namedSessions.add(sessionId);
    await this.#options.onSessionNamed?.(sessionId).catch((error: unknown) => {
      console.error(`Recording where session ${sessionId} works failed.`, error);
    });
  }

  async #openSession(): Promise<OpenSession> {
    const { driver, cwd, additionalDirectories, env, systemPrompt, model, effort, onLog, worktreesRoot, visibleTarget, taskRef, mcpEntry } = this.#options;
    const mcp = mcpEntry === undefined ? [] : this.#mcp;
    const base = {
      cwd,
      ...(mcpEntry === undefined || mcp.length === 0 ? {} : { mcpServers: mcp.map(({ name }) => mcpEntry(name)) }),
      ...(additionalDirectories === undefined || additionalDirectories.length === 0 ? {} : { additionalDirectories }),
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
    const holder: { open?: OpenSession } = {};
    const onEvent = (event: RuntimeEvent): void => {
      if (holder.open !== undefined) this.#onRuntimeEvent(holder.open, event);
    };

    let resumed = this.#resume !== undefined;
    const open = async (): Promise<RuntimeSession> => {
      try {
        return await driver.open(resumed ? { ...base, resume: this.#resume as string } : base, onEvent);
      } catch (error) {
        if (!(resumed && error instanceof ResumeTargetMissingError)) throw error;
        resumed = false;
        this.#resume = undefined;
        return await driver.open(base, onEvent);
      }
    };
    const { login: gate } = this.#options;
    const { value: session, generation: login } = gate === undefined ? { value: await open(), generation: 0 } : await gate.open(open);
    holder.open = {
      session,
      awaitsFirstInput: !resumed,
      turnOpen: false,
      exited: false,
      maintenanceTurn: false,
      droppedOutcome: undefined,
      memorySeenAs: resumed ? (this.#resume as string) : session.id,
      mcp,
      login,
    };
    this.#open = holder.open;
    await this.#named(session.id);
    return holder.open;
  }

  async #disposeOpenSession(): Promise<void> {
    const open = this.#open;
    if (open === null) return;
    this.#open = null;
    this.#accounts.dropped();
    this.#usageOfEarlierSessions = addUsage(this.#usageOfEarlierSessions, open.session.usage() ?? NO_USAGE);
    const byModel = open.session.usageByModel?.() ?? [];
    this.#usageByModelOfEarlierSessions = addModelUsage(this.#usageByModelOfEarlierSessions, byModel);
    this.#modelOfEarlierSessions = byModel[0]?.model ?? this.#modelOfEarlierSessions;
    await open.session.dispose();
  }

  /** A turn began, the runtime's own or one Pier began: what the runtime took for this turn is now its. */
  #began(open: OpenSession, inputIds?: readonly string[]): void {
    this.#releaseEnd({ wentOn: true });
    if (open.exited) return;
    if (open.turnOpen) {
      if (inputIds !== undefined && inputIds.length > 0) this.#accounts.began(inputIds);
      return;
    }
    open.turnOpen = true;
    this.#accounts.began(inputIds);
    this.#reportTurnBegan();
  }

  /** Input the runtime or its queue had accepted was dropped without running (`input_dropped`). */
  #inputDropped({ open, outcome, endedAt, inputId }: Extract<Reported, { kind: "dropped" }>): void {
    const dropped = this.#accounts.dropInput(inputId);
    if (dropped === undefined) return;
    if (dropped.wasTurn && open.turnOpen && !dropped.anyTurnLeft) {
      open.turnOpen = false;
      this.#accounts.resolveUnsure("gone");
      this.#accounts.dropped();
      this.#reportEnd(open, outcome, endedAt);
      return;
    }
    if (!open.turnOpen) {
      if (dropped.seq > 0) {
        this.#releaseEnd({ wentOn: false });
        this.#accounts.dropped();
        this.#reportEnd(open, outcome, endedAt);
      } else {
        this.#unreadNoticePending = false;
      }
      return;
    }
    if (dropped.seq > 0) open.droppedOutcome = { outcome, endedAt };
  }

  /** The runtime's process ended. A turn it ran fails; so does input it held for a turn, which nothing will run now. */
  #exited(open: OpenSession): void {
    open.exited = true;
    this.#releaseEnd({ wentOn: false });
    if (open.turnOpen) this.#turnEnded({ kind: "ended", open, outcome: RUNTIME_EXITED, endedAt: Date.now() }, false);
    else if (this.#accounts.holdingDelivery || open.droppedOutcome !== undefined) {
      open.droppedOutcome = undefined;
      this.#reportEnd(open, RUNTIME_EXITED, Date.now());
    }
    this.#accounts.dropped();
  }

  #onRuntimeEvent(open: OpenSession, event: RuntimeEvent): void {
    if (open !== this.#open) return;
    if (event.kind === "compaction_ended") return this.#sendHeld();
    const reported: Reported =
      event.kind === "turn_ended"
        ? { kind: "ended", open, outcome: event.outcome, endedAt: Date.now(), ...(event.inputIds === undefined ? {} : { inputIds: event.inputIds }) }
        : event.kind === "turn_began"
          ? { kind: "began", open, ...(event.inputIds === undefined ? {} : { inputIds: event.inputIds }) }
          : event.kind === "input_dropped"
            ? { kind: "dropped", open, outcome: event.outcome, endedAt: Date.now(), ...(event.inputId === undefined ? {} : { inputId: event.inputId }) }
            : { kind: "exited", open };
    if (this.#handingOver) this.#reportedDuringHandOver.push(reported);
    else this.#takeUp([reported]);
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

  /**
   * A turn ended, and the runtime went on to another or not. Completed turns settle what they ran; failed turns leave
   * their deliveries unsettled for retry. Ambiguous steers are held up to `WENT_ON_WITHIN_MS` while at rest.
   */
  #turnEnded(end: Extract<Reported, { kind: "ended" }>, wentOn: boolean): void {
    const { open, outcome, inputIds } = end;
    const endedWell = outcome.kind === "completed";
    this.#releaseEnd({ wentOn: true });
    if (!open.turnOpen) this.#began(open, inputIds);
    open.turnOpen = false;
    this.#accounts.ended(inputIds, endedWell);
    if (this.#accounts.unsure && !wentOn && !open.exited && endedWell && open.droppedOutcome === undefined) {
      const timer = setTimeout(() => {
        if (this.#handingOver) {
          if (this.#endHeld !== undefined) this.#endHeld.due = true;
          return;
        }
        this.#releaseEnd({ wentOn: false, rested: true });
      }, WENT_ON_WITHIN_MS);
      timer.unref();
      this.#endHeld = { end, timer, due: false };
      return;
    }
    this.#accounts.resolveUnsure(wentOn ? "next" : endedWell && open.droppedOutcome === undefined ? "settled" : "gone");
    if (!endedWell && !wentOn) this.#accounts.dropped();
    this.#reportEnd(open, outcome, end.endedAt);
  }

  /**
   * Reports the end that was held. Input it may have left for the next turn counts as run only when the runtime has
   * rested since; otherwise it waits for the next turn, which the runtime began (`wentOn`) or Pier is about to begin.
   */
  #releaseEnd({ rested = false }: { readonly wentOn: boolean; readonly rested?: boolean }): void {
    const held = this.#endHeld;
    if (held === undefined) return;
    this.#endHeld = undefined;
    clearTimeout(held.timer);
    this.#accounts.resolveUnsure(rested ? "settled" : "next");
    this.#reportEnd(held.end.open, held.end.outcome, held.end.endedAt);
  }

  #emitTurnEnded(open: OpenSession, outcome: TurnOutcome, endedAt: number, turnSeq?: number): void {
    const { steered, steering } = this.#accounts.takeSteers();
    this.#options.onEvent({
      kind: "turn_ended",
      outcome,
      sessionId: open.session.id,
      ...this.#spending(),
      deliveredThrough: this.#accounts.through,
      ...(turnSeq === undefined ? {} : { turnSeq }),
      contextTokens: open.session.contextTokens?.() ?? null,
      endedAt,
      ...(this.#onEarlierLogin(open) ? { accountSwitched: true as const } : {}),
      ...(steered.length === 0 ? {} : { steered }),
      ...(steering.length === 0 ? {} : { steering }),
    });
  }

  #reportEnd(open: OpenSession, outcome: TurnOutcome, endedAt: number): void {
    this.#unreadNoticePending = false;
    this.#emitTurnEnded(open, outcome, endedAt, this.#turnReportedOpen ? this.#turnSeq : undefined);
    this.#turnReportedOpen = false;
    const endedWell = outcome.kind === "completed";
    const pendingDrop = open.droppedOutcome;
    open.droppedOutcome = undefined;
    if (endedWell && pendingDrop !== undefined) {
      this.#accounts.dropped();
      this.#emitTurnEnded(open, pendingDrop.outcome, pendingDrop.endedAt);
      clearTimeout(this.#tidyTimer);
      this.#armIdleTimer();
      return;
    }
    const { memory } = this.#options;
    if (memory !== undefined) void this.#inOrder(() => memory.afterTurn(open.session.id, endedWell));
    this.#sendHeld();
    const maintained = open.maintenanceTurn;
    open.maintenanceTurn = false;
    if (maintained) clearTimeout(this.#tidyTimer);
    else this.#armTidyTimer(open, outcome);
    this.#armIdleTimer();
  }

  /** Schedules an in-order flush of `#held` without clearing `#held` ahead of already-queued `#inOrder` deliveries. */
  #sendHeld(): void {
    if (this.#held.length === 0 || this.#flushQueued) return;
    this.#flushQueued = true;
    void this.#inOrder(async () => {
      this.#flushQueued = false;
      await this.#flushHeld();
    });
  }

  /** Sends everything held during compaction as one urgent delivery once the session can take input again. */
  async #flushHeld(): Promise<void> {
    if (this.#closed || this.#held.length === 0 || this.#mustHold()) return;
    const held = this.#held.splice(0);
    const text = held.map((delivery) => delivery.text).join("\n\n");
    const deliverySeq = Math.max(0, ...held.map((delivery) => delivery.deliverySeq ?? 0));
    const onGiven = (): void => {
      for (const delivery of held) delivery.onGiven?.();
    };
    const guide = held.findLast((delivery) => delivery.guide !== undefined)?.guide;
    const result = await this.#deliverOne({ text, urgent: true, deliverySeq, onGiven, ...(guide === undefined ? {} : { guide }) }, true);
    if (result === "refused" && deliverySeq > 0) this.#options.onEvent({ kind: "delivery_refused" });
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
