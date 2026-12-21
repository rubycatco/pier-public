/**
 * Advisor sessions kept open between `pier consult` calls (T-1386).
 *
 * An advisor's isolated session writes nothing to disk, so continuing it means keeping its process. After an answer the
 * session stays open for `PANEL_LIMITS.consultWarmMs` under its `session_key` (one asking agent, conversation and
 * advisor). The next question continues it only when the server names this session's last answer as the one to
 * continue from, the session can still answer, its context is under `consultContinueMaxTokens`, and the machine's
 * sign-in for the runtime has not moved since it opened. Anything else opens a new session and says why.
 *
 * Each session has an id of its own: its directory is `<pierHome>/consult/<id>`, and its processes carry it as
 * `PIER_RUN_ID`, so closing it ends them all. At most `consultWarmSessions` sessions wait open; the one unused longest
 * goes first. A daemon that closes closes them all; one that starts removes what an earlier one left.
 */

import { randomUUID } from "node:crypto";
import { mkdir, rm } from "node:fs/promises";
import { join } from "node:path";

import { PANEL_LIMITS } from "@pier/shared/protocol";

import { killRunProcesses } from "../runs/processSweep.ts";
import type { IsolatedSession } from "../runtime/runtimeSession.ts";

export interface ConsultSessionsOptions {
  readonly pierHome: string;
  readonly warmMs?: number;
  readonly maxWarm?: number;
  readonly maxContextTokens?: number;
  readonly killGraceMs?: number;
  /** Ends the processes a closed session left; `killRunProcesses` by its id unless a test says otherwise. */
  readonly endProcesses?: (sessionId: string) => Promise<void>;
}

/** One session, open or being opened. */
export interface ConsultSession {
  readonly id: string;
  readonly key: string;
  readonly directory: string;
  /** Set once the runtime's session is open. */
  session: IsolatedSession | undefined;
  /** The sign-in generation it was opened in, when the runtime has a login gate. */
  generation: number | undefined;
  /** Answers it has given. */
  turns: number;
  /** The `panel_run_id` of its last answer. */
  lastAnswer: string | undefined;
  busy: boolean;
  lastUsedAt: number;
  timer: ReturnType<typeof setTimeout> | undefined;
}

export type ConsultTake =
  | { readonly kind: "continue"; readonly session: ConsultSession }
  /** A new session to open; `note` says why the one asked for was not continued, when one was. */
  | { readonly kind: "new"; readonly session: ConsultSession; readonly note?: string };

export interface ConsultSessions {
  /** The session to put this question to: the open one when it may be continued, else a new one (not yet opened). */
  take(key: string, continueFrom: string | null, generation: number | undefined): Promise<ConsultTake>;
  /** After a completed answer: keeps the session open for the next question, or closes it and remembers why. */
  keep(session: ConsultSession, panelRunId: string, generation: number | undefined): Promise<void>;
  /** After a turn that did not complete, or a session that did not open: closes it. */
  drop(session: ConsultSession, why: string): Promise<void>;
  /** Sessions open now, waiting or answering. */
  count(): number;
  close(): Promise<void>;
}

