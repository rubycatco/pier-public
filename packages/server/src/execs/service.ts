/**
 * `pier exec` on the server (D-385 §7): an agent's session calls in up to three models at once to look at something, and is
 * woken once when they have reported.
 *
 * A call is one panel of kind `exec` with a row for each model. In order: who calls and from where, whom the names stand for
 * that the channel's guide gives (guideExecutors.ts), which stays as it was found then, which computer
 * (placement.ts), what they are given (materials.ts), which commit, asked of that computer's daemon; and only then the call
 * is recorded, with a line where it was made, and the models are started. What they are given is picked and weighed twice:
 * first so that nothing is asked of a computer for a call that is refused, and again as the call is recorded, since a list,
 * a Task or a channel may have changed while the computer looked. A model whose list changes even after that is not started.
 * Until it is recorded nothing has happened: any refusal says that nobody was called. How it ends is in settleExec.ts, and how an answer is recorded in
 * panels/settlePanel.ts, as every other panel's is.
 *
 * It hops as `pier bg --wake` does: refused at the limit when it is made, and a person who speaks there meanwhile starts the
 * hops over. The agent that called can call it all off by the number of its line; an owner can stop one model on the Runs page.
 */

import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";

import { and, asc, eq, isNotNull, or, sql } from "drizzle-orm";

import {
  EXEC_FEATURE,
  EXEC_LIMITS,
  executorCalled,
  MATERIAL_REQUEST_TIMEOUT_MS,
  TASK_REPO_LABEL,
  type ExecCallDto,
  type ExecCodeDto,
  type ExecCodeFrame,
  type ExecCodeRequestFrame,
  type ExecNamesResponse,
  type ExecRequestBody,
  type ExecResponse,
  type ExecStartFrame,
  type ExecStopResponse,
  type ExecSubjectDto,
  type PanelAnswerFrame,
  type RunnerModelsFrame,
  type ServerFrame,
} from "@pier/shared/protocol";

import type { Actor } from "../auth/tokens.ts";
import { findConversation } from "../conversations/access.ts";
import type { DbPool, DbTx } from "../db/client.ts";
import { actors, attachments, messages, panelRuns, panels, runners, runs, tasks } from "../db/schema.ts";
import { ForbiddenError, InvalidRequestError, RunnerUnavailableError } from "../errors.ts";
import { isUuid } from "../ids.ts";
import { appendMessage } from "../messages/appendMessage.ts";
import type { StoppedPanelRun } from "../panels/settlePanel.ts";
import { resolve } from "../refs/refs.ts";
import { holdRunLive } from "../runs/liveRun.ts";
import { CURRENT_PRICE_VERSION } from "../usage/prices.ts";
import { holdReturningRun, lockPlaceToReturnTo } from "../wakes/wakes.ts";
import { calledByName, executorsNamedAt, type Called, type NamedThere } from "./guideExecutors.ts";
import { gather, type CalledFrom } from "./materials.ts";
import { distinctOrigins, originsOf, whyNotFor } from "./origins.ts";
import { chooseComputer, chosenStill, execsAtWork, listedIn, modelsKnown, namesNow, noRoom, wantedCode, type CallToPlace, type Chosen, type ChosenModel, type ExecEnvironment, type Listed } from "./placement.ts";
import { composePrompt } from "./prompt.ts";

const NOBODY = "Nobody was called.";
/** How much of what was asked the line of a call shows. */
const ASK_IN_LINE = 300;

export interface Execs {
  names(actor: Actor): Promise<ExecNamesResponse>;
  call(actor: Actor, body: ExecRequestBody): Promise<ExecResponse>;
  stop(actor: Actor, line: string): Promise<ExecStopResponse>;
  /** An owner stopped one model (panels/panelView.ts): it hands over what it wrote, or is ended without. */
  stopOne(run: { readonly id: string; readonly runnerId: string | null }): Promise<void>;
  /** The picture, when that model is at work on that computer and was given it; undefined else. */
  pictureFor(runnerId: string, panelRunId: string, pictureId: string): Promise<{ readonly storageKey: string; readonly mime: string } | undefined>;
  codeAnswered(runnerId: string, frame: ExecCodeFrame): void;
  ready(runnerId: string, features: readonly string[] | undefined): Promise<void>;
  /** What the runtimes there offer, and what the owner lists for each: counts from this moment, whenever it is stored. */
  offered(runnerId: string, frame: RunnerModelsFrame): void;
  disconnected(runnerId: string): void;
  close(): void;
}

