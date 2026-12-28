/**
 * Signing a runtime on a machine in to another account by a one-time code, for the owner (protocol/runtimeLogins.ts,
 * T-2265). The machine's daemon keeps the sign-in and says how it stands; what is here is what it said, in memory, so
 * that the owner's page can read it. The link and the code are in no log, event or table. Nothing here differs by
 * runtime but the name shown and where its vendor's page is (`LOGIN_RUNTIMES`).
 *
 * Only the person Pier serves starts one, sees its code or cancels it: whoever confirms the code chooses the account
 * every agent of that runtime on the machine works on.
 *
 * A sign-in the runtime says went through ends the waits for a limit that the account before left (`credential_limits`),
 * as a switch does (runtimeAccounts.ts), in the orchestrator's queue in the order the daemon's frames came. Only the
 * first such report does, of a sign-in this server knew to be under way. A daemon sends the reports of every sign-in
 * since it last connected again, in order, when it reconnects, and by then the new account may wait for a limit of its
 * own, or a reset may have been spent on it: so a report of one whose end was heard here before does nothing at all
 * (`heard`). A server that started meanwhile learns of one that still waits from the daemon. One it only hears the end
 * of may have been dealt with by the server before, so it ends no wait, and the owner is told; of several, the last.
 *
 * However it ended, once a code was given out the account may be another (daemon/src/runtime/runtimeLogins.ts): the
 * usage read before is dropped, and no attempt to spend a limit reset made before is asked again (`onMoved`). While one
 * is under way no reset is spent on the runtime there (`underWay`).
 */

import { randomUUID } from "node:crypto";

import { eq } from "drizzle-orm";

import {
  isLoginUrl,
  LOGIN_RUNTIMES,
  loginRuntime,
  RUNTIME_LOGIN_FEATURE,
  RUNTIME_LOGIN_TIMING,
  type RuntimeLoginDto,
  type RuntimeLoginFrame,
  type RuntimeLoginResponse,
  type ServerFrame,
} from "@pier/shared/protocol";

import { isOwner } from "../auth/permissions.ts";
import type { Actor } from "../auth/tokens.ts";
import type { DbPool } from "../db/client.ts";
import { runners } from "../db/schema.ts";
import { ForbiddenError, InvalidRequestError, RunnerNotFoundError, RunnerUnavailableError } from "../errors.ts";
import { isUuid } from "../ids.ts";
import { nameOf } from "./runtimeUsage.ts";

export interface RuntimeLogins {
  /** Starts one, or joins the one under way, and answers with its code, or why there is none. */
  start(actor: Actor, runnerId: string, runtime: string): Promise<RuntimeLoginResponse>;
  read(actor: Actor, runnerId: string, runtime: string): Promise<RuntimeLoginResponse>;
  /** Cancels the one named `loginId` if it is under way, and answers with how things stand then. */
  cancel(actor: Actor, runnerId: string, runtime: string, loginId: string): Promise<RuntimeLoginResponse>;
  /** A daemon's `runtime:login`. Called as the frame arrives, so that what it sets off is queued in order. */
  reported(runnerId: string, frame: RuntimeLoginFrame): void;
  ready(runnerId: string, features: readonly string[] | undefined): void;
  disconnected(runnerId: string): void;
  /** The server is going away: whoever waits for an answer is told to ask the next one. The daemon keeps the sign-in. */
  close(): void;
  /** The runtime is being signed in on the machine: which account it is on is not known until that is over. */
  underWay(runnerId: string, runtime: string): boolean;
}

interface Login {
  readonly id: string;
  /** `starting`: asked for, and no code yet. */
  phase: "starting" | "waiting" | "ended";
  dto: RuntimeLoginDto;
  /** When the code expires, by this server's clock. */
  expiresAt?: number | undefined;
  /** The daemon said how it ended. An end this server gave it, for lack of a word, is not that. */
  settled: boolean;
  /** Those waiting for it to leave `starting`, or to end. */
  waiters: { readonly until: "code" | "end"; readonly go: () => void }[];
}

interface Runner {
  readonly id: string;
  readonly name: string;
}

