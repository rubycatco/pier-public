/**
 * The background processes (`pier bg`) on each machine, as its daemon last
 * reported them. Kept in memory only: the processes are the daemon's, and it
 * sends the whole list again whenever it connects. The list of a machine whose
 * daemon is not connected has none, since nothing could stop them from here.
 *
 * The conversation a process was started in shows it too, and how it ended
 * (T-1055): the one its Run works in. There a machine that went away still
 * shows what it last reported, for a day, as not known to run.
 *
 * What a process wrote stays on its machine. The owner's page asks for the end
 * of it while it shows it; the answer passes through and is neither kept nor
 * logged. Only the owner may: not an admin agent, which may read a Run's
 * transcript (runs/runLogs.ts).
 *
 * A process started with `--wake` wakes its agent when its command ends (backgroundWakes.ts): asked before it is
 * started, and said by its daemon again and again until this server answers that it took it. An end that cannot be
 * recorded now is not answered, and comes again.
 */

import { randomUUID } from "node:crypto";

import { and, eq, inArray, or } from "drizzle-orm";

import {
  BACKGROUND_ENDED_KEPT_MS,
  taskRef,
  type BackgroundEnd,
  type BackgroundEndedDto,
  type BackgroundOrigin,
  type BackgroundOutput,
  type BackgroundOutputFrame,
  type BackgroundOutputResponse,
  type BackgroundProcessDto,
  type BackgroundProcessesResponse,
  type BackgroundWakeDto,
  type BackgroundWakeRequestFrame,
  type ConversationBackgroundDto,
  type ServerFrame,
} from "@pier/shared/protocol";

import { isOwner } from "../auth/permissions.ts";
import type { Actor } from "../auth/tokens.ts";
import { isRootOfConversation, root, targetFor, visibleTo } from "../conversations/access.ts";
import type { DbPool } from "../db/client.ts";
import { actors, conversations, messages, runners, runs, tasks } from "../db/schema.ts";
import { ApiError, BackgroundNotFoundError, ForbiddenError, RunnerUnavailableError } from "../errors.ts";
import { DEFAULT_WAKE_DEPTH_LIMIT } from "../runs/wake.ts";
import { awaitedEnds, grantWake, settleEnd, type SettledEnd, type WakingProcess } from "./backgroundWakes.ts";

export interface BackgroundRegistry {
  /** The daemon's whole list, from `runner:ready` or `bg:snapshot`. */
  reported(runnerId: string, processes: readonly BackgroundProcessDto[], ended?: readonly BackgroundEndedDto[]): void;
  disconnected(runnerId: string): void;
  /** The processes on the machines the actor may manage: those it owns, or all of them for an owner or admin. */
  list(actor: Actor): Promise<BackgroundProcessesResponse>;
  /** Asks the machine's daemon to kill the process. */
  stop(actor: Actor, id: string): Promise<BackgroundProcessDto>;
  /** For the owner, those started in conversations the owner sees, running or ended; none for anyone else. */
  inConversations(actor: Actor): Promise<ConversationBackgroundDto[]>;
  /** The last `lines` lines a process wrote, asked of its machine, for the owner. */
  output(actor: Actor, id: string, lines: number): Promise<BackgroundOutputResponse>;
  /** A daemon's `bg:output`. */
  answered(runnerId: string, frame: BackgroundOutputFrame): void;
  /** A daemon's `bg:wake_request`: answers it. */
  wakeRequested(runnerId: string, frame: BackgroundWakeRequestFrame): Promise<void>;
  /** A daemon's `bg:wakes`: says each end once, and answers with those it is done with. */
  endedToWake(runnerId: string, ends: readonly BackgroundWakeDto[]): Promise<void>;
  /** Whether a process the agent started in the conversation will bring it back, as far as the machines last said. */
  bringsBack(): Promise<(agentId: string, conversationId: string) => boolean>;
}

/** What one machine last reported. */
interface Reported {
  readonly processes: readonly BackgroundProcessDto[];
  readonly ended: readonly BackgroundEndedDto[];
  /** When its daemon went away; undefined while it is connected. */
  readonly goneAt?: number;
}

interface Waiting {
  readonly runnerId: string;
  readonly resolve: (output: BackgroundOutput | null) => void;
  readonly reject: (error: Error) => void;
}

