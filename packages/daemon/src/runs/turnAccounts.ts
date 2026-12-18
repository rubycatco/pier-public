/**
 * Which turn each numbered delivery a Run's runtime took belongs to, so that a turn's end settles only what that turn
 * ran (T-1180). What a turn's end does not settle stays with the server, which gives it again if the Run fails.
 *
 * A delivery the runtime took is in one of three places until a turn's end settles it:
 * - `turn`: the turn now open runs it. It began that turn, or waited for it.
 * - `next`: it waits for the runtime's next turn. It was put in the runtime's queue, or was handed into a turn that the
 *   runtime then ended and went on from to a turn of its own.
 * - `unsure`: it was handed into the running turn. That turn may run it, or end first and leave it for a turn the
 *   runtime begins itself: Claude Code does so with input that comes while the model writes its last reply.
 * - `gone`: the session that took it was closed before a turn ran it (`dropped`). No turn of a later session runs it,
 *   so none settles it.
 *
 * A turn's end settles the deliveries in `turn`, and those the runtime says the turn ran (`inputIds`). What becomes of
 * those still `unsure` is decided by what the runtime does next (`resolveUnsure`). The number reported, `through`, stops
 * before the first delivery not settled: one number cannot say "this one, and not the one before it".
 */

/** Where the runtime put input it took: as the start of a turn, into the running turn, or in its queue for after it. */
export type Landed = "new_turn" | "running_turn" | "queued";

interface Taken {
  readonly seq: number;
  readonly inputId: string;
  place: "turn" | "next" | "unsure" | "gone";
  settled: boolean;
}

export class TurnAccounts {
  /** Deliveries taken whose number `through` has not yet passed, in the order of their numbers. */
  #taken: Taken[] = [];
  #through = 0;

  /** The number of the last delivery that ended turns ran, with every one before it. 0 when none has. */
  get through(): number {
    return this.#through;
  }

  /** Whether a delivery the runtime took has not been run by a turn that ended. */
  get waiting(): boolean {
    return this.#taken.some((taken) => !taken.settled);
  }

  /** Whether a delivery handed into the turn that just ended may have been left for the next. */
  get unsure(): boolean {
    return this.#taken.some((taken) => !taken.settled && taken.place === "unsure");
  }

  /**
   * The runtime took delivery `seq`. One that begins a turn waits for it: it is that turn's once it has begun (`began`).
   * A delivery without a number (a notice) is not counted.
   */
  took(seq: number, inputId: string, landed: Landed): void {
    if (seq <= this.#through || this.#taken.some((taken) => taken.seq >= seq)) return;
    this.#taken.push({ seq, inputId, place: landed === "running_turn" ? "unsure" : "next", settled: false });
  }

  /** A turn began: what waited for the runtime's next turn is its. */
  began(): void {
    for (const taken of this.#taken) if (taken.place === "next") taken.place = "turn";
  }

  /**
   * A turn ended: it ran what is in `turn`, and what the runtime says it ran. Afterwards only `next` and `unsure`
   * deliveries stay unsettled.
   */
  ended(inputIds: readonly string[] | undefined): void {
    for (const taken of this.#taken) {
      if (taken.place === "turn" || inputIds?.includes(taken.inputId) === true) taken.settled = true;
    }
    this.#advance();
  }

  /**
   * Decides the deliveries still `unsure` after a turn's end: run by the turn that ended (`settled`), or left for the
   * runtime's next turn (`next`).
   */
  resolveUnsure(as: "settled" | "next"): void {
    for (const taken of this.#taken) {
      if (taken.settled || taken.place !== "unsure") continue;
      if (as === "settled") taken.settled = true;
      else taken.place = "next";
    }
    this.#advance();
  }

  /** The session that took them was closed: what it had not run is gone with it, and no later turn is its. */
  dropped(): void {
    for (const taken of this.#taken) if (!taken.settled) taken.place = "gone";
  }

  #advance(): void {
    while (this.#taken[0]?.settled === true) this.#through = (this.#taken.shift() as Taken).seq;
  }
}
