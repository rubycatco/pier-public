/**
 * Signs a runtime on this machine in by a one-time code, as the server asks for its owner (protocol/runtimeLogins.ts,
 * T-2265). The runtime runs the sign-in itself (`RuntimeDriver.signIn`); this keeps the one under way for each runtime,
 * tells the server its link and code, and says how it ended. Both are kept in memory only: they are sent on frames that
 * are not kept (serverLink.ts), and are taken out of what a runtime says of a failure.
 *
 * Waiting for the owner, up to a quarter of an hour, holds up nothing: sessions are opened on the sign-in there is.
 * Once a code was given out the sign-in may change at any moment, and neither a failure nor a cancellation proves that
 * it has not: Codex stores the new one, then asks its servers for more, and may fail then. So however such a sign-in
 * ends, the runtime's login gate (loginGate.ts) is taken for a moment to move the generation on: a session opened
 * before is opened again before its next turn, and the end of the turn it is in counts neither for nor against the
 * account the machine is on now. A session opened between the new sign-in being stored and that moment is on the new
 * account and taken for one on the old: opened once more than needed, never counted for the wrong account.
 *
 * A daemon that dies in between leaves its Runs to the next one (runProcesses.ts), which must move them on in its
 * place. So before a code is given out, a mark that names the sign-in and holds nothing of it is written to
 * `runner/login-<runtime>.json`, and removed once the Runs know and the report of the end is on disk (`outbox.json`).
 * The next daemon that finds one holds the runtime's gate while it takes the Runs over, moves the generation on before
 * any of them is given work, and reports the sign-in as `unknown`, unless the report of its end was left as well.
 *
 * A limit reset and a sign-in keep apart: no reset begins while a sign-in is under way (`underWay`), and a sign-in begins
 * only once a reset being spent is over.
 */

import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";

import { isLoginUrl, LOGIN_RUNTIMES, loginRuntime, RUNTIME_LOGIN_LIMITS, type RuntimeLoginFrame, type RuntimeLoginRequestFrame } from "@pier/shared/protocol";

import type { LoginGate } from "./loginGate.ts";
import type { SignInAnswer, SignInCode, SignInOptions } from "./runtimeSession.ts";

/** How long a daemon that is closing waits for its sign-ins to end. The next daemon sees to one that takes longer. */
const CLOSE_WITHIN_MS = 10_000;

/** The name the report of a sign-in's end is kept by until the server has it. */
export const loginReportName = (loginId: string): string => `runtime_login ${loginId}`;

const markPath = (pierHome: string, runtime: string): string => join(pierHome, "runner", `login-${runtime}.json`);

/** Which sign-in a code was given out for. `runner`: as in `outbox.json`, the pairing it belongs to (`runnerDigest`). */
interface Mark {
  readonly runner: string;
  readonly login_id: string;
}

async function readMark(path: string): Promise<Partial<Mark> | undefined> {
  let text: string;
  try {
    text = await readFile(path, "utf8");
  } catch {
    return undefined;
  }
  try {
    const mark = JSON.parse(text) as unknown;
    return typeof mark === "object" && mark !== null ? (mark as Partial<Mark>) : {};
  } catch {
    // It is there, whatever it says: a code was given out.
    return {};
  }
}

/** `text` without the link and the code, however the runtime writes the code. */
export function withoutCode(text: string, given: SignInCode | undefined): string {
  if (given === undefined) return text;
  const bare = given.userCode.replaceAll(/[^\p{L}\p{N}]/gu, "");
  const loose = [...bare].join("[^\\p{L}\\p{N}]?");
  const cut = text.replaceAll(given.verificationUrl, "[link]");
  return bare === "" ? cut : cut.replaceAll(new RegExp(loose, "giu"), "[code]");
}

export interface RuntimeLogins {
  /** Handles a `runtime:login_request`; settles once what it began is over. Never rejects. */
  request(frame: RuntimeLoginRequestFrame): Promise<void>;
  /** The runtime is being signed in: which account it is on is not known until that is over. */
  underWay(runtime: string): boolean;
  /**
   * An earlier daemon gave out a code for the runtime and did not say how it ended, and the Runs taken over from it do
   * not know yet: what they report of a turn may be of an account the machine is no longer on.
   */
  unsettled(runtime: string | undefined): boolean;
  /** The Runs an earlier daemon left are taken over: they are told where one may have changed. Settles once they know. */
  tookOver(): Promise<void>;
  /** There is a link to the server to report by: says what became of the sign-ins an earlier daemon left. */
  linked(): Promise<void>;
  /** The server welcomed a new connection: it is told the codes that still wait, as it may have restarted. */
  welcomed(): void;
  /** Cancels what is under way, and waits for how it ended. */
  close(): Promise<void>;
}

