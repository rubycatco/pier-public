/**
 * What an admin agent asks an owner to approve, for the server to do once approved (docs/DESIGN.md §4.5, item 6;
 * T-129): make an agent, change an agent's model, effort or runner, pause a runner or lift its pause. It rides on a
 * Task's approval: the agent asks with `waiting_action`, the server fixes every value and writes them out as the
 * request's note, and keeps them under `waiting_action` in the metadata of the workroom event that asks, as it keeps
 * the options. An owner approves that event (`waiting_event_id`), and the server does what it holds, in the same
 * transaction as the decision; asked again, it is another event, and approving the old one is refused.
 *
 * This is no boundary between Runs on one machine: it keeps an agent from spending its owner's limits or ending Runs
 * before an owner has seen the values.
 */

import { and, asc, eq, inArray, or } from "drizzle-orm";

import {
  ACTIVE_RUN_STATUSES,
  RUNNER_PAUSE_BY,
  RUNNER_PAUSE_LIMITS,
  TASK_WAITING_ACTION_KINDS,
  type RunnerPauseDto,
  type TaskWaitingActionDto,
  type TaskWaitingActionKind,
  type TaskWaitingActionRequest,
  type TaskWaitingOption,
} from "@pier/shared/protocol";

import { requireAdminAgent, requireOwner } from "../auth/permissions.ts";
import { insertAgent, moveAgent, pickRunner, resolveNewAgent, setAgentModel } from "../admin.ts";
import type { Actor } from "../auth/tokens.ts";
import { channelNamed } from "../conversations/access.ts";
import type { DbPool, DbTx } from "../db/client.ts";
import { actors, conversationMembers, conversations, messages, runners, runs } from "../db/schema.ts";
import { AgentNotFoundError, ForbiddenError, InvalidRequestError, RunnerNotFoundError } from "../errors.ts";
import { liftPause, readPause, setPause, type PauseChange } from "../runs/runnerPause.ts";
import type { EndedRun } from "../runs/runLifecycle.ts";

export const WAITING_ACTION_KEY = "waiting_action";

interface Named {
  readonly id: string;
  readonly name: string;
}

/** What the request holds: every value fixed when it was asked, by id and by the name it had then. */
export type HeldAction =
  | {
      readonly kind: "create_agent";
      readonly handle: string;
      readonly runtime: string;
      readonly model: string | null;
      readonly effort: string | null;
      readonly runner: Named;
      readonly channels: readonly Named[];
    }
  | {
      readonly kind: "update_agent";
      readonly agent: { readonly id: string; readonly handle: string };
      readonly model?: { readonly from: string | null; readonly to: string | null } | undefined;
      readonly effort?: { readonly from: string | null; readonly to: string | null } | undefined;
      readonly runner?: { readonly from: Named | null; readonly to: Named } | undefined;
      /** Its Runs when it was asked: the move ends those between turns, and no others. */
      readonly runs: readonly string[];
    }
  | {
      readonly kind: "pause_runner";
      readonly runner: Named;
      readonly reason: string | null;
      readonly agents: readonly string[];
      readonly runs: readonly string[];
    }
  | {
      readonly kind: "resume_runner";
      readonly runner: Named;
      readonly pause: { readonly id: string; readonly by: RunnerPauseDto["by"]; readonly reason: string; readonly since: string };
    };

/** A request ready to be asked: what it holds, its note, and what tapping approve or decline says. */
export interface PreparedAction {
  readonly held: HeldAction;
  readonly note: string;
  readonly options: readonly TaskWaitingOption[];
}

/** An admin agent's request: what it asks, checked and fixed now. Values that do not stand are refused here. */
export async function prepareAction(tx: DbTx, actor: Actor, asked: TaskWaitingActionRequest): Promise<PreparedAction> {
  requireAdminAgent(actor);
  const held = await hold(tx, actor, asked);
  return { held, note: describe(held, actor.handle), options: [{ text: approveText(held), decision: "approved" }, { text: "Don't", decision: "declined" }] };
}

