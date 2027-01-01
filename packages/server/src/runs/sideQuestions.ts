/**
 * Side questions (T-28): a person asks a live Run's agent something, such as what it is doing, and the Run's
 * machine answers from a throwaway copy of the agent's conversation. The Run is not interrupted and never sees
 * the question; the answer goes to the person who asked and to nobody else, and is not written to any conversation.
 *
 * The server keeps the question's row (who asked whom, how it ended, what it spent) and the answer, in memory
 * only, for `SIDE_ANSWER_KEPT_MS`. What it spent is counted here and never in the Run's own totals: the daemon
 * reports those as running totals, and the next one would hide it.
 *
 * The rules (docs/DESIGN.md §8, item 14). `pier runs ask <run id> <question...>` and
 * `POST /api/runs/:id/side-questions` (`202`, with an id), then `GET /api/side-questions/:id?wait=<≤25 s>` long-polls
 * for the answer. The server forwards the question to the daemon on the Run's machine (`run:side_question` /
 * `run:side_answer`), which calls OAR's `sideQuestion` (packages/daemon/src/runtime/oarAdapter.ts, from
 * packages/daemon/src/runs/runSupervisor.ts): `claude --resume <session> --fork-session --no-session-persistence
 * --tools ""`. The copy has no tools, MCP or hooks and writes nothing to disk; it runs in the daemon's own environment
 * with every `PIER_*` variable removed and without the Run's `pier` on `PATH`. Answers and failures both report token
 * usage, and usage from a late answer is still recorded.
 *
 * Only active Claude Runs on machines with Claude Code 2.1.326 or later can be asked (the daemon reports
 * `side_question` with `runner:models`); Codex, Antigravity and older daemons get `409 SIDE_QUESTION_UNAVAILABLE`
 * with the reason. `GET /api/runs` reports each Run's availability and reason, and whether the caller is `allowed` to
 * ask. Who may ask is the owner, never an agent, because each question is paid from that machine's account. A question
 * is at most 2,000 characters (longer gets `400` before dispatch); an answer at most 8,000 (truncated and marked). One
 * question per Run at a time and two per machine. The daemon gives the runtime 90 seconds; if the server has no answer
 * `SIDE_QUESTION_GRACE_MS` (30 seconds) after that it records `timed_out`, and a disconnected daemon records `failed`.
 *
 * The answer goes only to the person who asked: not into the agent's session, nor any message stream. It is kept in
 * memory for `SIDE_ANSWER_KEPT_MS` (10 minutes, lost on restart; polling then gets `gone`); the `side_questions` table
 * stores only ownership, outcome and usage. The Web offers Ask on each active Run in the Runs page, the Task page and
 * Agent details; before the question field it says that a copy answers, nothing is interrupted, and the cost is
 * charged to the machine owner's account (the first question may cost close to the whole context in tokens).
 */

import { randomUUID } from "node:crypto";

import { and, eq, lt, sql } from "drizzle-orm";

import {
  SIDE_ANSWER_KEPT_MS,
  SIDE_QUESTION_LIMITS,
  type RunSideAnswerFrame,
  type RunStatus,
  type RuntimeCatalogDto,
  type ServerFrame,
  type SideQuestionAvailability,
  type SideQuestionDto,
  type SideQuestionStatus,
} from "@pier/shared/protocol";

import { timeTick } from "../slowOperations.ts";
import { isOwner } from "../auth/permissions.ts";
import type { Actor } from "../auth/tokens.ts";
import type { DbPool } from "../db/client.ts";
import { actors, runners, runs, sideQuestions } from "../db/schema.ts";
import { ForbiddenError, InvalidRequestError, RunNotFoundError, RunnerUnavailableError, SideQuestionNotFoundError, SideQuestionUnavailableError } from "../errors.ts";
import { isUuid } from "../ids.ts";
import { disabledRuntimesOf, ownSettings } from "./runnerConfig.ts";
import { isLive, modelOfRun, runtimeOfRun } from "./liveRun.ts";

/** How long past the machine's own time limit a question may stay pending before the server gives up on it. */
export const SIDE_QUESTION_GRACE_MS = 30_000;

export interface SideQuestionRun {
  readonly status: RunStatus;
  readonly runnerOnline: boolean;
  /** Its machine takes no work now (paused, shutting down, not yet ready): it is asked nothing. */
  readonly runnerHeld?: boolean | undefined;
  /** The runtime the Run was started with (`runtimeOfRun`). */
  readonly runtime: string | null;
  readonly config?: Readonly<Record<string, unknown>>;
  /** Whether that runtime on the Run's machine answers side questions, as its daemon last said (`answersSideQuestionsSql`). */
  readonly answers: boolean;
}

