/**
 * Side questions (T-28): a person asks a live Run's agent something, such as what it is doing, and the Run's
 * machine answers from a throwaway copy of the agent's conversation. The Run is not interrupted and never sees
 * the question; the answer goes to the person who asked and to nobody else, and is not written to any conversation.
 *
 * The server keeps the question's row (who asked whom, how it ended, what it spent) and the answer, in memory
 * only, for `SIDE_ANSWER_KEPT_MS`. What it spent is counted here and never in the Run's own totals: the daemon
 * reports those as running totals, and the next one would hide it.
 */

import { randomUUID } from "node:crypto";

import { and, eq, lt } from "drizzle-orm";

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

import { canManageRunner } from "../auth/permissions.ts";
import type { Actor } from "../auth/tokens.ts";
import type { DbPool } from "../db/client.ts";
import { actors, runners, runs, sideQuestions } from "../db/schema.ts";
import { ForbiddenError, InvalidRequestError, RunNotFoundError, RunnerUnavailableError, SideQuestionNotFoundError, SideQuestionUnavailableError } from "../errors.ts";
import { isUuid } from "../ids.ts";
import { isLive } from "./liveRun.ts";

/** How long past the machine's own time limit a question may stay pending before the server gives up on it. */
export const SIDE_QUESTION_GRACE_MS = 30_000;

export interface SideQuestionRun {
  readonly status: RunStatus;
  readonly runnerOwnerId: string;
  readonly runnerOnline: boolean;
  /** Its machine takes no work now (paused, shutting down, not yet ready): it is asked nothing. */
  readonly runnerHeld?: boolean | undefined;
  /** The agent's runtime, as the Run was started with. */
  readonly runtime: string | null;
  /** What each runtime on the Run's machine offers, as its daemon last said. */
  readonly runtimes: Readonly<Record<string, RuntimeCatalogDto>> | null;
}

/**
 * Whether `actor` can ask the Run's agent a side question now. Only a person: each question is paid from the
 * account of the Run's machine, so only its owner and whoever runs the workspace may ask, as for its transcript.
 */
const PAUSED = "The machine the Run is on takes no work now, such as while its daemon changes version. Ask once it does.";
const no = (reason: string, allowed = true): SideQuestionAvailability => ({ available: false, allowed, reason });

/** Why `actor` may not ask a side question of a Run on a machine owned by `runnerOwnerId`, or undefined when it may. */
function whyNotAllowed(actor: Actor, runnerOwnerId: string): string | undefined {
  if (actor.kind !== "human") return "Only a person can ask a side question.";
  if (!canManageRunner(actor, runnerOwnerId)) {
    return "Only the owner of the machine the Run is on, or an admin, can ask: each question is paid from that machine's account.";
  }
  return undefined;
}

export function sideQuestionAvailability(actor: Actor, run: SideQuestionRun): SideQuestionAvailability {
  const forbidden = whyNotAllowed(actor, run.runnerOwnerId);
  if (forbidden !== undefined) return no(forbidden, false);
  if (!isLive(run.status)) return no("The Run has ended. Its transcript is still there to read.");
  const catalog = run.runtime === null ? undefined : run.runtimes?.[run.runtime];
  if (catalog?.status !== "ok" || catalog.side_question !== true) {
    return no(
      run.runtime === "claude"
        ? "The Run's machine has not said it can answer side questions: that needs Claude Code 2.1.326 or later, and a daemon as new as this server."
        : `Only Claude can answer side questions so far, and this Run uses ${run.runtime ?? "no known runtime"}.`,
    );
  }
  if (!run.runnerOnline) return no("The machine the Run is on is not connected.");
  if (run.runnerHeld === true) return no(PAUSED);
  return { available: true };
}

