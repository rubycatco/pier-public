/**
 * The sign-in a runtime's new processes on this machine start with, counted in generations (T-649), where Pier may change
 * it. The end of a sign-in by code (runtimeLogins.ts) is a switch here: it waits for the sessions being opened to finish
 * opening, holds back any new one until it is over, and moves the generation on when the sign-in may have changed. A session
 * knows the generation it was opened in: one opened in an earlier generation is still on the account it was opened
 * with, whatever the machine is signed in to now.
 */

import { LOGIN_RUNTIMES } from "@pier/shared/protocol";

export class LoginGate {
  #generation = 0;
  #opening = 0;
  /** Settles when the opens under way have finished. */
  #openingDone: (() => void)[] = [];
  /** Set while a switch is under way, and settled when it is over. */
  #switching: Promise<void> | undefined;
  readonly #moves = new Set<() => unknown>();
  #told: Promise<unknown> = Promise.resolve();

  /** The generation of the sign-in a session opened now would start with. */
  generation(): number {
    return this.#generation;
  }

  /** Opens a session while no switch is under way, and says the generation it was opened in. */
  async open<T>(work: () => Promise<T>): Promise<{ readonly value: T; readonly generation: number }> {
    while (this.#switching !== undefined) await this.#switching;
    this.#opening += 1;
    const generation = this.#generation;
    try {
      return { value: await work(), generation };
    } finally {
      this.#opening -= 1;
      if (this.#opening === 0) for (const done of this.#openingDone.splice(0)) done();
    }
  }

  /** Calls `listener` each time the generation moves on; `told` waits for what it returns. Returns how to stop. */
  onMove(listener: () => unknown): () => void {
    this.#moves.add(listener);
    return () => this.#moves.delete(listener);
  }

  /** Settles once every listener has had the last move: a switch says how it went only then. */
  told(): Promise<unknown> {
    return this.#told;
  }

  /**
   * Runs a switch once every switch before it is over and the sessions being opened have opened; no session is opened
   * meanwhile. `moved` moves the generation on, and is called by the work once the sign-in may have changed, before
   * it tells anyone how the switch ended.
   */
  async switch<T>(work: (moved: () => void) => Promise<T>): Promise<T> {
    while (this.#switching !== undefined) await this.#switching;
    let over!: () => void;
    this.#switching = new Promise<void>((resolve) => {
      over = resolve;
    });
    try {
      if (this.#opening > 0) await new Promise<void>((resolve) => this.#openingDone.push(resolve));
      return await work(() => {
        this.#generation += 1;
        this.#told = Promise.allSettled([...this.#moves].map((listener) => listener()));
      });
    } finally {
      this.#switching = undefined;
      over();
    }
  }
}

/** A gate for each runtime whose sign-in Pier may change, by a code. Claude has none: whose a sign-in is, is asked before each use where it matters (claudeAccounts.ts). */
export const loginGates = (): ReadonlyMap<string, LoginGate> => new Map(Object.keys(LOGIN_RUNTIMES).map((runtime) => [runtime, new LoginGate()]));

/** What a Run's session needs of a gate: the daemon's own, or one reached from a Run's process (T-1138). */
export type SignInGate = Pick<LoginGate, "generation" | "open">;
