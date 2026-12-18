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
import type { Delivery, DeliveryResult, McpCallable, RunSessionOptions } from "./runSessionTypes.ts";
import { TurnAccounts } from "./turnAccounts.ts";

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

/** What the runtime reported, as it is taken up: in the order it came. */
type Reported =
  | { readonly kind: "ended"; readonly open: OpenSession; readonly outcome: TurnOutcome; readonly endedAt: number; readonly inputIds?: readonly string[] }
  | { readonly kind: "began"; readonly open: OpenSession }
  | { readonly kind: "exited"; readonly open: OpenSession };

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
  /** Which turn each numbered delivery the runtime took belongs to. */
  readonly #accounts = new TurnAccounts();
  /** Input is being handed to the runtime, and which turn it goes to is not known yet. */
  #handingOver = false;
  /** What to call when the running turn ends: the runtime has queued input for the turn after it. */
  #givenAfterTurn: (() => void)[] = [];
  /** A turn was reported as begun whose end has not been reported. */
  #turnReportedOpen = false;
  /** The number of the last turn reported as begun, counted on across every session the Run opens. */
  #turnSeq = 0;
  /** What the runtime reported meanwhile, taken up in order once it is known where the input went. */
  #reportedDuringHandOver: Reported[] = [];
  /** The end of a turn that may have left input for a turn the runtime begins itself, until that is known. */
  #endHeld: { readonly end: Extract<Reported, { kind: "ended" }>; readonly timer: NodeJS.Timeout } | undefined;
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
  get activity(): {
    readonly atWork: boolean;
    readonly lastActivityAt: number;
    readonly summary: string | null;
    readonly lastRuntimeEventAt: number | null;
    readonly context: ContextReading | null;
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
    if (this.#held.length > 0 || this.#givenAfterTurn.length > 0) return BUSY.inputWaits;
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

  async #deliver(delivery: Delivery): Promise<DeliveryResult> {
    const { text, urgent } = delivery;
    if (this.#closed) return "closed";
    // Reported first, and nothing it may have left for the next turn is counted as run: what it was given waits on.
    this.#releaseEnd({ wentOn: false });
    if (delivery.mcp !== undefined) this.#mcp = delivery.mcp;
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
      return "refused";
    }
    return "added_to_turn";
  }

  /**
   * Hands input to the runtime, named so that a turn's end can say whether it ran it, and records where it went. The
   * runtime may report a turn's end, a turn it began, or its exit before it says where the input landed: those are
   * taken up afterwards, in the order they came, with the turn this input began among them.
   */
  async #handOver(
    { deliverySeq = 0, onGiven }: Delivery,
    { open, toIdleSession }: { readonly open: OpenSession; readonly toIdleSession: boolean },
    give: (options: InputOptions) => Promise<InputResult>,
  ): Promise<InputResult> {
    const inputId = randomUUID();
    this.#handingOver = true;
    let result: InputResult | undefined;
    try {
      result = await give({ inputId });
      return result;
    } finally {
      this.#handingOver = false;
      const reported = this.#reportedDuringHandOver.splice(0);
      if (result?.accepted === true) {
        this.#accounts.took(deliverySeq, inputId, result.landed);
        if (onGiven !== undefined && result.landed === "queued") this.#givenAfterTurn.push(onGiven);
        else onGiven?.();
        // The turn it began: in an idle session, before whatever the runtime reported meanwhile. Meant for a running
        // turn, after that turn's end: the turn had just ended.
        const at = toIdleSession ? 0 : reported.findIndex((each) => each.kind === "ended") + 1;
        if (result.landed === "new_turn") reported.splice(at, 0, { kind: "began", open });
      }
      this.#takeUp(reported);
    }
  }

  /**
   * What the runtime reported, in order. Whether it went on after a turn's end is what it reported next; after the last
   * thing it reported, its state now says.
   */
  #takeUp(reported: readonly Reported[]): void {
    for (const [index, each] of reported.entries()) {
      if (each.kind === "began") this.#began(each.open);
      else if (each.kind === "exited") this.#exited(each.open);
      else {
        const next = reported[index + 1];
        this.#turnEnded(each, next === undefined ? !each.open.exited && each.open.session.state() !== "idle" : next.kind === "began");
      }
    }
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
        if (attempt === "first" && delivery.freshSession === true) await this.#leaveQuietSession();
        // A tool the open session has not read, or a sign-in switched since it opened: closed and continued. Kept when not quiet.
        const stale = this.#open !== null && (hasNewTool(this.#mcp, this.#open.mcp) || this.#onEarlierLogin(this.#open));
        if (attempt === "first" && stale && this.#open !== null && this.#isQuiet(this.#open)) await this.#disposeOpenSession();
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
      if (result.accepted) return "started_turn";
      // The session is fine and busy: someone else's turn. Nothing a new session would change.
      if (!result.reopenMayHelp) return "refused";
      refusal = result;
      // Not left for a new session while it holds input it has not run, which would be lost: the Run fails instead,
      // and the server gives that input again.
      if (attempt === "first" && !this.#accounts.waiting) await this.#disposeOpenSession();
      else break;
    }
    return this.#startFailed(refusal?.code ?? "refused", refusal?.reason ?? "The runtime refused the input.");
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
    // Said again: the new session does not know where it works, or why.
    this.#startNoteGiven = false;
  }

  /** The machine's sign-in was switched since the session opened: it is still on the account it was opened with. */
  #onEarlierLogin(open: OpenSession): boolean {
    const { login } = this.#options;
    return login !== undefined && open.login !== login.generation();
  }

  /**
   * Nothing of the session's would be lost by closing it: no turn, no input waiting for it (held, or taken by the
   * runtime for a turn it has not yet run), no task of the runtime's.
   */
  #isQuiet(open: OpenSession): boolean {
    const waits = this.#held.length > 0 || this.#givenAfterTurn.length > 0 || this.#accounts.waiting;
    return open.session.state() === "idle" && !waits && open.session.unfinishedTasks() === 0;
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
    const result = await this.#handOver(above.delivery, { open, toIdleSession: true }, (given) => open.session.prompt(input, given));
    if (result.accepted) {
      open.awaitsFirstInput = false;
      open.memorySeenAs = open.session.id;
      // As of what the input showed: another session may have taken in more while the runtime was given it.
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
    // Under the id the session has had so far: a runtime may give a session it continues a new one once it takes input.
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
   * The session has been at rest for a while. When it still is, with nothing held for it, and its agent's
   * memory is due to be tidied or its MEMORY.md to be shortened, it gets a turn for that. A runtime that
   * will not take the note is left alone; the memory is told which, and decides when to ask again.
   */
  async #tidyMemoryAtRest(open: OpenSession): Promise<void> {
    const { memory } = this.#options;
    this.#releaseEnd({ wentOn: false });
    const atRest =
      !this.#closed && !this.#draining && open === this.#open && !open.exited && open.session.state() === "idle" && this.#held.length === 0 && !this.#onEarlierLogin(open);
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
  }

  #startFailed(code: string, reason: string): DeliveryResult {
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
    // Events arrive while `open` is still being assigned, so they find it through this holder.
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
        // The runtime no longer has the conversation. A new one, with the memory index, is the best that is left.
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
      memorySeenAs: resumed ? (this.#resume as string) : session.id,
      mcp,
      login,
    };
    this.#open = holder.open;
    // Known before the session has any input: a Run that ends before its first turn leaves the record behind.
    await this.#named(session.id);
    return holder.open;
  }

  async #disposeOpenSession(): Promise<void> {
    const open = this.#open;
    if (open === null) return;
    this.#open = null;
    // What it took and did not run, no turn of the next session runs: never counted as run.
    this.#accounts.dropped();
    this.#usageOfEarlierSessions = addUsage(this.#usageOfEarlierSessions, open.session.usage() ?? NO_USAGE);
    const byModel = open.session.usageByModel?.() ?? [];
    this.#usageByModelOfEarlierSessions = addModelUsage(this.#usageByModelOfEarlierSessions, byModel);
    this.#modelOfEarlierSessions = byModel[0]?.model ?? this.#modelOfEarlierSessions;
    await open.session.dispose();
  }

  /** A turn began, the runtime's own or one Pier began: what the runtime held for its next turn is this one's. */
  #began(open: OpenSession): void {
    // The turn before it ended, and the runtime went on: what it may have left for the next turn is this one's.
    this.#releaseEnd({ wentOn: true });
    if (open.turnOpen || open.exited) return;
    open.turnOpen = true;
    this.#accounts.began();
    this.#reportTurnBegan();
  }

  /** The runtime's process ended. A turn it ran fails; so does input it held for a turn, which nothing will run now. */
  #exited(open: OpenSession): void {
    open.exited = true;
    this.#releaseEnd({ wentOn: false });
    if (open.turnOpen) this.#turnEnded({ kind: "ended", open, outcome: RUNTIME_EXITED, endedAt: Date.now() }, false);
    else if (this.#accounts.waiting) this.#reportEnd(open, RUNTIME_EXITED, Date.now(), false);
  }

  #onRuntimeEvent(open: OpenSession, event: RuntimeEvent): void {
    // A session that was replaced or closed may still report; its Run has moved on.
    if (open !== this.#open) return;
    if (event.kind === "compaction_ended") return this.#sendHeld();
    const reported: Reported =
      event.kind === "turn_ended"
        ? { kind: "ended", open, outcome: event.outcome, endedAt: Date.now(), ...(event.inputIds === undefined ? {} : { inputIds: event.inputIds }) }
        : event.kind === "turn_began"
          ? { kind: "began", open }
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
   * A turn ended, and the runtime went on to another or not. It settles what it ran. Input handed into it that it may
   * have left for the next turn (`TurnAccounts`) is the next turn's when the runtime went on. When it is at rest after a
   * turn that ended well, its end is held a while to see whether it begins a turn of its own; the end of a turn that
   * went wrong is reported at once.
   */
  #turnEnded(end: Extract<Reported, { kind: "ended" }>, wentOn: boolean): void {
    const { open, outcome, inputIds } = end;
    // A turn ran after the one held: the runtime went on.
    this.#releaseEnd({ wentOn: true });
    // One that ran unseen still ran what waited for it.
    if (!open.turnOpen) this.#accounts.began();
    open.turnOpen = false;
    this.#accounts.ended(inputIds);
    if (this.#accounts.unsure && !wentOn && !open.exited && outcome.kind === "completed") {
      const timer = setTimeout(() => this.#releaseEnd({ wentOn: false, rested: true }), WENT_ON_WITHIN_MS);
      timer.unref();
      this.#endHeld = { end, timer };
      return;
    }
    this.#accounts.resolveUnsure(wentOn ? "next" : "settled");
    this.#reportEnd(open, outcome, end.endedAt, wentOn);
  }

  /**
   * Reports the end that was held. Input it may have left for the next turn counts as run only when the runtime has
   * rested since; otherwise it waits for the next turn, which the runtime began (`wentOn`) or Pier is about to begin.
   */
  #releaseEnd({ wentOn, rested = false }: { readonly wentOn: boolean; readonly rested?: boolean }): void {
    const held = this.#endHeld;
    if (held === undefined) return;
    this.#endHeld = undefined;
    clearTimeout(held.timer);
    this.#accounts.resolveUnsure(rested ? "settled" : "next");
    this.#reportEnd(held.end.open, held.end.outcome, held.end.endedAt, wentOn);
  }

  #reportEnd(open: OpenSession, outcome: TurnOutcome, endedAt: number, wentOn: boolean): void {
    this.#unreadNoticePending = false;
    this.#options.onEvent({
      kind: "turn_ended",
      outcome,
      sessionId: open.session.id,
      ...this.#spending(),
      deliveredThrough: this.#accounts.through,
      ...(this.#turnReportedOpen ? { turnSeq: this.#turnSeq } : {}),
      contextTokens: open.session.contextTokens?.() ?? null,
      endedAt,
      ...(this.#onEarlierLogin(open) ? { accountSwitched: true as const } : {}),
    });
    this.#turnReportedOpen = false;
    // A runtime that goes straight on with what it had queued is in its next turn already: that one is open now.
    if (wentOn) this.#began(open);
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