const keyOf = (runnerId: string, runtime: string): string => `${runnerId}/${runtime}`;
const nameIn = (runnerId: string, runtime: string, loginId: string): string => `${keyOf(runnerId, runtime)}/${loginId}`;

export function createRuntimeLogins({
  db,
  send,
  runtimeEnabled = () => true,
  onSwitched,
  onMoved = () => undefined,
  resetBeingSpent = () => false,
  now = () => Date.now(),
  timing = RUNTIME_LOGIN_TIMING,
}: {
  readonly db: DbPool;
  readonly send: (runnerId: string, frame: ServerFrame) => boolean;
  readonly runtimeEnabled?: (runnerId: string, runtime: string) => boolean;
  /** The runtime is signed in to another account now: the waits of the one before end, queued behind the frames that came before. */
  readonly onSwitched: (runnerId: string, runtime: string) => Promise<void>;
  /** The runtime's sign-in changed or may have. What it returns is waited for before the owner is told. */
  readonly onMoved?: (runnerId: string, runtime: string) => void | Promise<void>;
  /** A limit reset of the runtime's is being spent on the machine. */
  readonly resetBeingSpent?: (runnerId: string, runtime: string) => boolean;
  readonly now?: () => number;
  readonly timing?: { readonly codeWaitMs: number; readonly cancelWaitMs: number; readonly endWaitMs: number };
}): RuntimeLogins {
  const featuresOf = new Map<string, readonly string[]>();
  /** The one under way for each runtime on a machine, or the last that ended. */
  const logins = new Map<string, Login>();
  /** Every one this server knew or heard of, also after another took its place above: a few words each, without a code. */
  const heard = new Map<string, Login>();
  const keep = (runnerId: string, runtime: string, login: Login): void => {
    logins.set(keyOf(runnerId, runtime), login);
    heard.set(nameIn(runnerId, runtime, login.id), login);
  };
  let closed = false;

  const runnerNamed = async (actor: Actor, runnerId: string, runtime: string): Promise<Runner> => {
    if (!isOwner(actor)) throw new ForbiddenError("Only the owner signs a computer's runtimes in. Ask the owner: pier manual owner says how.");
    if (loginRuntime(runtime) === undefined) throw new InvalidRequestError(`Pier signs in ${Object.keys(LOGIN_RUNTIMES).join(", ")} only.`);
    const [row] = isUuid(runnerId)
      ? await db
          .select({ id: runners.id, name: runners.name })
          .from(runners)
          .where(eq(runners.id, runnerId.toLowerCase()))
      : [];
    if (row === undefined) throw new RunnerNotFoundError(runnerId);
    return row;
  };

  const release = (login: Login): void => {
    const { waiters } = login;
    login.waiters = waiters.filter(({ until }) => until === "end" && login.phase !== "ended");
    for (const { until, go } of waiters) if (login.phase === "ended" || until === "code") go();
  };

  const told = async (runnerId: string, runtime: string): Promise<void> => {
    try {
      await onMoved(runnerId, runtime);
    } catch (error) {
      console.error(`Dropping what was known of ${runtime} on runner ${runnerId} after a sign-in failed:`, error);
    }
  };

  const end = (login: Login, status: Exclude<RuntimeLoginDto["status"], "waiting">, about: Partial<RuntimeLoginDto> = {}): void => {
    login.phase = "ended";
    login.dto = { id: login.id, status, ...about };
  };

  /** The login as it stands: one whose end the daemon never told is over some time after its code has expired. */
  const current = (runnerId: string, runtime: string): Login | undefined => {
    const login = logins.get(keyOf(runnerId, runtime));
    if (login?.phase === "waiting" && login.expiresAt !== undefined && now() > login.expiresAt + timing.endWaitMs) {
      end(login, "unknown", { message: "The code has expired, and the computer did not say how the sign-in ended." });
      void told(runnerId, runtime);
      release(login);
    }
    return login;
  };

  const respond = (runner: Runner, runtime: string): RuntimeLoginResponse => {
    const login = current(runner.id, runtime);
    let dto = login === undefined || login.phase === "starting" ? null : login.dto;
    if (login !== undefined && dto?.status === "waiting" && login.expiresAt !== undefined && now() >= login.expiresAt) {
      dto = { id: login.id, status: "waiting", message: "The code has expired. Waiting for the computer to say how the sign-in ended." };
    }
    return { runner_id: runner.id, runtime, login: dto };
  };

  /** Settles once the login has left `starting`, or has ended, or `ms` have passed. */
  const until = (login: Login, what: "code" | "end", ms: number): Promise<void> =>
    new Promise((resolve) => {
      if (login.phase === "ended" || (what === "code" && login.phase === "waiting")) return resolve();
      const timer = setTimeout(resolve, ms);
      timer.unref();
      login.waiters.push({
        until: what,
        go: () => {
          clearTimeout(timer);
          resolve();
        },
      });
    });

  const isUnderWay = (login: Login | undefined): login is Login => login !== undefined && login.phase !== "ended";
  const ask = (runnerId: string, runtime: string, loginId: string, action: "start" | "cancel"): boolean =>
    send(runnerId, { type: "runtime:login_request", login_id: loginId, runtime, action });

  /** A code for the owner. */
  const waits = (runnerId: string, frame: RuntimeLoginFrame): void => {
    const { runtime, login_id: id, verification_url: url, user_code: code } = frame;
    const known = logins.get(keyOf(runnerId, runtime));
    const named = heard.get(nameIn(runnerId, runtime, id));
    // One this server has given up, or a code it cannot show: nobody is to confirm it.
    if (named?.phase === "ended") return void ask(runnerId, runtime, id, "cancel");
    if (url === undefined || code === undefined || !isLoginUrl(runtime, url)) {
      ask(runnerId, runtime, id, "cancel");
      if (known?.phase === "starting") {
        end(known, "failed", { message: `The computer gave a link that is not ${nameOf(runtime)}'s sign-in page, so Pier does not show it. Nothing changed.` });
        release(known);
      }
      return;
    }
    // The daemon has one sign-in at a time: what it reports is the one there is, also when this server asked for another.
    const login: Login = known?.id === id ? known : { id, phase: "starting", dto: { id, status: "waiting" }, settled: false, waiters: known?.waiters ?? [] };
    keep(runnerId, runtime, login);
    login.phase = "waiting";
    login.expiresAt = now() + (frame.expires_in_ms ?? loginRuntime(runtime)?.codeLastsMs ?? 0);
    login.dto = {
      id,
      status: "waiting",
      verification_url: url,
      user_code: code,
      expires_at: new Date(login.expiresAt).toISOString(),
      ...(frame.note === undefined ? {} : { note: frame.note }),
    };
    release(login);
  };

  const ended = (runnerId: string, frame: RuntimeLoginFrame & { readonly status: Exclude<RuntimeLoginDto["status"], "waiting"> }): void => {
    const { runtime, login_id: id, status } = frame;
    const latest = current(runnerId, runtime);
    const login = heard.get(nameIn(runnerId, runtime, id));
    if (login?.settled === true) return;
    // The daemon had this one under way when it was asked for the latest, and so did not begin that.
    if (latest?.phase === "starting" && latest.id !== id) ask(runnerId, runtime, latest.id, "start");
    if (login === undefined) {
      // Of a sign-in this server never knew to wait: a server before it may have dealt with it, and more may have
      // happened since. It says nothing of the account the runtime is on now, so no account is named.
      void told(runnerId, runtime);
      const message =
        status === "signed_in"
          ? `A sign-in to ${nameOf(runtime)} went through while the server was restarting. If its agents here still wait for a usage limit of the account before, sign in once more to end that wait.`
          : frame.reason;
      const orphan: Login = { id, phase: "ended", dto: { id, status, ...(message === undefined ? {} : { message }) }, settled: true, waiters: [] };
      // Reports come in the order the sign-ins ended: this is the last there was, unless another is under way.
      if (isUnderWay(latest)) heard.set(nameIn(runnerId, runtime, id), orphan);
      else keep(runnerId, runtime, orphan);
      return;
    }

    const hadCode = login.expiresAt !== undefined;
    login.settled = true;
    // This server gave it up before and said so: only that it went through after all is news.
    if (login.phase === "ended" && status !== "signed_in") return;
    const say = (): void => {
      end(login, status, {
        ...(status === "signed_in" && frame.email !== undefined ? { email: frame.email } : {}),
        ...(status === "signed_in" && frame.plan !== undefined ? { plan: frame.plan } : {}),
        ...(frame.reason === undefined ? {} : { message: frame.reason }),
      });
      release(login);
    };
    if (status !== "signed_in" && !hadCode) return say();
    // Until the page can read the new account's usage and waits, it is told that the sign-in is still under way.
    const dropped = told(runnerId, runtime);
    if (status !== "signed_in") return void dropped.then(say);
    const freed = onSwitched(runnerId, runtime).catch((error: unknown) => {
      console.error(`Ending the limit waits of ${runtime} on runner ${runnerId} after a sign-in failed:`, error);
    });
    void Promise.all([dropped, freed]).then(say);
  };

  return {
    async start(actor, runnerId, runtime) {
      const runner = await runnerNamed(actor, runnerId, runtime);
      const features = featuresOf.get(runner.id);
      if (features === undefined) throw new RunnerUnavailableError(`${runner.name} is not connected.`);
      if (!features.includes(RUNTIME_LOGIN_FEATURE)) {
        throw new RunnerUnavailableError(`The daemon on ${runner.name} is older than this server and cannot sign in to ${nameOf(runtime)}: update it.`);
      }
      let login = current(runner.id, runtime);
      if (!isUnderWay(login)) {
        if (!runtimeEnabled(runner.id, runtime)) throw new RunnerUnavailableError(`${nameOf(runtime)} is not taking work on ${runner.name}.`);
        if (resetBeingSpent(runner.id, runtime)) {
          throw new RunnerUnavailableError(`A ${nameOf(runtime)} limit reset is being spent on ${runner.name} now. Wait for its outcome, then sign in.`);
        }
        const id = randomUUID();
        login = { id, phase: "starting", dto: { id, status: "waiting" }, settled: false, waiters: [] };
        if (!ask(runner.id, runtime, id, "start")) throw new RunnerUnavailableError(`${runner.name} is not connected.`);
        keep(runner.id, runtime, login);
      }
      await until(login, "code", timing.codeWaitMs);
      if (closed) throw new RunnerUnavailableError("The server is restarting. Try again in a moment.");
      if (login.phase === "starting" && logins.get(keyOf(runner.id, runtime)) === login) {
        end(login, "failed", { message: `${runner.name} did not give a code in time. Nothing changed.` });
        release(login);
        ask(runner.id, runtime, login.id, "cancel");
      }
      return respond(runner, runtime);
    },

    async read(actor, runnerId, runtime) {
      return respond(await runnerNamed(actor, runnerId, runtime), runtime);
    },

    async cancel(actor, runnerId, runtime, loginId) {
      const runner = await runnerNamed(actor, runnerId, runtime);
      const login = current(runner.id, runtime);
      if (isUnderWay(login) && login.id === loginId) {
        if (!ask(runner.id, runtime, loginId, "cancel")) {
          throw new RunnerUnavailableError(`${runner.name} is not connected, so the sign-in was not cancelled. Its code can be used until it expires.`);
        }
        await until(login, "end", timing.cancelWaitMs);
      }
      return respond(runner, runtime);
    },

    reported(runnerId, frame) {
      if (loginRuntime(frame.runtime) === undefined) return;
      const { status } = frame;
      if (status === "waiting") waits(runnerId, frame);
      else ended(runnerId, { ...frame, status });
    },

    ready(runnerId, features) {
      featuresOf.set(runnerId, features ?? []);
    },

    disconnected(runnerId) {
      // The daemon goes on with it, and says how it stands when it is back.
      featuresOf.delete(runnerId);
    },

    close() {
      closed = true;
      for (const login of logins.values()) for (const { go } of login.waiters.splice(0)) go();
    },

    underWay: (runnerId, runtime) => isUnderWay(current(runnerId, runtime)),
  };
}
