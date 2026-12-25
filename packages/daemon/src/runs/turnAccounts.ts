/**
 * Which turn each delivery a Run's runtime took belongs to, so that a turn's end settles only what a completed turn
 * ran, and deferred `onGiven` callbacks fire only when a turn actually claims their queued input (T-1180, T-1219).
 * What a turn's end does not settle stays with the server, which gives it again if the Run fails.
 *
 * A delivery the runtime took is in one of four places until a completed turn's end settles it:
 * - `turn`: the turn now open runs it. It began that turn, or was claimed from the queue when that turn began.
 * - `next`: it waits for a later turn. Either it was put in the runtime's or adapter's queue (`queued: true`), or it
 *   was steered into a turn that ended first (`queued: false`).
 * - `unsure`: it was steered into the running turn (`landed: "running_turn"`). That turn may run it, or end first and
 *   leave it for a turn the runtime begins itself: Claude Code and Pi can do so when input arrives at the end of a turn.
 * - `gone`: it failed, was refused, was dropped by the runtime (`input_dropped`), or belonged to a session that closed
 *   before running it. No later turn settles it, and `through` never advances past an unsettled `seq > 0` gap.
 *
 * When a turn begins without explicit runtime `inputIds`, it claims at most the FIFO head non-adapter `queued` entry
 * (leaving further queued entries in `next` rather than moving them to `unsure`); an adapter-queued entry waits for
 * the carried dispatch or `turn_ended.inputIds` that names it, and an unrelated `prompt` claims only its own `inputId`.
 *
 * A numbered delivery steered into the running turn of a runtime that says when it has read one (`awaitsRead`) counts as
 * given only then (T-1800): Claude Code reads what it is handed during a command once the command has ended, and a session
 * ended before that never had it. Its `onGiven` fires when the runtime names it as read (`read`, or `began` naming it), or
 * once a completed turn settles it, whichever comes first. A turn that merely takes it over does not say it was read, and
 * being read moves nothing between the places above.
 *
 * A steer (T-1462) is unnumbered but kept like a numbered delivery, by its `steerId`: the turn that runs it, as these rules
 * place it, names it once settled (`takeSteers`), and one left for a later turn is named as still to run.
 */

import type { TurnOutcome } from "../runtime/runtimeSession.ts";

/** Where the runtime put input it took: as the start of a turn, into the running turn, or in its queue for after it. */
export type Landed = "new_turn" | "running_turn" | "queued";

export interface TookOptions {
  /** True when OAR holds this queue entry in its adapter until it dispatches a `prompt` carrying `inputId`. */
  readonly adapterQueued?: boolean;
  /** The runtime says when it has read this input, and has not yet. */
  readonly awaitsRead?: boolean;
  /** Called once a turn actually has the input: immediately unless `landed === "queued"` or it `awaitsRead`. */
  readonly onGiven?: () => void;
  /** Names a steer, kept though unnumbered. */
  readonly steerId?: string | undefined;
}

/** What the runtime reported while an input hand-over was in flight, in arrival order. */
export type ReportedStep<Session> =
  | { readonly kind: "ended"; readonly open: Session; readonly outcome: TurnOutcome; readonly endedAt: number; readonly inputIds?: readonly string[] }
  | { readonly kind: "began"; readonly open: Session; readonly inputIds?: readonly string[] }
  | { readonly kind: "dropped"; readonly open: Session; readonly outcome: TurnOutcome; readonly endedAt: number; readonly inputId?: string }
  | { readonly kind: "exited"; readonly open: Session };

export interface TookStep<Session> {
  readonly kind: "took";
  readonly open: Session;
  readonly seq: number;
  readonly inputId: string;
  readonly landed: Landed;
  readonly adapterQueued: boolean;
  readonly awaitsRead?: boolean;
  readonly onGiven?: () => void;
  readonly steerId?: string | undefined;
}

export type HandOverStep<Session> = ReportedStep<Session> | TookStep<Session>;