interface UnderWay {
  readonly loginId: string;
  readonly abort: AbortController;
  /** Set once it was reported to wait. */
  given?: { readonly code: SignInCode; readonly note: string | undefined; readonly expiresAt: number } | undefined;
}

export async function createRuntimeLogins({
  pierHome,
  runner,
  gateOf,
  signIn,
  settled,
  reported,
  send,
  kept,
  finishing = (work) => work(),
  onEnded = () => undefined,
}: {
  readonly pierHome: string;
  /** Names this machine's pairing (`runnerDigest`): a mark of another is none of this daemon's. */
  readonly runner: string;
  readonly gateOf: (runtime: string) => LoginGate | undefined;
  /** Signs the runtime in, or undefined when this daemon cannot. */
  readonly signIn: (runtime: string) => Promise<((options: SignInOptions) => Promise<SignInAnswer>) | undefined>;
  /** Settles once a limit reset being spent on the runtime's account is over. */
  readonly settled: (runtime: string) => Promise<void>;
  /** The report of a sign-in's end that an earlier daemon left is still to be sent. */
  readonly reported: (loginId: string) => boolean;
  /** Sends a report. `ended`: kept until the server has it, under `loginReportName`; otherwise only sent now. */
  readonly send: (frame: RuntimeLoginFrame, ended: boolean) => void;
  /** Settles once what was sent to be kept is on disk; fails while it cannot be. */
  readonly kept: () => Promise<void>;
  /** Runs the end of a sign-in, which an upgrade waits for; waiting for the owner it does not. */
  readonly finishing?: <T>(work: () => Promise<T>) => Promise<T>;
  /** The runtime's sign-in changed or may have: what was read of it before is of no use. */
  readonly onEnded?: (runtime: string) => void;
}): Promise<RuntimeLogins> {
  const current = new Map<string, UnderWay>();
  const working = new Set<Promise<void>>();
  let closing = false;

  // --- What an earlier daemon left ---
  const left = new Map<string, { readonly loginId: string | undefined }>();
  /** The Runs are being taken over: the gates of the runtimes in `left` are held until they are told. */
  const takenOver = Promise.withResolvers<void>();
  const telling: Promise<void>[] = [];
  const untold = new Set<string>();
  for (const runtime of Object.keys(LOGIN_RUNTIMES)) {
    const mark = await readMark(markPath(pierHome, runtime));
    if (mark === undefined) continue;
    if (mark.runner !== undefined && mark.runner !== runner) {
      // Runs of another pairing are not taken over.
      await rm(markPath(pierHome, runtime), { force: true });
      continue;
    }
    left.set(runtime, { loginId: typeof mark.login_id === "string" ? mark.login_id : undefined });
    const gate = gateOf(runtime);
    if (gate === undefined) continue;
    untold.add(runtime);
    telling.push(
      gate.switch(async (moved) => {
        await takenOver.promise;
        moved();
        await gate.told();
        untold.delete(runtime);
      }),
    );
  }

  /** The mark of each runtime's last sign-in being removed: the next one writes its own only after. */
  const clearing = new Map<string, Promise<void>>();
  const removeMark = (runtime: string): Promise<void> => {
    const removed = kept()
      .then(() => rm(markPath(pierHome, runtime), { force: true }))
      .catch((error: unknown) => console.error(`Removing the mark of a sign-in to ${runtime} failed; the next daemon will see to it.`, error));
    clearing.set(runtime, removed);
    return removed;
  };

  const waiting = (runtime: string, { loginId, given }: UnderWay): void => {
    if (given === undefined) return;
    send(
      {
        type: "runtime:login",
        login_id: loginId,
        runtime,
        status: "waiting",
        verification_url: given.code.verificationUrl,
        user_code: given.code.userCode,
        expires_in_ms: Math.max(0, given.expiresAt - Date.now()),
        ...(given.note === undefined ? {} : { note: given.note.slice(0, RUNTIME_LOGIN_LIMITS.reason) }),
      },
      false,
    );
  };

  const run = async (runtime: string, login: UnderWay): Promise<void> => {
    const { loginId, abort } = login;
    const known = loginRuntime(runtime);
    /** The code the runtime gave: from when it is known, whether or not it was passed on. */
    let code: SignInCode | undefined;
    let note: string | undefined;
    let marking: Promise<void> | undefined;
    /** Why this daemon gave the sign-in up, where it did. */
    let gaveUp: string | undefined;
    const giveUp = (reason: string): void => {
      gaveUp ??= reason;
      abort.abort();
    };

    const passOn = async (given: SignInCode): Promise<void> => {
      const path = markPath(pierHome, runtime);
      try {
        await mkdir(dirname(path), { recursive: true });
        await writeFile(`${path}.tmp`, `${JSON.stringify({ runner, login_id: loginId } satisfies Mark)}\n`, { mode: 0o600 });
        await rename(`${path}.tmp`, path);
      } catch (error) {
        console.error(`Noting that ${runtime} is being signed in failed, so its code is not given out.`, error);
        return giveUp("The daemon could not write to its own directory, so it gave out no code.");
      }
      if (abort.signal.aborted) return;
      login.given = { code: given, note, expiresAt: Date.now() + (given.expiresInMs ?? known?.codeLastsMs ?? 0) };
      waiting(runtime, login);
    };

    const ask = async (): Promise<SignInAnswer> => {
      if (known === undefined || gateOf(runtime) === undefined) return { outcome: "failed", reason: `The daemon on this computer does not sign in to ${runtime}: update it.` };
      await clearing.get(runtime);
      // A limit reset asked for before is spent on the account there is.
      await settled(runtime).catch(() => undefined);
      const start = await signIn(runtime);
      if (start === undefined) return { outcome: "failed", reason: `The daemon on this computer does not sign in to ${runtime}: update it.` };
      if (abort.signal.aborted) return { outcome: "cancelled" };
      return start({
        signal: abort.signal,
        onCode(given) {
          if (code !== undefined) return;
          if (!isLoginUrl(runtime, given.verificationUrl) || given.verificationUrl.length > RUNTIME_LOGIN_LIMITS.url || given.userCode.length > RUNTIME_LOGIN_LIMITS.code) {
            return giveUp(`${runtime} gave a link that is not its vendor's sign-in page, so Pier does not show it.`);
          }
          code = given;
          marking = passOn(given);
        },
        onNote(said) {
          note ??= said;
        },
      });
    };

    let answer: SignInAnswer;
    try {
      answer = await ask();
    } catch (error) {
      answer = { outcome: "failed", reason: error instanceof Error ? error.message : String(error) };
    }
    await finishing(async () => {
      await marking;
      const why = answer.outcome === "signed_in" ? undefined : (gaveUp ?? answer.reason ?? (closing && answer.outcome === "cancelled" ? "The daemon on this computer stopped while it waited." : undefined));
      const ended: RuntimeLoginFrame = {
        type: "runtime:login",
        login_id: loginId,
        runtime,
        status: gaveUp !== undefined && answer.outcome === "cancelled" ? "failed" : answer.outcome,
        ...(answer.outcome === "signed_in" && answer.email !== undefined ? { email: answer.email.slice(0, RUNTIME_LOGIN_LIMITS.text) } : {}),
        ...(answer.outcome === "signed_in" && answer.plan !== undefined ? { plan: answer.plan.slice(0, RUNTIME_LOGIN_LIMITS.text) } : {}),
        ...(why === undefined ? {} : { reason: withoutCode(why, code).slice(0, RUNTIME_LOGIN_LIMITS.reason) }),
      };
      const gate = gateOf(runtime);
      // Without a code nobody could confirm anything: the account is the one before.
      if (gate === undefined || (login.given === undefined && answer.outcome !== "signed_in")) {
        current.delete(runtime);
        send(ended, true);
        if (marking !== undefined) await removeMark(runtime);
        return;
      }
      await gate.switch(async (moved) => {
        moved();
        // The Runs' processes know before the server hears, so that a turn that ends after says so (T-1138).
        await gate.told();
        onEnded(runtime);
        current.delete(runtime);
        send(ended, true);
      });
      await removeMark(runtime);
    });
  };

  return {
    underWay: (runtime) => current.has(runtime),

    unsettled: (runtime) => (runtime === undefined ? untold.size > 0 : untold.has(runtime)),

    async tookOver() {
      takenOver.resolve();
      await Promise.all(telling);
    },

    async linked() {
      const removed = [...left].map(([runtime, { loginId }]) => {
        // The report of its end, where that was left too, says more than that nobody knows.
        if (loginId !== undefined && !reported(loginId)) {
          send({ type: "runtime:login", login_id: loginId, runtime, status: "unknown", reason: "The daemon on this computer stopped before it could say how the sign-in ended." }, true);
        }
        return removeMark(runtime);
      });
      left.clear();
      await Promise.all(removed);
    },

    async request({ login_id, runtime, action }) {
      const under = current.get(runtime);
      if (action === "cancel") {
        if (under?.loginId === login_id) under.abort.abort();
        return;
      }
      if (under !== undefined) {
        // The server that asks may have restarted since: it is told of the one there is, now or once it has its code.
        waiting(runtime, under);
        return;
      }
      if (closing) return;
      const login: UnderWay = { loginId: login_id, abort: new AbortController() };
      current.set(runtime, login);
      const work = run(runtime, login);
      working.add(work);
      await work.finally(() => working.delete(work));
    },

    welcomed() {
      for (const [runtime, login] of current) waiting(runtime, login);
    },

    async close() {
      closing = true;
      for (const { abort } of current.values()) abort.abort();
      await Promise.race([Promise.allSettled(working), sleep(CLOSE_WITHIN_MS, undefined, { ref: false })]);
    },
  };
}