export interface CreateExecsOptions extends Omit<ExecEnvironment, "supportsExecs" | "listedOn"> {
  readonly db: DbPool;
  readonly send: (runnerId: string, frame: ServerFrame) => boolean;
  /** Turned off by the owner, as the dispatcher knows it at this moment. */
  readonly runtimeEnabled: (runnerId: string, runtime: string) => boolean;
  /** Records an answer and settles the call when it was the last (panels/service.ts). */
  readonly answered: (runnerId: string, frame: PanelAnswerFrame) => Promise<void>;
  readonly wakeDepthLimit: number;
  readonly now?: (() => Date) | undefined;
  readonly stopGraceMs?: number | undefined;
  readonly onRunsChanged?: (() => void) | undefined;
  readonly onConversationUpdated?: ((conversationId: string) => void) | undefined;
}

interface WaitingCode {
  readonly runnerId: string;
  readonly resolve: (frame: ExecCodeFrame) => void;
  readonly reject: (error: Error) => void;
}

/** Whom a call is for, and what the guide names where it is made from. */
interface Wanted extends Called {
  readonly there: NamedThere | undefined;
}

/** What is known of a call before it is recorded. What the models are given is not kept: it is gathered again. */
interface Prepared {
  readonly place: CallToPlace;
  readonly chosen: Chosen;
  readonly code?: ExecCodeDto | undefined;
  /** Where the repository is on that computer. */
  readonly repoPath?: string | undefined;
  readonly changedFiles?: readonly string[] | undefined;
}

/** The conversation a call is made from: where its session works, when others can follow what is said there. */
async function calledFrom(tx: DbTx, actor: Actor, conversationId: string): Promise<CalledFrom> {
  const conversation = await findConversation(tx, actor.id, { type: "id", id: conversationId });
  const origin = (await originsOf(tx, [conversationId])).get(conversationId);
  const kind = conversation?.kind;
  if (conversation === undefined || origin === undefined || (kind !== "thread" && kind !== "task" && kind !== "doc") || origin.homeKind === "dm") {
    throw new InvalidRequestError(`${NOBODY} Their reports come back where your session is, which has to be a thread, a Task or a Doc: call them in a thread of the channel, or make a Task for it.`);
  }
  return { conversationId, kind, target: conversation.target, origin };
}

/** Refuses the call when one of them may not see where it is made from, or the code that is really there. The daemon refuses the code too. */
function refuseUnlisted(models: readonly ChosenModel[], listed: Chosen["listed"], from: CalledFrom, code: ExecCodeDto | undefined): void {
  for (const { runtime } of models) {
    const [here, there] = [from.origin, ...(code === undefined ? [] : [{ code: code.repo }])].map((origin) => whyNotFor(runtime, origin, listed[runtime] ?? []));
    if (here !== undefined) throw new InvalidRequestError(`${NOBODY} ${here}, and the call is made from there.`);
    if (there !== undefined) throw new InvalidRequestError(`${NOBODY} ${there}, which is what they were to look at.`);
  }
}

/** The call its agent made there with that key before. */
async function earlierWith(tx: DbPool | DbTx, actor: Actor, conversationId: string, key: string | undefined): Promise<string | undefined> {
  if (key === undefined) return undefined;
  const [panel] = await tx.select({ id: panels.id }).from(panels).where(and(eq(panels.requestedBy, actor.id), eq(panels.conversationId, conversationId), eq(panels.idempotencyKey, key)));
  return panel?.id;
}