export function createBackgroundRegistry({
  db,
  send,
  onChange,
  onEndSaid,
  wakeDepthLimit = DEFAULT_WAKE_DEPTH_LIMIT,
  timeoutMs = 10_000,
  now = Date.now,
}: {
  readonly db: DbPool;
  readonly send: (runnerId: string, frame: ServerFrame) => boolean;
  readonly onChange?: () => void;
  /** An end was written down in a conversation. */
  readonly onEndSaid?: (said: SettledEnd) => void;
  readonly wakeDepthLimit?: number;
  readonly timeoutMs?: number;
  readonly now?: () => number;
}): BackgroundRegistry {
  const byRunner = new Map<string, Reported>();
  const waiting = new Map<string, Waiting>();

  /** The machines heard of in the last day: one gone longer has nothing left to say of what ran there. */
  const recent = (): [string, Reported][] => {
    for (const [runnerId, { goneAt }] of byRunner) if (goneAt !== undefined && now() - goneAt > BACKGROUND_ENDED_KEPT_MS) byRunner.delete(runnerId);
    return [...byRunner];
  };
  const connected = (): [string, Reported][] => recent().filter(([, { goneAt }]) => goneAt === undefined);

  const waking = (): WakingProcess[] =>
    recent().flatMap(([runnerId, { processes }]) =>
      processes.flatMap(({ id, run_id: runId, wake }) => (runId === undefined || wake === undefined ? [] : [{ id, runId, runnerId, setSeq: wake.set_seq }])),
    );

  const manageable = async (actor: Actor): Promise<Map<string, string>> => {
    if (!isOwner(actor)) throw new ForbiddenError("Agents manage their own background processes with pier bg. To have another agent's stopped, ask that agent or the owner.");
    const rows = await db.select({ id: runners.id, name: runners.name }).from(runners);
    return new Map(rows.map((row) => [row.id, row.name]));
  };

  return {
    reported(runnerId, processes, ended = []) {
      byRunner.set(runnerId, { processes, ended });
      onChange?.();
    },
    disconnected(runnerId) {
      for (const asked of waiting.values()) {
        if (asked.runnerId === runnerId) asked.reject(new RunnerUnavailableError("The daemon disconnected before it answered."));
      }
      const last = byRunner.get(runnerId);
      if (last === undefined || last.goneAt !== undefined) return;
      byRunner.set(runnerId, { ...last, goneAt: now() });
      onChange?.();
    },
    async list(actor) {
      const names = await manageable(actor);
      return {
        processes: connected().flatMap(([runnerId, { processes }]) => {
          const runnerName = names.get(runnerId);
          return runnerName === undefined ? [] : processes.map((entry) => ({ ...entry, runner_id: runnerId, runner_name: runnerName }));
        }),
      };
    },
    async stop(actor, id) {
      const names = await manageable(actor);
      for (const [runnerId, { processes }] of connected()) {
        const found = processes.find((entry) => entry.id === id);
        if (found !== undefined && names.has(runnerId) && send(runnerId, { type: "bg:stop", id })) return found;
      }
      throw new BackgroundNotFoundError(id);
    },
    async inConversations(actor) {
      if (!isOwner(actor)) return [];
      const started = recent().flatMap(([runnerId, { processes, ended, goneAt }]) =>
        [...processes.map((entry) => ({ ...entry, end: null })), ...ended.map((entry) => ({ ...entry, end: endOf(entry) }))].flatMap((entry) =>
          entry.run_id === undefined ? [] : [{ ...entry, run_id: entry.run_id, runnerId, online: goneAt === undefined }],
        ),
      );
      if (started.length === 0) return [];
      const rows = await db
        .select({
          runId: runs.id, runnerId: runs.runnerId, handle: actors.handle, runnerName: runners.name,
          conversationId: conversations.id, kind: conversations.kind, parentMessageId: conversations.parentMessageId,
          target: targetFor(actor.id), homeId: root.id, homeKind: root.kind, taskTitle: tasks.title,
        })
        .from(runs)
        .innerJoin(actors, eq(actors.id, runs.agentId))
        .innerJoin(runners, eq(runners.id, runs.runnerId))
        .innerJoin(conversations, eq(conversations.id, runs.targetConversationId))
        .innerJoin(root, isRootOfConversation)
        .leftJoin(tasks, eq(tasks.workroomConversationId, conversations.id))
        .where(and(inArray(runs.id, [...new Set(started.map((entry) => entry.run_id))]), visibleTo(actor.id)));
      const byRun = new Map(rows.map((row) => [row.runId, row]));
      const awaited = await awaitedEnds(db, waking());
      const fromThreads = await tasksFromThreads(db, actor.id, new Map(rows.flatMap((row) =>
        row.kind === "thread" && row.parentMessageId !== null ? [[row.parentMessageId, row.conversationId]] : [],
      )));
      return started.flatMap(({ id, name, run_id, started_at, end, runnerId, online }) => {
        const run = byRun.get(run_id);
        // A machine speaks only for its own Runs.
        if (run?.runnerId !== runnerId) return [];
        const origin: BackgroundOrigin = {
          target: run.target,
          home_id: run.homeKind === "task" || run.homeKind === "doc" ? null : run.homeId,
          tasks: run.taskTitle === null ? fromThreads.get(run.conversationId) ?? [] : [{ ref: run.target, title: run.taskTitle }],
        };
        return [{ id, name, agent_handle: run.handle, runner_name: run.runnerName, conversation_id: run.conversationId, origin, started_at, end, online, awaited: awaited.has(id) }];
      });
    },
    async output(actor, id, lines) {
      if (!isOwner(actor)) throw new ForbiddenError("Only the owner reads a background process's output here: it may hold a secret. Your own processes' logs are files on your machine (pier bg list).");
      const found = recent().flatMap(([runnerId, { processes, ended, goneAt }]) => {
        const running = processes.find((entry) => entry.id === id);
        const entry = running ?? ended.find((other) => other.id === id);
        return entry === undefined ? [] : [{ runnerId, entry, goneAt, logPath: running?.log_path ?? null }];
      })[0];
      // A daemon that names no Run is older than the question, and would leave it unanswered.
      if (found?.entry.run_id === undefined) throw new BackgroundNotFoundError(id);
      const { runnerId, goneAt, logPath } = found;
      const notConnected = new RunnerUnavailableError("The computer that keeps this output is not connected.");
      if (goneAt !== undefined) throw notConnected;

      const requestId = randomUUID();
      const answer = new Promise<BackgroundOutput | null>((resolve, reject) => waiting.set(requestId, { runnerId, resolve, reject }));
      const timer = setTimeout(() => waiting.get(requestId)?.reject(new RunnerUnavailableError("The computer that keeps this output did not answer in time.")), timeoutMs);
      try {
        if (!send(runnerId, { type: "bg:output_request", request_id: requestId, id, lines })) throw notConnected;
        const output = await answer;
        if (output === null) throw new BackgroundNotFoundError(id);
        return { ...output, log_path: logPath };
      } finally {
        clearTimeout(timer);
        waiting.delete(requestId);
      }
    },
    answered(runnerId, frame) {
      const asked = waiting.get(frame.request_id);
      // Only the machine that was asked answers for it.
      if (asked?.runnerId === runnerId) asked.resolve(frame.output);
    },
    async wakeRequested(runnerId, { request_id: requestId, run_id: runId }) {
      const answer = await db.transaction((tx) => grantWake(tx, runnerId, runId, wakeDepthLimit)).then(
        (grant) => ({ grant, refused: null }),
        (error: unknown) => {
          if (error instanceof ApiError) return { grant: null, refused: error.message };
          console.error(`Granting Run ${runId} a wake by a background process failed:`, error);
          return { grant: null, refused: "No wake was set: the server could not look at where this Run works. Try again." };
        },
      );
      send(runnerId, { type: "bg:wake_answer", request_id: requestId, ...answer });
    },
    async endedToWake(runnerId, ends) {
      const taken: string[] = [];
      for (const end of ends) {
        try {
          const said = await db.transaction((tx) => settleEnd(tx, runnerId, end, wakeDepthLimit));
          taken.push(end.id);
          if (said !== undefined) onEndSaid?.(said);
        } catch (error) {
          console.error(`Saying how background process ${end.id} ended failed; its daemon sends it again:`, error);
        }
      }
      if (taken.length > 0) send(runnerId, { type: "bg:wakes_taken", ids: taken });
    },
    async bringsBack() {
      const awaited = [...(await awaitedEnds(db, waking())).values()];
      return (agentId, conversationId) => awaited.some((each) => each.agentId === agentId && each.conversationId === conversationId);
    },
  };
}

