/**
 * The accounts magpie keeps for a runtime on a machine, listed and switched for the owner (protocol/runtimeAccounts.ts,
 * T-649). Pier never decides to switch and holds no credential: the machine's daemon runs magpie
 * there and checks where the runtime's sign-in went with a new process of the runtime's. Nothing here differs by
 * runtime but the name shown; which runtimes, and how each is checked, is the protocol's table and the daemon's.
 *
 * Only the person Pier serves lists or switches: the accounts are theirs, and a switch changes the account every
 * agent of that runtime on the machine starts its next session on. An admin agent reads the account in use with the
 * usage, as before (runtimeUsage.ts), and nothing more.
 *
 * A switch the daemon checked (`switched`, from one account to another) ends the waits for a limit that the machine's
 * account of that runtime left (`credential_limits`), in the orchestrator's queue in the order the daemon's frames
 * came: a turn's end the daemon reported before the switch is settled first, and one after it from a session still on
 * the old account says so (`account_switched`) and touches no wait. The usage read of the old account is dropped, here
 * and on the page, and the next look reads the new one. `same` and a failure change nothing, and `unknown` ends no wait; an
 * answer that names another runtime than was asked is ignored, and so is one heard before, which the daemon sends again
 * after a reconnection. One that nobody waits for any more, as it came too late or a server before this one had asked,
 * ends no wait either.
 *
 * Pier spends no limit resets of a runtime it switches, so the two need not keep apart. It did switch Codex, whose resets
 * it spends, until T-2300: a server from before that may have asked for a switch, and gone before it was answered. The
 * usage read is then dropped the first time the answer is heard, if the sign-in may have changed: that may be the new
 * account's by then, which costs a read and a new confirmation, never a reset of the wrong account (T-2284). This can go
 * once no server that old is upgraded to this one.
 */

import { randomUUID } from "node:crypto";

import { eq } from "drizzle-orm";

import {
  REDEEMABLE_RUNTIMES,
  RUNTIME_ACCOUNT_TIMING,
  RUNTIME_ACCOUNTS_FEATURE,
  SWITCHABLE_RUNTIMES,
  type RuntimeAccountOutcome,
  type RuntimeAccountResultFrame,
  type RuntimeAccountsResponse,
  type RuntimeAccountSwitchBody,
  type ServerFrame,
} from "@pier/shared/protocol";

import { isOwner } from "../auth/permissions.ts";
import type { Actor } from "../auth/tokens.ts";
import type { DbPool } from "../db/client.ts";
import { runners } from "../db/schema.ts";
import { ForbiddenError, InvalidRequestError, RunnerNotFoundError, RunnerUnavailableError } from "../errors.ts";
import { isUuid } from "../ids.ts";
import { nameOf } from "./runtimeUsage.ts";

export interface RuntimeAccounts {
  list(actor: Actor, runnerId: string, runtime: string): Promise<RuntimeAccountsResponse>;
  switchTo(actor: Actor, runnerId: string, runtime: string, body: RuntimeAccountSwitchBody): Promise<RuntimeAccountsResponse>;
  /** A daemon's `runtime:account_result`. Called as the frame arrives, so that what it sets off is queued in order. */
  answered(runnerId: string, frame: RuntimeAccountResultFrame): void;
  ready(runnerId: string, features: readonly string[] | undefined): void;
  disconnected(runnerId: string): void;
  /**
   * The server is going away: every request still waiting is answered now. A switch may have been made, so it says
   * the outcome is unknown and is not sent again (T-849:24); a list changed nothing.
   */
  close(): void;
}

/** The program whose sign-in it is: Claude's is Claude Code's. */
const programOf = (name: string): string => (name === "Claude" ? "Claude Code" : name);

/** What is said of an outcome, where the daemon's own reason is not what to show. */
const MESSAGES: Readonly<Partial<Record<RuntimeAccountOutcome, (name: string) => string>>> = {
  switched: (name) => `${programOf(name)} is signed in to this account now. New ${name} sessions on this computer use it; those already at work finish their turn on the account they began with.`,
  same: (name) => `${programOf(name)} was already signed in to this account. Nothing changed.`,
};