/** Whether a subsequent runtime step after `fromIndex` proves the runtime continued to another turn of its own. */
export function runtimeWentOn<Session>(steps: readonly HandOverStep<Session>[], fromIndex: number): boolean {
  for (let index = fromIndex; index < steps.length; index += 1) {
    const step = steps[index] as HandOverStep<Session>;
    if (step.kind === "took") {
      if (step.landed === "new_turn") return false;
      continue;
    }
    if (step.kind === "dropped") continue;
    return step.kind === "began" || step.kind === "ended";
  }
  return false;
}

/**
 * Places an accepted delivery (`took`) at its chronological point among the runtime reports buffered while the
 * hand-over was in flight, so earlier completed turns never settle a delivery that landed after them (`D-238` §5.2).
 */
export function placeHandOverStep<Session>(
  reported: readonly ReportedStep<Session>[],
  { toIdleSession, stillRunning }: { readonly toIdleSession: boolean; readonly stillRunning: boolean },
  took: TookStep<Session>,
): HandOverStep<Session>[] {
  const steps: HandOverStep<Session>[] = [...reported];
  if (toIdleSession) return [took, ...steps];
  const namedBeg = steps.findIndex((each) => each.kind === "began" && each.inputIds?.includes(took.inputId) === true);
  if (namedBeg !== -1) {
    steps.splice(namedBeg, 0, took);
    return steps;
  }
  const namedEnd = steps.findIndex((each) => each.kind === "ended" && each.inputIds?.includes(took.inputId) === true);
  if (namedEnd !== -1) {
    let prevEnd = -1;
    for (let index = 0; index < namedEnd; index += 1) if (steps[index]?.kind === "ended") prevEnd = index;
    steps.splice(prevEnd + 1, 0, took);
    return steps;
  }
  const namedDrop = steps.findIndex((each) => each.kind === "dropped" && each.inputId === took.inputId);
  if (namedDrop !== -1) {
    steps.splice(namedDrop, 0, took);
    return steps;
  }
  const ends = steps.flatMap((each, index) => (each.kind === "ended" ? [index] : []));
  const nEnds = ends.length;
  const lastEnd = nEnds === 0 ? -1 : (ends[nEnds - 1] as number);
  const exitedTail = steps.at(-1)?.kind === "exited";
  let at: number;
  if (took.landed === "new_turn") {
    at = nEnds === 0 ? 0 : stillRunning ? steps.length : nEnds >= 2 ? (ends[nEnds - 2] as number) + 1 : exitedTail ? steps.length - 1 : 0;
  } else if (took.landed === "queued") {
    at =
      took.adapterQueued || nEnds === 0
        ? exitedTail
          ? steps.length - 1
          : steps.length
        : stillRunning
          ? lastEnd + 1
          : nEnds >= 2
            ? (ends[nEnds - 2] as number) + 1
            : exitedTail
              ? steps.length - 1
              : steps.length;
  } else {
    const lastBeg = steps.findLastIndex((each) => each.kind === "began");
    at = lastBeg > lastEnd ? (exitedTail ? steps.length - 1 : steps.length) : nEnds === 0 ? (exitedTail ? steps.length - 1 : 0) : lastEnd;
  }
  steps.splice(at, 0, took);
  return steps;
}

interface Taken {
  readonly seq: number;
  readonly inputId: string;
  readonly queued: boolean;
  readonly adapterQueued: boolean;
  place: "turn" | "next" | "unsure" | "gone";
  settled: boolean;
  onGiven: (() => void) | undefined;
  readonly steerId?: string | undefined;
}

/** A numbered delivery or a steer: input the server counts on a turn to run. */
const counted = (taken: Taken): boolean => taken.seq > 0 || taken.steerId !== undefined;

export class TurnAccounts {
  /** Deliveries taken in arrival order whose positive `seq` `through` has not yet passed (plus active `seq = 0` queue slots). */
  #taken: Taken[] = [];
  #through = 0;
  /** Steers settled since `takeSteers` was last asked. */
  #steered: string[] = [];
  /** What the runtime said it has read that is not known here: perhaps input whose hand-over it has not answered yet. */
  readonly #readEarly = new Set<string>();