export function createConsultSessions(options: ConsultSessionsOptions): ConsultSessions {
  const warmMs = options.warmMs ?? PANEL_LIMITS.consultWarmMs;
  const maxWarm = options.maxWarm ?? PANEL_LIMITS.consultWarmSessions;
  const maxContextTokens = options.maxContextTokens ?? PANEL_LIMITS.consultContinueMaxTokens;
  const root = join(options.pierHome, "consult");
  const endProcesses =
    options.endProcesses ??
    (async (sessionId: string) => {
      await killRunProcesses(sessionId, { graceMs: options.killGraceMs ?? 1_000 }).catch(() => {});
    });

  const open = new Map<string, ConsultSession>();
  /** The session kept for each key: the one whose answer came last. */
  const kept = new Map<string, ConsultSession>();
  /** Why the last session kept for a key was closed, and its last answer, so the next question can be told. */
  const closedWhy = new Map<string, { readonly lastAnswer: string | undefined; readonly why: string }>();
  let closing = false;

  // What an earlier daemon left: its processes ended with it.
  const cleared = rm(root, { recursive: true, force: true }).catch(() => {});

  /** Closes `session`; when it is the key's kept one, or `answeredLast` (it just answered), remembers why. */
  async function close(session: ConsultSession, why: string, answeredLast = false): Promise<void> {
    if (session.timer !== undefined) clearTimeout(session.timer);
    session.timer = undefined;
    if (!open.delete(session.id)) return;
    const wasKept = kept.get(session.key) === session;
    if (wasKept) kept.delete(session.key);
    if (wasKept || answeredLast) {
      closedWhy.set(session.key, { lastAnswer: session.lastAnswer, why });
      if (closedWhy.size > 200) closedWhy.delete(closedWhy.keys().next().value!);
    }
    await session.session?.dispose().catch(() => {});
    await endProcesses(session.id);
    await rm(session.directory, { recursive: true, force: true }).catch(() => {});
  }

  async function fresh(key: string, note: string | undefined): Promise<ConsultTake> {
    await cleared;
    const id = randomUUID();
    const directory = join(root, id);
    await mkdir(directory, { recursive: true, mode: 0o700 });
    const session: ConsultSession = {
      id,
      key,
      directory,
      session: undefined,
      generation: undefined,
      turns: 0,
      lastAnswer: undefined,
      busy: true,
      lastUsedAt: Date.now(),
      timer: undefined,
    };
    open.set(id, session);
    return note === undefined ? { kind: "new", session } : { kind: "new", session, note };
  }

  return {
    async take(key, continueFrom, generation) {
      const current = kept.get(key);
      if (continueFrom === null) {
        if (current !== undefined && !current.busy) await close(current, "a new session was asked for");
        return fresh(key, undefined);
      }
      if (current === undefined) {
        const earlier = closedWhy.get(key);
        closedWhy.delete(key);
        return fresh(
          key,
          earlier !== undefined && earlier.lastAnswer === continueFrom
            ? `the last session was closed: ${earlier.why}`
            : "this machine has no open session to continue",
        );
      }
      if (current.busy) return fresh(key, "the open session is answering another question");
      let why: string | undefined;
      if (current.lastAnswer !== continueFrom) why = "the open session's last answer is not the one to continue from";
      else if (current.session?.usable() !== true) why = "the open session can no longer answer";
      else if (generation !== current.generation) why = "this machine's sign-in changed since the session opened";
      else if (Date.now() - current.lastUsedAt > warmMs) why = `it was idle for more than ${Math.round(warmMs / 60_000)} minutes`;
      if (why !== undefined) {
        await close(current, why);
        closedWhy.delete(key);
        return fresh(key, `the last session was closed: ${why}`);
      }
      if (current.timer !== undefined) clearTimeout(current.timer);
      current.timer = undefined;
      current.busy = true;
      return { kind: "continue", session: current };
    },

    async keep(session, panelRunId, generation) {
      session.busy = false;
      session.turns += 1;
      session.lastAnswer = panelRunId;
      session.lastUsedAt = Date.now();
      if (!open.has(session.id)) return;
      if (closing) return close(session, "the daemon is closing");
      if (session.session?.usable() !== true) return close(session, "the session can no longer answer", true);
      if (generation !== session.generation) return close(session, "this machine's sign-in changed during the answer", true);
      const tokens = session.session.contextTokens();
      if (tokens !== null && tokens > maxContextTokens) {
        return close(session, `its context reached ${tokens} tokens, over the ${maxContextTokens} a session is continued with`, true);
      }
      const earlier = kept.get(session.key);
      kept.set(session.key, session);
      closedWhy.delete(session.key);
      if (earlier !== undefined && earlier !== session && !earlier.busy) await close(earlier, "a newer session answered");
      session.timer = setTimeout(() => {
        void close(session, `it was idle for ${Math.round(warmMs / 60_000)} minutes`);
      }, warmMs);
      session.timer.unref();
      const waiting = [...open.values()].filter((entry) => !entry.busy).toSorted((a, b) => a.lastUsedAt - b.lastUsedAt);
      for (const entry of waiting.slice(0, Math.max(0, waiting.length - maxWarm))) {
        // oxlint-disable-next-line no-await-in-loop -- At most a few sessions, closed one at a time.
        await close(entry, `this machine keeps at most ${maxWarm} advisor sessions open`);
      }
    },

    async drop(session, why) {
      session.busy = false;
      await close(session, why);
    },

    count: () => open.size,

    async close() {
      closing = true;
      await Promise.allSettled([...open.values()].map((session) => close(session, "the daemon is closing")));
    },
  };
}