const respond = (runner: Runner, runtime: string, frame: RuntimeAccountResultFrame): RuntimeAccountsResponse => {
  const message = MESSAGES[frame.outcome]?.(nameOf(runtime)) ?? frame.reason;
  return { runner_id: runner.id, runtime, outcome: frame.outcome, accounts: frame.accounts ?? [], ...(message === undefined ? {} : { message }) };
};

interface Runner {
  readonly id: string;
  readonly name: string;
}

interface Pending {
  readonly runnerId: string;
  readonly runtime: string;
  readonly switching: boolean;
  readonly resolve: (frame: RuntimeAccountResultFrame) => void;
}

export function createRuntimeAccounts({
  db,
  send,
  runtimeEnabled = () => true,
  onSwitched,
  onMoved = () => undefined,
  waitMs = RUNTIME_ACCOUNT_TIMING.serverWaitMs,
}: {
  readonly db: DbPool;
  readonly runtimeEnabled?: (runnerId: string, runtime: string) => boolean;
  readonly send: (runnerId: string, frame: ServerFrame) => boolean;
  /**
   * The machine's runtime is signed in to another account now: the waits its old account left end, queued behind the
   * frames that came before. Returns when that is done.
   */
  readonly onSwitched: (runnerId: string, runtime: string) => Promise<void>;
  /**
   * The runtime's sign-in on the machine changed or may have (`switched`, `unknown`): told at once, as the answer
   * comes. What it returns is waited for before the owner is answered, so the page then asks for the usage anew.
   */
  readonly onMoved?: (runnerId: string, runtime: string) => void | Promise<void>;
  readonly waitMs?: number;
}): RuntimeAccounts {
  /** What each connected daemon said it understands. */
  const featuresOf = new Map<string, readonly string[]>();
  const pending = new Map<string, Pending>();
  /** The machines being switched: one switch at a time on a machine; the daemon keeps to that too. */
  const switching = new Set<string>();
  /** The answers to an earlier server after which the usage read was dropped: such an answer that comes again is no news. */
  const heard = new Set<string>();

  const runnerNamed = async (actor: Actor, runnerId: string, runtime: string): Promise<Runner> => {
    if (!isOwner(actor)) throw new ForbiddenError("Only the owner lists or switches a computer's accounts. Ask the owner: pier manual owner says how.");
    if (!SWITCHABLE_RUNTIMES.includes(runtime)) throw new InvalidRequestError(`Pier lists and switches only ${SWITCHABLE_RUNTIMES.map(nameOf).join(", ")} accounts. If this page offered another runtime's, reload it.`);
    const [row] = isUuid(runnerId)
      ? await db
          .select({ id: runners.id, name: runners.name })
          .from(runners)
          .where(eq(runners.id, runnerId.toLowerCase()))
      : [];
    if (row === undefined) throw new RunnerNotFoundError(runnerId);
    const features = featuresOf.get(row.id);
    if (features === undefined) throw new RunnerUnavailableError(`${row.name} is not connected.`);
    if (!features.includes(RUNTIME_ACCOUNTS_FEATURE)) {
      throw new RunnerUnavailableError(`The daemon on ${row.name} is older than this server and cannot switch accounts: update it.`);
    }
    return row;
  };

  /** Tells that the sign-in may have changed, and settles when what that sets off is done, however it ends. */
  const told = async (runnerId: string, runtime: string): Promise<void> => {
    try {
      await onMoved(runnerId, runtime);
    } catch (error) {
      console.error(`Dropping what was known of ${runtime} on runner ${runnerId} after a switch failed:`, error);
    }
  };

  const ask = (runner: Runner, runtime: string, switchTo: string | undefined): Promise<RuntimeAccountResultFrame> =>
    new Promise((resolve) => {
      if (!runtimeEnabled(runner.id, runtime)) throw new RunnerUnavailableError(`${nameOf(runtime)} is not taking work on ${runner.name}.`);
      const requestId = randomUUID();
      const gaveUp = (outcome: RuntimeAccountOutcome, reason: string): void => {
        pending.delete(requestId);
        resolve({ type: "runtime:account_result", request_id: requestId, runtime, outcome, reason });
      };
      const timer = setTimeout(() => {
        // A switch may have been made: say so. A list that did not come changed nothing.
        if (!pending.has(requestId)) return;
        pending.delete(requestId);
        const reason = `The daemon on ${runner.name} did not answer in time.`;
        if (switchTo === undefined) return gaveUp("unavailable", reason);
        void told(runner.id, runtime).then(() => gaveUp("unknown", reason));
      }, waitMs);
      timer.unref();
      pending.set(requestId, {
        runnerId: runner.id,
        runtime,
        switching: switchTo !== undefined,
        resolve: (frame) => {
          clearTimeout(timer);
          pending.delete(requestId);
          resolve(frame);
        },
      });
      const frame = { type: "runtime:account_request", request_id: requestId, runtime, ...(switchTo === undefined ? {} : { switch_to: switchTo }) } as const;
      if (!send(runner.id, frame)) {
        clearTimeout(timer);
        gaveUp("unavailable", `${runner.name} is not connected.`);
      }
    });

  return {
    async list(actor, runnerId, runtime) {
      const runner = await runnerNamed(actor, runnerId, runtime);
      return respond(runner, runtime, await ask(runner, runtime, undefined));
    },

    async switchTo(actor, runnerId, runtime, { account }) {
      const runner = await runnerNamed(actor, runnerId, runtime);
      if (switching.has(runner.id)) throw new RunnerUnavailableError(`${runner.name} is already switching accounts. Wait for it to finish.`);
      switching.add(runner.id);
      try {
        return respond(runner, runtime, await ask(runner, runtime, account));
      } finally {
        switching.delete(runner.id);
      }
    },

    answered(runnerId, frame) {
      const asked = pending.get(frame.request_id);
      const mayHaveMoved = frame.outcome === "switched" || frame.outcome === "unknown";
      if (asked === undefined) {
        if (!mayHaveMoved || heard.has(frame.request_id) || !REDEEMABLE_RUNTIMES.includes(frame.runtime)) return;
        heard.add(frame.request_id);
        return void told(runnerId, frame.runtime);
      }
      if (asked.runnerId !== runnerId || asked.runtime !== frame.runtime) return;
      pending.delete(frame.request_id);
      if (!(asked.switching && mayHaveMoved)) return asked.resolve(frame);
      const dropped = told(runnerId, asked.runtime);
      if (frame.outcome === "unknown") return void dropped.then(() => asked.resolve(frame));
      // Queued now, as the frame arrives: behind the turn ends that came before it, ahead of those after.
      const ended = onSwitched(runnerId, frame.runtime).catch((error: unknown) => {
        console.error(`Ending the limit waits of ${frame.runtime} on runner ${runnerId} after a switch failed:`, error);
      });
      void Promise.all([dropped, ended]).then(() => asked.resolve(frame));
    },

    ready(runnerId, features) {
      featuresOf.set(runnerId, features ?? []);
    },

    close() {
      for (const [requestId, asked] of pending) {
        asked.resolve({
          type: "runtime:account_result",
          request_id: requestId,
          runtime: asked.runtime,
          outcome: asked.switching ? "unknown" : "unavailable",
          reason: asked.switching
            ? "The server restarted before the computer said whether it switched. Look at the accounts again before switching."
            : "The server restarted before the computer answered.",
        });
      }
    },

    disconnected(runnerId) {
      featuresOf.delete(runnerId);
      // A switch is waited for still: the daemon sends its answer again when it reconnects, as it does a turn's end.
      for (const [requestId, asked] of pending) {
        if (asked.runnerId !== runnerId || asked.switching) continue;
        asked.resolve({
          type: "runtime:account_result",
          request_id: requestId,
          runtime: asked.runtime,
          outcome: "unavailable",
          reason: "The computer disconnected before it answered.",
        });
      }
    },
  };
}