async function hold(tx: DbTx, actor: Pick<Actor, "id">, asked: TaskWaitingActionRequest): Promise<HeldAction> {
  switch (asked.kind) {
    case "create_agent": {
      if (asked.channels !== undefined) await refuseChannelsUnfit(tx, actor, asked.channels);
      const agent = await resolveNewAgent(tx, asked);
      // `#general` by default, which could be private in a workspace that made it so.
      const fit = agent.channels.filter((channel) => channel.kind === "channel");
      return {
        kind: "create_agent",
        handle: agent.handle,
        runtime: agent.runtime,
        model: agent.model,
        effort: agent.effort,
        runner: agent.runner,
        channels: fit.map(({ id, name }) => ({ id, name })),
      };
    }
    case "update_agent": {
      const handle = asked.handle.replace(/^@/, "");
      const [agent] = await tx
        .select({ id: actors.id, handle: actors.handle, model: actors.model, effort: actors.effort, runnerId: actors.defaultRunnerId, runnerName: runners.name })
        .from(actors)
        .leftJoin(runners, eq(runners.id, actors.defaultRunnerId))
        .where(and(eq(actors.handle, handle), eq(actors.kind, "agent")));
      if (agent === undefined) throw new InvalidRequestError(`No agent is called @${handle}.`);
      const model = asked.model === undefined || asked.model === agent.model ? undefined : { from: agent.model, to: asked.model };
      const effort = asked.effort === undefined || asked.effort === agent.effort ? undefined : { from: agent.effort, to: asked.effort };
      const to = asked.runner === undefined ? undefined : await pickRunner(tx, asked.runner);
      if (to !== undefined && to.id === agent.runnerId) throw new InvalidRequestError(`@${handle} is on runner ${to.name} already.`);
      const runner = to === undefined ? undefined : { from: agent.runnerId === null ? null : { id: agent.runnerId, name: agent.runnerName ?? "" }, to };
      if (model === undefined && effort === undefined && runner === undefined) {
        throw new InvalidRequestError(`@${handle} has that model, effort and runner already: there is nothing to change.`);
      }
      const live = runner === undefined ? [] : await liveRuns(tx, eq(runs.agentId, agent.id));
      return { kind: "update_agent", agent: { id: agent.id, handle: agent.handle }, model, effort, runner, runs: live };
    }
    case "pause_runner": {
      const runner = await pickRunner(tx, asked.runner);
      const held = await readPause(tx, runner.id);
      if (held !== undefined && held !== null) {
        throw new InvalidRequestError(`Runner ${runner.name} is paused already (by ${held.by}, since ${held.since}${held.reason === "" ? "" : `: ${held.reason}`}).`);
      }
      const agents = await tx.select({ handle: actors.handle }).from(actors).where(eq(actors.defaultRunnerId, runner.id)).orderBy(asc(actors.handle));
      return {
        kind: "pause_runner",
        runner,
        reason: asked.reason ?? null,
        agents: agents.map((agent) => agent.handle),
        runs: await liveRuns(tx, eq(runs.runnerId, runner.id)),
      };
    }
    case "resume_runner": {
      const runner = await pickRunner(tx, asked.runner);
      const pause = await readPause(tx, runner.id);
      if (pause === undefined || pause === null) throw new InvalidRequestError(`Runner ${runner.name} is not paused.`);
      return { kind: "resume_runner", runner, pause: { id: pause.id, by: pause.by, reason: pause.reason, since: pause.since } };
    }
  }
}

/**
 * A new agent goes only into public channels through a request: its note, which the Task's audience and where the
 * Task came from may read, names them. A private channel it can see, the admin agent adds it to afterwards itself; one
 * it cannot see is answered as one that does not exist.
 */