  /** The number of the last delivery that completed turns ran, with every one before it. 0 when none has. */
  get through(): number {
    return this.#through;
  }

  /** Whether a numbered delivery taken or lost after `through` has not been settled (including `gone` gaps). */
  get waiting(): boolean {
    return this.#taken.some((taken) => taken.seq > 0 && !taken.settled);
  }

  /** Whether the current live session still holds a numbered delivery or a steer that has neither settled nor failed. */
  get holdingDelivery(): boolean {
    return this.#taken.some((taken) => counted(taken) && !taken.settled && taken.place !== "gone");
  }

  /** Whether the current live session still holds an unsettled delivery or steer, or a queued input's `onGiven` callback. */
  get inSession(): boolean {
    return this.#taken.some((taken) => !taken.settled && taken.place !== "gone" && (counted(taken) || taken.onGiven !== undefined));
  }

  /** Whether a numbered delivery or a steer handed into the turn that just ended may have been left for the next. */
  get unsure(): boolean {
    return this.#taken.some((taken) => counted(taken) && !taken.settled && taken.place === "unsure");
  }

  /** The steers settled since this was last asked, and those taken that a later turn is still to run or drop. */
  takeSteers(): { readonly steered: readonly string[]; readonly steering: readonly string[] } {
    const steered = this.#steered;
    this.#steered = [];
    const steering = this.#taken.flatMap((taken) => (taken.steerId !== undefined && !taken.settled && taken.place !== "gone" ? [taken.steerId] : []));
    return { steered, steering };
  }

