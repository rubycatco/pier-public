/**
 * Test support: a runtime whose agent is a script, behind Pier's own
 * `RuntimeDriver`. It produces a real session with the library's real control
 * rules, with no binary, login or tokens. Not for production code.
 *
 * `ScriptedTurn` is the one library type that tests elsewhere in the daemon
 * see: it is what a script is handed.
 */

import { scriptedRuntime, type ScriptedTurn } from "@botiverse/oar/testing";

import { changes } from "../testing.ts";
import { oarDriver } from "./oarAdapter.ts";
import type { RuntimeDriver } from "./runtimeSession.ts";

export type { ScriptedTurn };

export const scriptedDriver = (turn: (turn: ScriptedTurn) => void | Promise<void>): RuntimeDriver =>
  oarDriver(scriptedRuntime({ turn }));

/**
 * A scripted runtime whose turns stay open until the test finishes them, so a
 * test can act while a turn runs. A turn begins some time after its prompt is
 * accepted: `untilTurn` waits for it, and a `finishTurn` called before the
 * turn has begun ends it as soon as it does.
 */
export function heldTurns() {
  const turns: ScriptedTurn[] = [];
  const began = changes();
  let finishesOwed = 0;
  let release: (() => void) | undefined;
  const runtime = scriptedRuntime({
    turn: (turn) => {
      turns.push(turn);
      began.notify();
      if (finishesOwed > 0) {
        finishesOwed -= 1;
        return;
      }
      return new Promise<void>((resolve) => {
        release = resolve;
        turn.signal.addEventListener("abort", () => resolve());
      });
    },
  });
  return {
    runtime,
    driver: oarDriver(runtime),
    turns,
    finishTurn(): void {
      if (release === undefined) finishesOwed += 1;
      else release();
      release = undefined;
    },
    async untilTurn(count: number): Promise<ScriptedTurn> {
      await began.until(() => turns.length >= count);
      return turns[count - 1] as ScriptedTurn;
    },
  };
}