/** What a runtime's catalogue in `runners.runtime_models` holds when it answers side questions. */
const ANSWERS = { status: "ok", side_question: true } as const satisfies Partial<RuntimeCatalogDto>;

/**
 * Whether the catalogue of the Run's runtime says it answers side questions, with `runs`, `runners` and `actors` in
 * scope: for a Run on one of the machine's other Claude accounts, that account's, whatever the machine's own sign-in is.
 * Worked out in the database: a machine's catalogues hold every model of every runtime, and reading them once for each
 * live Run was over half of all the server read from its database (T-1721).
 */
const runsAccount = sql`split_part(${runs.credentialKey}, '/', 3)`;
export const answersSideQuestionsSql = sql<boolean>`coalesce((CASE WHEN ${runsAccount} <> ''
  THEN ${runners.config} -> 'claude_accounts' -> 'accounts' -> ${runsAccount} -> 'catalog'
  ELSE ${runners.runtimeModels} -> ${runtimeOfRun} END) @> ${JSON.stringify(ANSWERS)}::jsonb, false)`;

/**
 * Whether `actor` can ask the Run's agent a side question now. Only the person Pier serves, as for its transcript:
 * each question is paid from the account of the Run's machine, so never an agent.
 */
const TURNED_OFF = "The owner turned off this runtime on the Run’s computer.";
const PAUSED = "The Run's computer takes no work now, such as while its daemon changes version. Ask once it does.";
const no = (reason: string, allowed = true): SideQuestionAvailability => ({ available: false, allowed, reason });

/** Why `actor` may not ask a side question, or undefined when it may. */
function whyNotAllowed(actor: Actor): string | undefined {
  return isOwner(actor) ? undefined : "Only the owner can ask a side question. An agent asks the Run's agent in a message, or, as an admin, reads its transcript with pier runs logs.";
}

export function sideQuestionAvailability(actor: Actor, run: SideQuestionRun): SideQuestionAvailability {
  const forbidden = whyNotAllowed(actor);
  if (forbidden !== undefined) return no(forbidden, false);
  if (!isLive(run.status)) return no("The Run has ended. Its transcript is still there to read.");
  if (run.runtime !== null && disabledRuntimesOf(run.config).includes(run.runtime)) return no(TURNED_OFF);
  if (!run.answers) {
    return no(
      run.runtime === "claude"
        ? "The Run's computer has not said it can answer side questions: that needs Claude Code 2.1.326 or later, and a daemon as new as this server."
        : `Only Claude can answer side questions so far, and this Run uses ${run.runtime ?? "no known runtime"}.`,
    );
  }
  if (!run.runnerOnline) return no("The Run's computer is offline.");
  if (run.runnerHeld === true) return no(PAUSED);
  return { available: true };
}

export interface SideQuestions {
  /** Puts the question to the Run's machine; the answer is read with `read`. */
  ask(actor: Actor, runId: string, question: string): Promise<SideQuestionDto>;
  /** How the caller's question stands, waiting up to `waitSeconds` for its answer while it is pending. */
  read(actor: Actor, id: string, waitSeconds: number): Promise<SideQuestionDto>;
  /** A daemon's `run:side_answer`, also one it sends again after a reconnection. */
  answered(runnerId: string, frame: RunSideAnswerFrame): Promise<void>;
  /** The runner's daemon said `runner:ready`: what it had to send again has come before it. */
  ready(runnerId: string): void;
  /**
   * The questions the machine had in flight get no answer now; what they spent is still counted if it says. Not when
   * it went with a server restarting: its daemon sends the answers again to the next one, or the questions time out.
   */
  disconnected(runnerId: string, how?: { readonly restarting: boolean }): Promise<void>;
  /** Gives up on the questions that have waited past the machine's limit, and forgets the answers kept too long. */
  sweep(): Promise<void>;
  close(): void;
}

interface Kept {
  readonly answer?: string;
  readonly truncated?: boolean;
  readonly reason?: string;
  readonly until: number;
}

type Row = Pick<typeof sideQuestions.$inferSelect, "id" | "runId" | "runnerId" | "askedBy" | "status" | "failure" | "askedAt" | "answeredAt">;

const failedReason = (row: Pick<Row, "status" | "failure">): string =>
  row.status === "timed_out" ? FAILED_REASON.timed_out! : (FAILED_REASON[row.failure ?? "failed"] ?? FAILED_REASON.failed!);