async function refuseChannelsUnfit(tx: DbTx, actor: Pick<Actor, "id">, names: readonly string[]): Promise<void> {
  const bare = [...new Set(names.map((name) => name.replace(/^#/, "")))];
  const missing: string[] = [];
  const privateSeen: string[] = [];
  for (const name of bare) {
    const [channel] = await tx.select({ id: conversations.id, kind: conversations.kind }).from(conversations).where(channelNamed(name));
    if (channel?.kind === "channel") continue;
    const member =
      channel === undefined
        ? undefined
        : (await tx
            .select({ id: conversationMembers.actorId })
            .from(conversationMembers)
            .where(and(eq(conversationMembers.conversationId, channel.id), eq(conversationMembers.actorId, actor.id))))[0];
    if (member === undefined) missing.push(name);
    else privateSeen.push(name);
  }
  if (missing.length > 0) throw new InvalidRequestError(`No channel named ${missing.map((name) => `#${name}`).join(", ")}.`);
  if (privateSeen.length > 0) {
    throw new InvalidRequestError(
      `${privateSeen.map((name) => `#${name}`).join(", ")} ${privateSeen.length === 1 ? "is" : "are"} private: ask only for public channels, and once the agent is made add it yourself with pier channels add.`,
    );
  }
}

async function liveRuns(tx: DbTx, whose: ReturnType<typeof eq>): Promise<string[]> {
  const rows = await tx
    .select({ id: runs.id })
    .from(runs)
    .where(and(whose, inArray(runs.status, ACTIVE_RUN_STATUSES)))
    .orderBy(asc(runs.id));
  return rows.map((row) => row.id);
}

const shown = (value: string | null): string => value ?? "the runtime's default";
const listed = (items: readonly string[], none: string): string => (items.length === 0 ? none : items.join(", "));

function approveText(held: HeldAction): string {
  switch (held.kind) {
    case "create_agent":
      return `Create @${held.handle}`;
    case "update_agent":
      return held.runner === undefined ? `Change @${held.agent.handle}` : `Move @${held.agent.handle}`;
    case "pause_runner":
      return `Pause ${held.runner.name}`;
    case "resume_runner":
      return `Resume ${held.runner.name}`;
  }
}

/** The request's note: every value it holds, as an owner is to see them before approving. */
export function describe(held: HeldAction, askedBy: string): string {
  switch (held.kind) {
    case "create_agent":
      return [
        `Create agent @${held.handle}:`,
        `- runtime: ${held.runtime}`,
        `- model: ${shown(held.model)}`,
        `- effort: ${shown(held.effort)}`,
        `- runner: ${held.runner.name}`,
        `- channels: ${listed(held.channels.map((channel) => `#${channel.name}`), "none")}`,
      ].join("\n");
    case "update_agent": {
      const lines = [`Change agent @${held.agent.handle}:`];
      if (held.model !== undefined) lines.push(`- model: ${shown(held.model.from)} → ${shown(held.model.to)}`);
      if (held.effort !== undefined) lines.push(`- effort: ${shown(held.effort.from)} → ${shown(held.effort.to)}`);
      if (held.runner !== undefined) {
        lines.push(`- runner: ${held.runner.from?.name ?? "none"} → ${held.runner.to.name}`);
        lines.push(
          held.runs.length === 0
            ? "- Runs it ends: none (it has no Run now)."
            : `- Runs it ends: ${held.runs.join(", ")}, those between turns. If one of them is at work then, or @${held.agent.handle} has another Run by then, nothing changes and it has to be asked again.`,
        );
      }
      return lines.join("\n");
    }
    case "pause_runner":
      return [
        `Pause runner ${held.runner.name}:`,
        `- reason: ${held.reason ?? "none given"}`,
        `- agents on it: ${listed(held.agents.map((handle) => `@${handle}`), "none")}. None of their Runs ends: one at work finishes its turn, and none starts a turn on ${held.runner.name} until it is resumed.`,
        `- Runs on it now: ${listed(held.runs, "none")}`,
        ...(held.agents.includes(askedBy)
          ? [`- @${askedBy}, which asks, is on it too: it goes on only once ${held.runner.name} is resumed. An owner can resume it on the Manage page at any time.`]
          : []),
      ].join("\n");
    case "resume_runner":
      return [
        `Resume runner ${held.runner.name}:`,
        `- its pause: by ${held.pause.by}, since ${held.pause.since}${held.pause.reason === "" ? "" : `: ${held.pause.reason}`}`,
      ].join("\n");
  }
}

/** The request an asking event holds, when it holds one that reads as such. */
export function heldActionOf(metadata: Readonly<Record<string, unknown>> | null | undefined): HeldAction | undefined {
  const held = metadata?.[WAITING_ACTION_KEY];
  if (typeof held !== "object" || held === null) return undefined;
  const kind = (held as { kind?: unknown }).kind;
  return (TASK_WAITING_ACTION_KINDS as readonly unknown[]).includes(kind) ? (held as HeldAction) : undefined;
}

export const waitingActionDto = (metadata: Readonly<Record<string, unknown>> | null | undefined): TaskWaitingActionDto | null => {
  const held = heldActionOf(metadata);
  return held === undefined ? null : { kind: held.kind satisfies TaskWaitingActionKind };
};

/** The request held by the event that asks, and who asked it. */
export async function heldActionOfEvent(
  tx: DbTx,
  eventId: string | null,
): Promise<{ readonly held: HeldAction; readonly askedById: string } | undefined> {
  if (eventId === null) return undefined;
  const [event] = await tx.select({ metadata: messages.metadata, senderId: messages.senderId }).from(messages).where(eq(messages.id, eventId));
  const held = heldActionOf(event?.metadata);
  return held === undefined || event === undefined ? undefined : { held, askedById: event.senderId };
}

/**
 * Locks, in ascending id order, the live Runs that doing the request may touch or wait on: the Task's own, and every
 * Run of the agent it changes. Taken before any agent's row, as a Run's end takes its row before its agent's
 * (orchestrator.ts `failRun`), and as `moveAgent` and `updateTask` take them, so that neither waits for the other.
 */
export async function lockRunsFirst(tx: DbTx, taskId: string, held: HeldAction): Promise<void> {
  const whose = held.kind === "update_agent" ? or(eq(runs.taskId, taskId), eq(runs.agentId, held.agent.id)) : eq(runs.taskId, taskId);
  await tx
    .select({ id: runs.id })
    .from(runs)
    .where(and(whose, inArray(runs.status, ACTIVE_RUN_STATUSES)))
    .orderBy(asc(runs.id))
    .for("update");
}

/** Whether the request named is one to pause a runner or lift its pause, which the orchestrator's queue has to do. */
export async function asksToChangePause(db: DbPool, eventId: string | undefined): Promise<boolean> {
  if (eventId === undefined) return false;
  const [event] = await db.select({ metadata: messages.metadata }).from(messages).where(eq(messages.id, eventId.toLowerCase()));
  const kind = heldActionOf(event?.metadata)?.kind;
  return kind === "pause_runner" || kind === "resume_runner";
}

/** Whether two requests hold the same values: compared by content, as jsonb keeps an object's keys in its own order. */
export const sameHeldAction = (a: HeldAction | undefined, b: HeldAction | undefined): boolean => canonical(a) === canonical(b);

const canonical = (value: unknown): string =>
  JSON.stringify(value, (_key, each: unknown) =>
    typeof each === "object" && each !== null && !Array.isArray(each)
      ? Object.fromEntries(Object.entries(each as Record<string, unknown>).filter(([, inner]) => inner !== undefined).toSorted(([a], [b]) => a.localeCompare(b)))
      : each,
  );

/** What doing an approved request came to. */
export type CarriedOut =
  | { readonly done: true; readonly said: string; readonly endedRuns: readonly EndedRun[]; readonly pause?: PauseChange | undefined }
  | { readonly done: false; readonly said: string };

interface ApprovalContext {
  readonly eventId: string;
  readonly askedBy: string;
  readonly approvedBy: Actor;
  /** Whether this server pauses runners at all (it has an orchestrator). */
  readonly pausesRunners: boolean;
  readonly now: Date;
}

/**
 * Does what an approved request holds, in a savepoint of the decision's transaction: what cannot be done, because a
 * value no longer stands or a check refuses it, is undone and said, and the decision stays recorded. Everything a
 * request holds happens, or none of it does.
 */
export async function carryOut(
  tx: DbTx,
  held: HeldAction,
  context: ApprovalContext,
): Promise<CarriedOut> {
  requireOwner(context.approvedBy);
  try {
    return await tx.transaction((savepoint) => doIt(savepoint, held, context));
  } catch (error) {
    if (error instanceof NotDone) return { done: false, said: error.message };
    if (error instanceof InvalidRequestError || error instanceof ForbiddenError || error instanceof RunnerNotFoundError || error instanceof AgentNotFoundError) {
      return { done: false, said: error.message };
    }
    throw error;
  }
}

/** Refused while doing it: the savepoint is rolled back, and the reason said. */
class NotDone extends Error {}

async function doIt(
  tx: DbTx,
  held: HeldAction,
  context: ApprovalContext,
): Promise<CarriedOut> {
  switch (held.kind) {
    case "create_agent": {
      const runner = await runnerById(tx, held.runner);
      const channels = [];
      for (const channel of held.channels) {
        // By id: a channel archived since is not stood in for by another that took its name.
        const [now] = await tx
          .select({ id: conversations.id, name: conversations.name, kind: conversations.kind, archivedAt: conversations.archivedAt })
          .from(conversations)
          .where(eq(conversations.id, channel.id));
        if (now === undefined || now.archivedAt !== null || now.name === null) throw new NotDone(`#${channel.name} is archived or gone.`);
        if (now.kind !== "channel") throw new NotDone(`#${channel.name} is private now.`);
        channels.push({ id: now.id, name: now.name, kind: now.kind });
      }
      const made = await insertAgent(tx, context.approvedBy, { handle: held.handle, runtime: held.runtime, model: held.model, effort: held.effort, runner, channels });
      return {
        done: true,
        said: `created @${made.handle} on ${made.runner}, in ${listed(made.channels.map((name) => `#${name}`), "no channel")}.`,
        endedRuns: [],
      };
    }
    case "update_agent": {
      const handle = held.agent.handle;
      const [agent] = await tx.select({ handle: actors.handle }).from(actors).where(eq(actors.id, held.agent.id));
      if (agent === undefined) throw new NotDone(`@${handle} is gone.`);
      const said: string[] = [];
      // The move first: it locks the agent's Runs before the agent, as the owner's change does (http/app.ts).
      const moved =
        held.runner === undefined
          ? undefined
          : await moveAgent(tx, context.approvedBy, { handle: agent.handle, runner: held.runner.to.name, approved: { from: held.runner.from?.id ?? null, to: held.runner.to.id, runs: held.runs } }, context.now);
      if (moved !== undefined) {
        said.push(`moved it from ${moved.from ?? "none"} to ${moved.to}${moved.ended.length === 0 ? "" : `, ending Run ${moved.ended.map((run) => run.id).join(", ")}`}`);
      }
      if (held.model !== undefined || held.effort !== undefined) {
        await setAgentModel(tx, context.approvedBy, {
          handle: agent.handle,
          model: held.model?.to,
          effort: held.effort?.to,
          approved: { model: held.model?.from, effort: held.effort?.from },
        });
        if (held.model !== undefined) said.push(`model ${shown(held.model.to)}`);
        if (held.effort !== undefined) said.push(`effort ${shown(held.effort.to)}`);
      }
      return { done: true, said: `changed @${agent.handle}: ${said.join("; ")}.`, endedRuns: moved?.ended ?? [] };
    }
    case "pause_runner": {
      if (!context.pausesRunners) throw new NotDone("This server pauses no runners.");
      const runner = await runnerById(tx, held.runner);
      const reason = attributed(held.reason ?? "Paused", { askedBy: context.askedBy, approvedBy: context.approvedBy.handle });
      const outcome = await setPause(tx, runner.id, { id: `owner-${context.eventId}`, by: "owner", reason }, context.now);
      if (outcome.kind === "no_runner") throw new NotDone(`Runner ${held.runner.name} is gone.`);
      if (outcome.kind === "paused_by_another") {
        throw new NotDone(`${runner.name} was paused meanwhile by ${outcome.pause.by}${outcome.pause.reason === "" ? "" : ` (${outcome.pause.reason})`}; that pause is kept.`);
      }
      return { done: true, said: `paused ${runner.name}.`, endedRuns: [], pause: { runnerId: runner.id, kind: "paused", pause: outcome.pause } };
    }
    case "resume_runner": {
      if (!context.pausesRunners) throw new NotDone("This server pauses no runners.");
      const runner = await runnerById(tx, held.runner);
      if (!(RUNNER_PAUSE_BY as readonly string[]).includes(held.pause.by)) throw new NotDone("The pause it names is not one this server knows.");
      const outcome = await liftPause(tx, runner.id, { id: held.pause.id, by: held.pause.by });
      if (outcome.kind === "no_runner") throw new NotDone(`Runner ${held.runner.name} is gone.`);
      if (outcome.kind === "paused_by_another") {
        throw new NotDone(`${runner.name} is held by another pause now (by ${outcome.pause.by}${outcome.pause.reason === "" ? "" : `: ${outcome.pause.reason}`}); that one is kept.`);
      }
      if (outcome.kind === "not_paused") return { done: true, said: `${runner.name} had been resumed already.`, endedRuns: [] };
      return { done: true, said: `resumed ${runner.name}.`, endedRuns: [], pause: { runnerId: runner.id, kind: "lifted" } };
    }
  }
}

/**
 * The pause's reason with who asked and who approved, within the protocol's limit: a daemon drops a frame whose pause
 * reason is longer, so the asker's words are shortened to make room.
 */
export function attributed(reason: string, context: { readonly askedBy: string; readonly approvedBy: string }): string {
  const suffix = ` (asked by @${context.askedBy}, approved by @${context.approvedBy})`;
  const room = RUNNER_PAUSE_LIMITS.reason - suffix.length;
  const words = reason.length <= room ? reason : `${reason.slice(0, Math.max(0, room - 1)).trimEnd()}…`;
  return `${words}${suffix}`.slice(0, RUNNER_PAUSE_LIMITS.reason);
}

async function runnerById(tx: DbTx, runner: Named): Promise<Named> {
  const [now] = await tx.select({ id: runners.id, name: runners.name }).from(runners).where(eq(runners.id, runner.id));
  if (now === undefined) throw new NotDone(`Runner ${runner.name} is gone.`);
  return now;
}