  /**
   * The runtime took delivery `seq`. A queued delivery keeps its `onGiven` until a turn claims it, and a numbered one
   * steered into a turn that `awaitsRead` until the runtime has read it; an unnumbered
   * notice (`seq = 0`) is kept only while queued so FIFO queue-head promotion matches the runtime's queue.
   */
  took(seq: number, inputId: string, landed: Landed, options?: TookOptions): void {
    if (seq > 0 && (seq <= this.#through || this.#taken.some((taken) => taken.seq === seq))) return;
    const onGiven = options?.onGiven;
    const waits = landed === "queued" || (landed === "running_turn" && seq > 0 && options?.awaitsRead === true && !this.#readEarly.has(inputId));
    // Input is handed over one at a time: what is left there is of no later one.
    this.#readEarly.clear();
    if (!waits) onGiven?.();
    const steerId = options?.steerId;
    if (seq === 0 && landed !== "queued" && steerId === undefined) return;
    this.#taken.push({
      ...(steerId === undefined ? {} : { steerId }),
      seq,
      inputId,
      queued: landed === "queued",
      adapterQueued: landed === "queued" && options?.adapterQueued === true,
      place: landed === "running_turn" ? "unsure" : "next",
      settled: false,
      onGiven: waits ? onGiven : undefined,
    });
  }

  /**
   * The runtime has read input steered into a turn: it is in the conversation, whichever turn runs it. That places
   * nothing among the turns, so it is taken up as it comes, also while input is handed over and turns' reports wait.
   */
  read(inputId: string): void {
    const taken = this.#taken.find((each) => each.inputId === inputId);
    if (taken === undefined) this.#readEarly.add(inputId);
    else if (!taken.queued) this.#give(taken);
  }

  /** Records a refused numbered delivery as `gone` so a sibling delivery already in flight cannot advance `through` past it. */
  lost(seq: number): void {
    if (seq <= this.#through || this.#taken.some((taken) => taken.seq === seq)) return;
    this.#taken.push({ seq, inputId: "", queued: false, adapterQueued: false, place: "gone", settled: false, onGiven: undefined });
  }

  /**
   * A turn began (or reported inputs it runs). Explicit `inputIds` claim only those inputs (plus any non-queued steer
   * handed forward from the turn before); without `inputIds`, at most one FIFO head non-adapter queued entry is claimed.
   * A steer handed forward is not said to be read by that, unless it is named.
   */
  began(inputIds?: readonly string[]): void {
    if (inputIds !== undefined && inputIds.length > 0) {
      for (const taken of this.#taken) {
        if (taken.settled || taken.place === "gone") continue;
        const named = inputIds.includes(taken.inputId);
        if (named || (taken.place === "next" && !taken.queued)) taken.place = "turn";
        if (named) this.#give(taken);
      }
      return;
    }
    let tookTurn = false;
    for (const taken of this.#taken) {
      if (taken.place !== "next") continue;
      if (!taken.queued) {
        tookTurn = true;
        taken.place = "turn";
      } else if (!taken.adapterQueued && !tookTurn) {
        tookTurn = true;
        taken.place = "turn";
        this.#give(taken);
      }
    }
  }

  /**
   * A turn ended: when `completed`, settles what is in `turn` and what `inputIds` names; when failed or aborted, marks
   * those entries `gone` without advancing `through`.
   */
  ended(inputIds: readonly string[] | undefined, completed = true): void {
    for (const taken of this.#taken) {
      const inTurn = taken.place === "turn" || (taken.inputId !== "" && inputIds?.includes(taken.inputId) === true);
      if (taken.settled || taken.place === "gone" || !inTurn) continue;
      if (completed) this.#settle(taken);
      else {
        taken.place = "gone";
        taken.onGiven = undefined;
      }
    }
    this.#advance();
  }

  /** Decides the deliveries still `unsure` after a turn's end: `settled` by that turn, left for `next`, or `gone`. */
  resolveUnsure(as: "settled" | "next" | "gone"): void {
    for (const taken of this.#taken) {
      if (taken.settled || taken.place !== "unsure") continue;
      if (as === "settled") this.#settle(taken);
      else if (as === "gone") {
        taken.place = "gone";
        taken.onGiven = undefined;
      } else {
        taken.place = "next";
      }
    }
    this.#advance();
  }

  /** Marks one accepted input dropped (`input_dropped`), clearing any unrun `onGiven` callback. */
  dropInput(inputId: string | undefined): { readonly seq: number; readonly wasTurn: boolean; readonly anyTurnLeft: boolean } | undefined {
    if (inputId === undefined || inputId === "") return undefined;
    const target = this.#taken.find((taken) => taken.inputId === inputId && !taken.settled && taken.place !== "gone");
    if (target === undefined) return undefined;
    const wasTurn = target.place === "turn";
    target.place = "gone";
    target.onGiven = undefined;
    const anyTurnLeft = this.#taken.some((taken) => !taken.settled && taken.place === "turn");
    this.#advance();
    return { seq: target.seq, wasTurn, anyTurnLeft };
  }

  /** The session that took them ended or closed: what it had not run is gone with it, and its `onGiven` is discarded. */
  dropped(): void {
    for (const taken of this.#taken) {
      if (!taken.settled) {
        taken.place = "gone";
        taken.onGiven = undefined;
      }
    }
    this.#advance();
  }

  #settle(taken: Taken): void {
    this.#give(taken);
    taken.settled = true;
    if (taken.steerId !== undefined) this.#steered.push(taken.steerId);
  }

  #give(taken: Taken): void {
    const tell = taken.onGiven;
    taken.onGiven = undefined;
    tell?.();
  }

  #advance(): void {
    this.#taken = this.#taken.filter((taken) => !(taken.seq === 0 && (taken.settled || taken.place === "gone")));
    while (true) {
      let minIndex = -1;
      for (const [index, taken] of this.#taken.entries()) {
        if (taken.seq <= 0) continue;
        if (minIndex === -1 || taken.seq < (this.#taken[minIndex] as Taken).seq) minIndex = index;
      }
      if (minIndex === -1 || !(this.#taken[minIndex] as Taken).settled) break;
      const [settled] = this.#taken.splice(minIndex, 1) as [Taken];
      if (settled.seq > this.#through) this.#through = settled.seq;
    }
  }
}