/** Said for an ended question whose answer, or reason, is no longer kept. */
const GONE_REASON = `Answers are kept for ${SIDE_ANSWER_KEPT_MS / 60_000} minutes, and not across a restart of the server.`;

const FAILED_REASON: Readonly<Record<string, string>> = {
  not_running: "The Run is not running on its computer any more.",
  no_conversation: "The Run has not begun its conversation yet.",
  unsupported: "The Run's runtime cannot answer side questions.",
  busy: "The Run, or its computer, was already answering another side question.",
  timed_out: "The agent took too long to answer.",
  failed: "The runtime could not answer.",
};

export function createSideQuestions({
  db,
  send,
  runtimeEnabled = () => true,
  isRunnerOnline,
  isRunnerHeld = () => false,
  now = () => Date.now(),
  sweepEveryMs = 30_000,
}: {
  readonly db: DbPool;
  readonly runtimeEnabled?: (runnerId: string, runtime: string) => boolean;
  readonly send: (runnerId: string, frame: ServerFrame) => boolean;
  readonly isRunnerOnline: (runnerId: string) => boolean;
  /** Whether the runner takes no work now (paused, shutting down, not yet ready): it is asked nothing then. */
  readonly isRunnerHeld?: (runnerId: string) => boolean;
  readonly now?: () => number;
  /** 0 runs no sweep of its own; tests call `sweep`. */
  readonly sweepEveryMs?: number;
}): SideQuestions {
  /** Answers, and reasons for none, for the person who asked. Never written down. */
  const kept = new Map<string, Kept>();
  /** Those waiting in `read`, told when the question's row changes. */
  const waiting = new Map<string, Set<() => void>>();
  /** Runners whose daemon has said `runner:ready` to this server since it last connected. */
  const readyHere = new Set<string>();
  /** Answers being recorded now, by runner: a reader after `runner:ready` waits for those that came before it. */
  const recording = new Map<string, Set<Promise<void>>>();
  /** Told when a runner says `runner:ready`. */
  const readyWaiters = new Map<string, Set<() => void>>();
  let closed = false;
  const giveUpAfterMs = SIDE_QUESTION_LIMITS.answerTimeoutMs + SIDE_QUESTION_GRACE_MS;

  const notify = (id: string): void => {
    for (const wake of waiting.get(id) ?? []) wake();
    waiting.delete(id);
  };
  const keep = (id: string, what: Omit<Kept, "until">, from = now()): void => {
    kept.set(id, { ...what, until: from + SIDE_ANSWER_KEPT_MS });
  };

  const rowOf = async (id: string): Promise<Row | undefined> => {
    const [row] = await db
      .select({
        id: sideQuestions.id,
        runId: sideQuestions.runId,
        runnerId: sideQuestions.runnerId,
        askedBy: sideQuestions.askedBy,
        status: sideQuestions.status,
        failure: sideQuestions.failure,
        askedAt: sideQuestions.askedAt,
        answeredAt: sideQuestions.answeredAt,
      })
      .from(sideQuestions)
      .where(eq(sideQuestions.id, id));
    return row;
  };

  const dto = (row: Row): SideQuestionDto => {
    const base = {
      id: row.id,
      run_id: row.runId,
      status: row.status,
      asked_at: row.askedAt.toISOString(),
      ...(row.answeredAt === null ? {} : { answered_at: row.answeredAt.toISOString() }),
    };
    if (row.status === "pending") return base;
    const found = kept.get(row.id);
    if (found === undefined || found.until <= now()) {
      kept.delete(row.id);
      return { ...base, gone: true, reason: row.status === "answered" ? GONE_REASON : `${failedReason(row)} ${GONE_REASON}` };
    }
    return {
      ...base,
      ...(found.answer === undefined ? {} : { answer: found.answer, truncated: found.truncated === true }),
      ...(found.reason === undefined ? {} : { reason: found.reason }),
    };
  };

  /** Ends a pending question; true when this call ended it. */
  const end = async (id: string, status: Exclude<SideQuestionStatus, "pending">, failure: string | null): Promise<boolean> => {
    const ended = await db
      .update(sideQuestions)
      .set({ status, failure, answeredAt: new Date(now()) })
      .where(and(eq(sideQuestions.id, id), eq(sideQuestions.status, "pending")))
      .returning({ id: sideQuestions.id });
    return ended.length > 0;
  };

  const timer = sweepEveryMs > 0 ? setInterval(() => void timeTick("side_question_sweep", sweep), sweepEveryMs) : undefined;
  timer?.unref();

  async function sweep(): Promise<void> {
    try {
      const givenUp = await db
        .update(sideQuestions)
        .set({ status: "timed_out", answeredAt: new Date(now()) })
        .where(and(eq(sideQuestions.status, "pending"), lt(sideQuestions.askedAt, new Date(now() - giveUpAfterMs))))
        .returning({ id: sideQuestions.id });
      for (const { id } of givenUp) {
        keep(id, { reason: "The Run's computer did not answer in time." });
        notify(id);
      }
    } catch (error) {
      console.error("Giving up on side questions that waited too long failed:", error);
    }
    for (const [id, entry] of kept) if (entry.until <= now()) kept.delete(id);
  }

  /**
   * An ended question whose answer this server does not have, within the time answers are kept: this server
   * had it before a restart, and the daemon sends it again when it connects (T-849:24).
   */
  const mayBeResent = (row: Row): boolean =>
    !kept.has(row.id) && row.answeredAt !== null && row.answeredAt.getTime() + SIDE_ANSWER_KEPT_MS > now();

  /**
   * Waits until the answer is here, or the runner's daemon has said `runner:ready` and its answers are recorded, or
   * `until` on the monotonic clock.
   */
  const resent = async (row: Row, until: number): Promise<void> => {
    const ended = (): boolean => closed || kept.has(row.id) || performance.now() >= until;
    while (!ended()) {
      if (readyHere.has(row.runnerId)) {
        const inFlight = [...(recording.get(row.runnerId) ?? [])];
        if (inFlight.length === 0) return;
        await Promise.allSettled(inFlight);
        continue;
      }
      await new Promise<void>((resolve) => {
        const done = (): void => {
          clearTimeout(timeout);
          waiting.get(row.id)?.delete(done);
          readyWaiters.get(row.runnerId)?.delete(done);
          resolve();
        };
        const timeout = setTimeout(done, Math.max(0, until - performance.now()));
        for (const [map, key] of [[waiting, row.id], [readyWaiters, row.runnerId]] as const) {
          const set = map.get(key) ?? new Set();
          set.add(done);
          map.set(key, set);
        }
      });
    }
  };

  async function record(runnerId: string, frame: RunSideAnswerFrame): Promise<void> {
    if (!isUuid(frame.request_id)) return;
    const id = frame.request_id.toLowerCase();
    const usage = frame.usage;
    const status: Exclude<SideQuestionStatus, "pending"> = frame.outcome === "answered" ? "answered" : frame.outcome === "timed_out" ? "timed_out" : "failed";
    // Only the machine that was asked answers for it. A question still pending ends with this answer; what it
    // spent is counted once, by the first answer that says, even one that comes after the server gave up. One that
    // ended with this very answer before a restart has it kept here again, for as long as
    // it would have been kept there.
    const outcome = await db.transaction(async (tx) => {
      const [row] = await tx
        .select({ status: sideQuestions.status, counted: sideQuestions.inputNewTokens, answeredAt: sideQuestions.answeredAt })
        .from(sideQuestions)
        .where(and(eq(sideQuestions.id, id), eq(sideQuestions.runnerId, runnerId)))
        .for("update");
      if (row === undefined) return undefined;
      const pending = row.status === "pending";
      const counts = usage !== undefined && row.counted === null;
      if (counts || pending) {
        await tx
          .update(sideQuestions)
          .set({
            ...(pending ? { status, failure: status === "failed" ? frame.outcome : null, answeredAt: new Date(now()) } : {}),
            ...(counts
              ? { inputNewTokens: usage.input_new, cacheReadTokens: usage.cache_read, cacheWriteTokens: usage.cache_write, outputTokens: usage.output }
              : {}),
          })
          .where(eq(sideQuestions.id, id));
      }
      if (pending) return { from: now() };
      return row.status === status && row.answeredAt !== null ? { from: row.answeredAt.getTime() } : undefined;
    });
    if (outcome === undefined || kept.has(id) || outcome.from + SIDE_ANSWER_KEPT_MS <= now()) return;
    keep(
      id,
      frame.outcome === "answered"
        ? { answer: frame.answer ?? "", truncated: frame.truncated === true }
        : { reason: frame.reason ?? FAILED_REASON[frame.outcome] ?? FAILED_REASON.failed! },
      outcome.from,
    );
    notify(id);
  }

  return {
    async ask(actor, runId, asked) {
      const question = asked.trim();
      if (question.length > SIDE_QUESTION_LIMITS.questionLength) {
        throw new InvalidRequestError(
          `The question is ${question.length} characters long; at most ${SIDE_QUESTION_LIMITS.questionLength} are taken. Shorten it and ask again: nothing was asked or spent.`,
        );
      }
      if (!isUuid(runId)) throw new RunNotFoundError(runId);
      const [run] = await db
        .select({
          id: runs.id,
          status: runs.status,
          agentId: runs.agentId,
          runnerId: runs.runnerId,
          config: ownSettings,
          answers: answersSideQuestionsSql,
          runtime: runtimeOfRun,
          model: modelOfRun,
        })
        .from(runs)
        .innerJoin(runners, eq(runners.id, runs.runnerId))
        .innerJoin(actors, eq(actors.id, runs.agentId))
        .where(eq(runs.id, runId.toLowerCase()));
      if (run === undefined) throw new RunNotFoundError(runId);
      const forbidden = whyNotAllowed(actor);
      if (forbidden !== undefined) throw new ForbiddenError(forbidden);
      const availability = sideQuestionAvailability(actor, { ...run, runnerOnline: isRunnerOnline(run.runnerId), runnerHeld: isRunnerHeld(run.runnerId) });
      if (!availability.available) throw new SideQuestionUnavailableError(availability.reason);

      const [inFlight] = await db
        .select({ id: sideQuestions.id })
        .from(sideQuestions)
        .where(and(eq(sideQuestions.runId, run.id), eq(sideQuestions.status, "pending")))
        .limit(1);
      if (inFlight !== undefined) throw new SideQuestionUnavailableError("The Run is already answering a side question. Ask again once it has answered.");

      const id = randomUUID();
      const [row] = await db
        .insert(sideQuestions)
        .values({ id, runId: run.id, agentId: run.agentId, runnerId: run.runnerId, askedBy: actor.id, runtime: run.runtime, model: run.model, askedAt: new Date(now()) })
        .returning();
      // Looked at again with nothing awaited before the frame goes: paused meanwhile, the machine is asked nothing.
      const held = isRunnerHeld(run.runnerId);
      if (held || (run.runtime !== null && !runtimeEnabled(run.runnerId, run.runtime))) {
        await end(id, "failed", "not_running");
        throw new SideQuestionUnavailableError(held ? PAUSED : TURNED_OFF);
      }
      if (!send(run.runnerId, { type: "run:side_question", request_id: id, run_id: run.id, question })) {
        await end(id, "failed", "not_running");
        throw new RunnerUnavailableError("The Run's computer is offline. Nothing was asked or spent.");
      }
      return dto(row!);
    },

    async read(actor, id, waitSeconds) {
      const mine = async (): Promise<Row> => {
        const row = isUuid(id) ? await rowOf(id.toLowerCase()) : undefined;
        if (row === undefined || row.askedBy !== actor.id) throw new SideQuestionNotFoundError(id);
        return row;
      };
      const row = await mine();
      if (row.status !== "pending" && waitSeconds > 0 && mayBeResent(row)) {
        await resent(row, performance.now() + waitSeconds * 1_000);
        return dto(await mine());
      }
      if (row.status !== "pending" || waitSeconds <= 0) return dto(row);
      await new Promise<void>((resolve) => {
        const done = (): void => {
          clearTimeout(timeout);
          resolve();
        };
        const timeout = setTimeout(() => {
          waiting.get(row.id)?.delete(done);
          resolve();
        }, waitSeconds * 1_000);
        const set = waiting.get(row.id) ?? new Set();
        set.add(done);
        waiting.set(row.id, set);
      });
      return dto(await mine());
    },

    async answered(runnerId, frame) {
      const recorded = record(runnerId, frame);
      const set = recording.get(runnerId) ?? new Set();
      set.add(recorded);
      recording.set(runnerId, set);
      try {
        await recorded;
      } finally {
        set.delete(recorded);
        if (set.size === 0) recording.delete(runnerId);
      }
    },

    ready(runnerId) {
      readyHere.add(runnerId);
      for (const wake of readyWaiters.get(runnerId) ?? []) wake();
      readyWaiters.delete(runnerId);
    },

    async disconnected(runnerId, how) {
      readyHere.delete(runnerId);
      if (how?.restarting === true) return;
      const ended = await db
        .update(sideQuestions)
        .set({ status: "failed", failure: "failed", answeredAt: new Date(now()) })
        .where(and(eq(sideQuestions.runnerId, runnerId), eq(sideQuestions.status, "pending")))
        .returning({ id: sideQuestions.id });
      for (const { id } of ended) {
        keep(id, { reason: "The Run's computer disconnected before it answered." });
        notify(id);
      }
    },

    sweep,

    close() {
      closed = true;
      clearInterval(timer);
      for (const wakes of [...waiting.values(), ...readyWaiters.values()]) for (const wake of wakes) wake();
      waiting.clear();
      readyWaiters.clear();
    },
  };
}