export function createExecs(options: CreateExecsOptions): Execs {
  const { db, send } = options;
  const now = options.now ?? (() => new Date());
  const stopGraceMs = options.stopGraceMs ?? EXEC_LIMITS.stopGraceMs;
  const capable = new Set<string>();
  /** Of each computer's connection as it is now: a new one says it again (daemon/src/runtimeModels.ts). */
  const lists = new Map<string, Listed>();
  const waiting = new Map<string, WaitingCode>();
  const graces = new Map<string, NodeJS.Timeout>();
  const env: ExecEnvironment = {
    isRunnerOnline: options.isRunnerOnline,
    acceptsWork: options.acceptsWork,
    accountOn: options.accountOn,
    supportsExecs: (runnerId) => capable.has(runnerId),
    listedOn: (runnerId) => lists.get(runnerId),
  };

  /** Which commit they are to look at. The daemon looks what repository is really there, whatever the Task calls it. */
  async function askCode(runnerId: string, request: Omit<ExecCodeRequestFrame, "type" | "request_id">): Promise<ExecCodeFrame> {
    const requestId = randomUUID();
    const answer = new Promise<ExecCodeFrame>((resolveIt, reject) => waiting.set(requestId, { runnerId, resolve: resolveIt, reject }));
    const timer = setTimeout(() => waiting.get(requestId)?.reject(new RunnerUnavailableError(`${NOBODY} The computer with the code did not answer in time.`)), MATERIAL_REQUEST_TIMEOUT_MS);
    timer.unref();
    try {
      if (!send(runnerId, { type: "exec:code_request", request_id: requestId, ...request })) throw new RunnerUnavailableError(`${NOBODY} The computer with the code is not connected.`);
      return await answer;
    } finally {
      clearTimeout(timer);
      waiting.delete(requestId);
    }
  }

  async function prepare(actor: Actor, from: CalledFrom, body: ExecRequestBody, { names, named, there }: Wanted): Promise<Prepared> {
    const [task] = from.kind === "task" ? await db.select({ id: tasks.id, labels: tasks.labels }).from(tasks).where(eq(tasks.workroomConversationId, from.conversationId)) : [];
    const [caller] = await db.select({ defaultRunnerId: actors.defaultRunnerId, claudeAccounts: actors.claudeAccounts }).from(actors).where(eq(actors.id, actor.id));
    const wanted = await wantedCode(db, {
      task: task === undefined ? undefined : { id: task.id, repo: task.labels[TASK_REPO_LABEL] },
      repo: body.repo,
      pinned: body.commit !== undefined || body.pr !== undefined,
    });
    const place: CallToPlace = { names, named, there, caller: { defaultRunnerId: caller?.defaultRunnerId ?? null, claudeAccounts: caller?.claudeAccounts ?? null }, from: from.origin, code: wanted };
    const chosen = await chooseComputer(db, env, place);
    const gathered = await db.transaction((tx) => gather(tx, { actor, from, called: chosen.models, listed: chosen.listed, ask: body.ask, with: body.with ?? [], follow: body.follow, by: named }));
    if (chosen.repo === undefined) return { place, chosen };

    const prior = gathered.follows?.code;
    const found = await askCode(chosen.computer.id, {
      runtimes: [...new Set(chosen.models.map(({ runtime }) => runtime))],
      repo: chosen.repo,
      ...(chosen.worktreePath === undefined ? {} : { worktree_path: chosen.worktreePath }),
      ...(body.commit === undefined ? {} : { commit: body.commit }),
      ...(body.pr === undefined ? {} : { pr: body.pr }),
      ...(prior === undefined ? {} : { prior_commit: prior.commit }),
    });
    if (found.outcome !== "ok" || found.repo_key === undefined || found.repo_path === undefined || found.commit === undefined) {
      throw new InvalidRequestError(`${NOBODY} ${found.reason ?? `The code of ${wanted?.name ?? "that repository"} could not be read on ${chosen.computer.name}.`}`);
    }
    // The commit of another repository says nothing here, should there be one of that name.
    const priorCommit = prior !== undefined && prior.repo === found.repo_key && found.prior_found === true ? prior.commit : undefined;
    return {
      place,
      chosen,
      code: {
        repo: found.repo_key,
        commit: found.commit,
        ...(priorCommit === undefined ? {} : { prior_commit: priorCommit }),
        ...(body.pr === undefined ? {} : { pr_number: body.pr }),
        // Only of the worktree whose last commit they look at.
        ...(chosen.worktreePath === undefined || (found.uncommitted ?? 0) === 0 ? {} : { uncommitted: found.uncommitted }),
      },
      repoPath: found.repo_path,
      changedFiles: priorCommit === undefined ? undefined : found.changed_files,
    };
  }

  /** Records the call with its line, and what each model is to be sent. */
  function record(actor: Actor, runId: string, conversationId: string, body: ExecRequestBody, { place: { named }, chosen, code, repoPath, changedFiles }: Prepared, models: readonly ChosenModel[]) {
    return db.transaction(async (tx) => {
      const { run } = await holdReturningRun(tx, runId, options.wakeDepthLimit, NOBODY);
      if (run.targetConversationId !== conversationId) throw new InvalidRequestError(`${NOBODY} Your session moved to another conversation meanwhile. Call again.`);
      const from = await calledFrom(tx, actor, conversationId);
      const listed = env.listedOn(chosen.computer.id) ?? {};
      refuseUnlisted(models, listed, from, code);
      const gathered = await gather(tx, { actor, from, called: models, listed, ask: body.ask, with: body.with ?? [], follow: body.follow, by: named });
      // One after the other, so that two are not both made with one key, nor both take a computer's last place.
      await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended('execs', 0))`);
      const replayed = await earlierWith(tx, actor, from.conversationId, body.idempotency_key);
      if (replayed !== undefined) return { panelId: replayed, started: undefined };
      const full = noRoom((await execsAtWork(tx, [chosen.computer.id])).get(chosen.computer.id) ?? 0, models.length);
      if (full !== undefined) throw new RunnerUnavailableError(`${NOBODY} ${chosen.computer.name}: ${full}.`);

      await lockPlaceToReturnTo(tx, actor.id, from.conversationId);
      const subject: ExecSubjectDto = {
        kind: "exec",
        ask: body.ask,
        ...(code === undefined ? {} : { code }),
        materials: gathered.pieces.filter((piece) => piece.as !== "talk").map(({ ref, version, cut }) => ({ ref, ...(version === undefined ? {} : { version }), ...(cut === true ? { cut } : {}) })),
        not_given: gathered.notGiven.map(({ kept: _kept, ...each }) => each),
        ...(gathered.pictures.length === 0 ? {} : { pictures: gathered.pictures }),
        ...(gathered.follows === undefined ? {} : { follows: gathered.follows.ref }),
        ...(named === undefined ? {} : { named }),
        // The report tells of the code as well: whoever may not see that is not given the report later.
        origins: distinctOrigins([...gathered.origins, ...(code === undefined ? [] : [{ code: code.repo }])]),
        ...(gathered.guide === undefined ? {} : { guide: gathered.guide }),
      };
      const at = now();
      const wakeDepth = run.wakeDepth + 1;
      const line = await appendMessage(tx, {
        conversationId: from.conversationId,
        senderId: actor.id,
        kind: "event",
        content: lineFor(body, models.map(({ name }) => executorCalled(name, named)), code),
        metadata: {},
        wakeDepth,
        countsUnread: false,
        breaksFreshness: false,
      });
      const [panel] = await tx
        .insert(panels)
        .values({
          kind: "exec",
          conversationId: from.conversationId,
          requestedBy: actor.id,
          idempotencyKey: body.idempotency_key ?? null,
          wakeDepth,
          subjectKind: "exec",
          subject,
          sourceMessageId: line.id,
          repoKey: code?.repo ?? null,
          repoPath: repoPath ?? null,
          headCommit: code?.commit ?? null,
          prNumber: body.pr ?? null,
          createdAt: at,
          deadlineAt: new Date(at.getTime() + EXEC_LIMITS.runMs + EXEC_LIMITS.settleGraceMs),
        })
        .returning({ id: panels.id });
      if (panel === undefined) throw new Error("INSERT ... RETURNING produced no row");
      const rows = await tx
        .insert(panelRuns)
        .values(models.map((model, ordinal) => ({ panelId: panel.id, runnerId: chosen.computer.id, ordinal, runtime: model.runtime, name: model.name, model: model.model, credentialKey: model.credentialKey, priceVersion: CURRENT_PRICE_VERSION, status: "running" as const, startedAt: at })))
        .returning({ id: panelRuns.id, ordinal: panelRuns.ordinal });
      const frames = rows.map(({ id, ordinal }): ExecStartFrame => {
        const model = models[ordinal]!;
        return {
          type: "exec:start",
          panel_run_id: id,
          panel_id: panel.id,
          runtime: model.runtime,
          model: model.model,
          ...(model.effort === null ? {} : { effort: model.effort }),
          ...(model.account === undefined ? {} : { claude_account: model.account }),
          ...composePrompt({ name: model.name, ask: body.ask, from: from.target, gathered, named, code, changedFiles }),
          ...(code === undefined || repoPath === undefined ? {} : { code: { repo_path: repoPath, repo_key: code.repo, commit: code.commit, ...(code.prior_commit === undefined ? {} : { prior_commit: code.prior_commit }) } }),
          timeout_ms: EXEC_LIMITS.runMs,
        };
      });
      return { panelId: panel.id, started: { frames, listed } };
    });
  }

  /** A call as the agent that made it is told. */
  async function shown(actor: Actor, panelId: string): Promise<ExecCallDto> {
    const [panel] = await db
      .select({ subject: panels.subject, conversationId: panels.conversationId, deadlineAt: panels.deadlineAt, seq: messages.convSeq })
      .from(panels)
      .leftJoin(messages, eq(messages.id, panels.sourceMessageId))
      .where(eq(panels.id, panelId));
    const ran = await db
      .select({ name: panelRuns.name, runtime: panelRuns.runtime, computer: runners.name })
      .from(panelRuns)
      .leftJoin(runners, eq(runners.id, panelRuns.runnerId))
      .where(eq(panelRuns.panelId, panelId))
      .orderBy(asc(panelRuns.ordinal));
    const conversation = panel === undefined ? undefined : await findConversation(db, actor.id, { type: "id", id: panel.conversationId });
    if (panel?.subject.kind !== "exec" || conversation === undefined) throw new Error("A call just made is missing");
    return {
      id: panelId,
      line: `${conversation.target}:${panel.seq ?? ""}`,
      names: ran.map(({ name, runtime }) => name ?? runtime),
      ...(panel.subject.named === undefined ? {} : { named: panel.subject.named }),
      computer: ran[0]?.computer ?? "",
      ...(panel.subject.code === undefined ? {} : { code: panel.subject.code }),
      not_given: panel.subject.not_given,
      deadline_at: panel.deadlineAt.toISOString(),
    };
  }

  const failed = (runnerId: string, panelRunId: string, reason: string) =>
    options.answered(runnerId, { type: "panel:answer", panel_run_id: panelRunId, outcome: "failed", reason, ended_at: now().toISOString() });

  /** Starts a model, unless the computer, or its owner, does not let it any more since what it is given was weighed by `listed`: then why. */
  function startOn(computerId: string, frame: ExecStartFrame, listed: Listed): ((computer: string) => string) | undefined {
    if (!options.runtimeEnabled(computerId, frame.runtime)) return (computer) => `${frame.runtime} was turned off on ${computer}`;
    if (!options.acceptsWork(computerId)) return (computer) => `${computer} was paused`;
    const [then, asItIs] = [listed, env.listedOn(computerId) ?? {}].map((each) => each[frame.runtime] ?? []);
    if (!isDeepStrictEqual(then, asItIs)) return (computer) => `what ${frame.runtime} may be given on ${computer} changed`;
    return send(computerId, frame) ? undefined : (computer) => `${computer} went away`;
  }

  /** Tells the daemon to stop one, and ends it here when it has not handed over by then. */
  async function stopAndCollect({ runnerId, panelRunId }: StoppedPanelRun): Promise<void> {
    const end = (): Promise<void> => options.answered(runnerId, { type: "panel:answer", panel_run_id: panelRunId, outcome: "aborted", ended_at: now().toISOString() });
    if (!send(runnerId, { type: "panel:stop", panel_run_id: panelRunId, reason: "requested" })) return end();
    clearTimeout(graces.get(panelRunId));
    const timer = setTimeout(() => {
      graces.delete(panelRunId);
      end().catch((error: unknown) => console.error(`Ending the stopped model run ${panelRunId} failed:`, error));
    }, stopGraceMs);
    timer.unref();
    graces.set(panelRunId, timer);
  }

  return {
    async names(actor) {
      const names = await namesNow(db, env);
      const runId = actor.run?.id;
      const there = runId === undefined ? undefined : await db.transaction(async (tx) => {
        const [run] = await tx.select({ at: runs.targetConversationId }).from(runs).where(eq(runs.id, runId));
        return run?.at == null ? undefined : executorsNamedAt(tx, actor.id, run.at);
      });
      if (there === undefined || there.executors.length + there.problems.length === 0) return { names };
      const executors = there.executors.map((executor) => ({ ...executor, computers: names.find(({ name }) => name === executor.model)?.computers ?? [] }));
      return { names, guide: { doc: there.guide.doc, executors, problems: there.problems.map(({ text }) => text) } };
    },

    async call(actor, body) {
      const runId = actor.run?.id;
      if (actor.kind !== "agent" || runId === undefined) throw new ForbiddenError(`${NOBODY} Only an agent calls executors, from inside its session.`);
      const { from, replayed, there } = await db.transaction(async (tx) => {
        const { run } = await holdReturningRun(tx, runId, options.wakeDepthLimit, NOBODY);
        const conversationId = run.targetConversationId;
        return { from: await calledFrom(tx, actor, conversationId), replayed: await earlierWith(tx, actor, conversationId, body.idempotency_key), there: await executorsNamedAt(tx, actor.id, conversationId) };
      });
      // Before the names are looked at: the guide may give them to others by now, or to nobody.
      if (replayed !== undefined) return { exec: await shown(actor, replayed), replayed: true };

      const known = await modelsKnown(db);
      const prepared = await prepare(actor, from, body, { ...calledByName(body.names, there, (name) => known.has(name)), there });
      const { id: computerId, name: computer } = prepared.chosen.computer;
      const models = await chosenStill(db, env, prepared.place, computerId);
      if (typeof models === "string") throw new RunnerUnavailableError(`${NOBODY} ${computer}: ${models}.`);
      const { panelId, started } = await record(actor, runId, from.conversationId, body, prepared, models);
      if (started === undefined) return { exec: await shown(actor, panelId), replayed: true };

      // At once: whoever stops the call from now on tells the computer after this.
      const notBegun = started.frames.flatMap((frame) => {
        const why = startOn(computerId, frame, started.listed);
        return why === undefined ? [] : [{ id: frame.panel_run_id, reason: `${why(computer)} before it began.` }];
      });
      options.onConversationUpdated?.(from.conversationId);
      options.onRunsChanged?.();
      const exec = await shown(actor, panelId);
      // oxlint-disable-next-line no-await-in-loop -- at most three.
      for (const { id, reason } of notBegun) await failed(computerId, id, reason);
      return { exec };
    },

    async stop(actor, asked) {
      const stoppedAt = now();
      const stopped = await db.transaction(async (tx) => {
        const { conversation, message, ref } = await resolve(tx, actor, asked);
        // Task, Run, panel, conversation, as whatever else touches them.
        await tx.select({ id: tasks.id }).from(tasks).where(eq(tasks.workroomConversationId, conversation.id)).for("share");
        const run = actor.run === undefined ? undefined : await holdRunLive(tx, actor.run.id);
        const [panel] =
          message === undefined
            ? []
            : await tx
                .select({ id: panels.id, status: panels.status, requestedBy: panels.requestedBy })
                .from(panels)
                .where(and(eq(panels.kind, "exec"), eq(panels.conversationId, conversation.id), or(eq(panels.sourceMessageId, message.id), eq(panels.settledMessageId, message.id))))
                .for("update");
        if (panel === undefined) throw new InvalidRequestError(`${ref} is not the line of a call. pier exec prints it as it calls, such as T-42:17.`);
        if (panel.requestedBy !== actor.id) throw new ForbiddenError(`Only the agent that made the call in ${ref} calls it off. An owner stops one executor on the Runs page.`);
        if (panel.status !== "running") return { ref, conversationId: conversation.id, runs: [] };
        await tx.update(panels).set({ status: "canceled", settledAt: stoppedAt }).where(eq(panels.id, panel.id));
        const atWork = await tx
          .update(panelRuns)
          .set({ status: "aborted", failureReason: "The agent that called called it off.", endedAt: stoppedAt, activitySummary: null })
          .where(and(eq(panelRuns.panelId, panel.id), eq(panelRuns.status, "running")))
          .returning({ id: panelRuns.id, runnerId: panelRuns.runnerId });
        await lockPlaceToReturnTo(tx, actor.id, conversation.id);
        await appendMessage(tx, {
          conversationId: conversation.id,
          senderId: actor.id,
          kind: "event",
          content: `called off the executors it called in ${ref}`,
          metadata: {},
          wakeDepth: (run?.wakeDepth ?? 0) + 1,
          countsUnread: false,
          breaksFreshness: false,
        });
        return { ref, conversationId: conversation.id, runs: atWork };
      });
      if (stopped.runs.length > 0) {
        for (const { id, runnerId } of stopped.runs) if (runnerId !== null) send(runnerId, { type: "panel:stop", panel_run_id: id, reason: "requested" });
        options.onConversationUpdated?.(stopped.conversationId);
        options.onRunsChanged?.();
      }
      return { line: stopped.ref, stopped: stopped.runs.length };
    },

    async stopOne({ id, runnerId }) {
      if (runnerId !== null) await stopAndCollect({ runnerId, panelRunId: id });
    },

    async pictureFor(runnerId, panelRunId, pictureId) {
      if (!isUuid(panelRunId) || !isUuid(pictureId)) return undefined;
      const [run] = await db
        .select({ name: panelRuns.name, subject: panels.subject })
        .from(panelRuns)
        .innerJoin(panels, eq(panels.id, panelRuns.panelId))
        .where(and(eq(panelRuns.id, panelRunId.toLowerCase()), eq(panelRuns.runnerId, runnerId), eq(panelRuns.status, "running"), eq(panels.kind, "exec"), eq(panels.status, "running")));
      const id = pictureId.toLowerCase();
      const listed = run?.subject.kind === "exec" ? run.subject.pictures?.find((picture) => picture.id === id) : undefined;
      if (listed === undefined || (run?.name != null && listed.not_for?.includes(run.name) === true)) return undefined;
      const [file] = await db.select({ storageKey: attachments.storageKey, mime: attachments.mime }).from(attachments).where(eq(attachments.id, id));
      return file;
    },

    codeAnswered(runnerId, frame) {
      const asked = waiting.get(frame.request_id);
      if (asked?.runnerId === runnerId) asked.resolve(frame);
    },

    async ready(runnerId, features) {
      if (features?.includes(EXEC_FEATURE) === true) capable.add(runnerId);
      else capable.delete(runnerId);
      // What an owner stopped while this server or that daemon was away is stopped now. One that ended there meanwhile is told by the daemon.
      const stopping = await db
        .select({ id: panelRuns.id })
        .from(panelRuns)
        .innerJoin(panels, eq(panels.id, panelRuns.panelId))
        .where(and(eq(panelRuns.runnerId, runnerId), eq(panelRuns.status, "running"), eq(panels.kind, "exec"), isNotNull(panelRuns.failureReason)));
      await Promise.all(stopping.map(({ id }) => stopAndCollect({ runnerId, panelRunId: id })));
    },

    offered(runnerId, { runtimes }) {
      lists.set(runnerId, listedIn(runtimes));
    },

    disconnected(runnerId) {
      capable.delete(runnerId);
      lists.delete(runnerId);
      for (const { runnerId: asked, reject } of waiting.values()) if (asked === runnerId) reject(new RunnerUnavailableError(`${NOBODY} The computer with the code went away.`));
    },

    close() {
      for (const timer of graces.values()) clearTimeout(timer);
      graces.clear();
      for (const { reject } of waiting.values()) reject(new RunnerUnavailableError(`${NOBODY} The server is shutting down.`));
    },
  };
}

/** `calls grok-4.7 to look at acme/webapp 789ec63: is the reconnect right?` */
function lineFor({ ask, follow }: ExecRequestBody, names: readonly string[], code: ExecCodeDto | undefined): string {
  const all = names.length === 1 ? names[0] : `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`;
  const first = ask.replaceAll(/\s+/g, " ").trim();
  const where = code === undefined ? "" : ` to look at ${code.repo} ${code.commit.slice(0, 7)}`;
  return `calls ${all}${where}${follow === undefined ? "" : `, following ${follow}`}: ${first.length > ASK_IN_LINE ? `${first.slice(0, ASK_IN_LINE - 1)}…` : first}`;
}