const endOf = ({ outcome, exit_code, signal, ended_at }: BackgroundEndedDto): BackgroundEnd => ({ outcome, exit_code, signal, ended_at });

/**
 * Like Links' made_from edge, the root post and any reply count. The threads above are visible to the reader.
 * Check the workrooms separately and read only names, in one batch, including Tasks past the Board's closed page.
 */
async function tasksFromThreads(db: DbPool, actorId: string, threadByPost: ReadonlyMap<string, string>) {
  const found = new Map<string, BackgroundOrigin["tasks"][number][]>();
  if (threadByPost.size === 0) return found;
  const rows = await db
    .select({ post: messages.id, room: messages.conversationId, number: tasks.taskNumber, title: tasks.title })
    .from(tasks)
    .innerJoin(messages, eq(messages.id, tasks.originMessageId))
    .innerJoin(conversations, eq(conversations.id, tasks.workroomConversationId))
    .innerJoin(root, isRootOfConversation)
    .where(and(
      or(inArray(messages.id, [...threadByPost.keys()]), inArray(messages.conversationId, [...threadByPost.values()])),
      visibleTo(actorId),
    ))
    .orderBy(tasks.taskNumber);
  for (const row of rows) {
    const thread = threadByPost.get(row.post) ?? row.room;
    const list = found.get(thread) ?? [];
    list.push({ ref: taskRef(row.number), title: row.title });
    found.set(thread, list);
  }
  return found;
}