export interface SideQuestions {
  /** Puts the question to the Run's machine; the answer is read with `read`. */
  ask(actor: Actor, runId: string, question: string): Promise<SideQuestionDto>;
  /** How the caller's question stands, waiting up to `waitSeconds` for its answer while it is pending. */
  read(actor: Actor, id: string, waitSeconds: number): Promise<SideQuestionDto>;
  /** A daemon's `run:side_answer`. */
  answered(runnerId: string, frame: RunSideAnswerFrame): Promise<void>;
  /** The questions the machine had in flight get no answer now; what they spent is still counted if it says. */
  disconnected(runnerId: string): Promise<void>;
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

type Row = Pick<typeof sideQuestions.$inferSelect, "id" | "runId" | "askedBy" | "status" | "failure" | "askedAt" | "answeredAt">;

const failedReason = (row: Pick<Row, "status" | "failure">): string =>
  row.status === "timed_out" ? FAILED_REASON.timed_out! : (FAILED_REASON[row.failure ?? "failed"] ?? FAILED_REASON.failed!);

/** Said for an ended question whose answer, or reason, is no longer kept. */
const GONE_REASON = `Answers are kept for ${SIDE_ANSWER_KEPT_MS / 60_000} minutes, and not across a restart of the server.`;

const FAILED_REASON: Readonly<Record<string, string>> = {
  not_running: "The Run is not running on its machine any more.",
  no_conversation: "The Run has not begun its conversation yet.",
  unsupported: "The Run's runtime cannot answer side questions.",
  busy: "The Run, or its machine, was already answering another side question.",
  timed_out: "The agent took too long to answer.",
  failed: "The runtime could not answer.",
};

export function createSideQuestions({
  db,
  send,
  isRunnerOnline,
  isRunnerHeld = () => false,
  now = () => Date.now(),
  sweepEveryMs = 30_000,
}: {
  readonly db: DbPool;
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
  const giveUpAfterMs = SIDE_QUESTION_LIMITS.answerTimeoutMs + SIDE_QUESTION_GRACE_MS;

  const notify = (id: string): void => {
    for (const wake of waiting.get(id) ?? []) wake();
    waiting.delete(id);
  };
  const keep = (id: string, what: Omit<Kept, "until">): void => {
    kept.set(id, { ...what, until: now() + SIDE_ANSWER_KEPT_MS });
  };

  const rowOf = async (id: string): Promise<Row | undefined> => {
    const [row] = await db
      .select({
        id: sideQuestions.id,
        runId: sideQuestions.runId,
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

  const timer = sweepEveryMs > 0 ? setInterval(() => void sweep(), sweepEveryMs) : undefined;
  timer?.unref();

  async function sweep(): Promise<void> {
    try {
      const givenUp = await db
        .update(sideQuestions)
        .set({ status: "timed_out", answeredAt: new Date(now()) })
        .where(and(eq(sideQuestions.status, "pending"), lt(sideQuestions.askedAt, new Date(now() - giveUpAfterMs))))
        .returning({ id: sideQuestions.id });
      for (const { id } of givenUp) {
        keep(id, { reason: "The Run's machine did not answer in time." });
        notify(id);
      }
    } catch (error) {
      console.error("Giving up on side questions that waited too long failed:", error);
    }
    for (const [id, entry] of kept) if (entry.until <= now()) kept.delete(id);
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
          runnerOwnerId: runners.ownerActorId,
          runtimes: runners.runtimeModels,
          runtime: actors.runtime,
          model: actors.model,
        })
        .from(runs)
        .innerJoin(runners, eq(runners.id, runs.runnerId))
        .innerJoin(actors, eq(actors.id, runs.agentId))
        .where(eq(runs.id, runId.toLowerCase()));
      if (run === undefined) throw new RunNotFoundError(runId);
      const forbidden = whyNotAllowed(actor, run.runnerOwnerId);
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
      if (isRunnerHeld(run.runnerId)) {
        await end(id, "failed", "not_running");
        throw new SideQuestionUnavailableError(PAUSED);
      }
      if (!send(run.runnerId, { type: "run:side_question", request_id: id, run_id: run.id, question })) {
        await end(id, "failed", "not_running");
        throw new RunnerUnavailableError("The machine the Run is on is not connected. Nothing was asked or spent.");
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
      if (!isUuid(frame.request_id)) return;
      const id = frame.request_id.toLowerCase();
      const usage = frame.usage;
      const status: Exclude<SideQuestionStatus, "pending"> = frame.outcome === "answered" ? "answered" : frame.outcome === "timed_out" ? "timed_out" : "failed";
      // Only the machine that was asked answers for it. A question still pending ends with this answer; what it
      // spent is counted once, by the first answer that says, even one that comes after the server gave up.
      const endedHere = await db.transaction(async (tx) => {
        const [row] = await tx
          .select({ status: sideQuestions.status, counted: sideQuestions.inputNewTokens })
          .from(sideQuestions)
          .where(and(eq(sideQuestions.id, id), eq(sideQuestions.runnerId, runnerId)))
          .for("update");
        if (row === undefined) return false;
        const pending = row.status === "pending";
        const counts = usage !== undefined && row.counted === null;
        if (!pending && !counts) return false;
        await tx
          .update(sideQuestions)
          .set({
            ...(pending ? { status, failure: status === "failed" ? frame.outcome : null, answeredAt: new Date(now()) } : {}),
            ...(counts
              ? { inputNewTokens: usage.input_new, cacheReadTokens: usage.cache_read, cacheWriteTokens: usage.cache_write, outputTokens: usage.output }
              : {}),
          })
          .where(eq(sideQuestions.id, id));
        return pending;
      });
      if (!endedHere) return;
      keep(
        id,
        frame.outcome === "answered"
          ? { answer: frame.answer ?? "", truncated: frame.truncated === true }
          : { reason: frame.reason ?? FAILED_REASON[frame.outcome] ?? FAILED_REASON.failed! },
      );
      notify(id);
    },

    async disconnected(runnerId) {
      const ended = await db
        .update(sideQuestions)
        .set({ status: "failed", failure: "failed", answeredAt: new Date(now()) })
        .where(and(eq(sideQuestions.runnerId, runnerId), eq(sideQuestions.status, "pending")))
        .returning({ id: sideQuestions.id });
      for (const { id } of ended) {
        keep(id, { reason: "The machine the Run is on disconnected before it answered." });
        notify(id);
      }
    },

    sweep,

    close() {
      clearInterval(timer);
      for (const wakes of waiting.values()) for (const wake of wakes) wake();
      waiting.clear();
    },
  };
}
