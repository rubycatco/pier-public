/**
 * What `bootstrap` sets up once, added to later: agents, runners, channels, and
 * who is in a channel. `pier-server agent create|move`, `runner create`,
 * `channel create` and `channel add` (main.ts) call these on the server's
 * machine, and the owner's API routes (http/app.ts) from the web page.
 */

import { and, asc, count, eq, inArray, isNull, or, sql } from "drizzle-orm";

import {
  ACTIVE_RUN_STATUSES,
  AGENT_RUNTIMES,
  DEFAULT_TASK_SLOTS,
  HANDLE_PATTERN,
  isRunAtWork,
  type AgentRole,
  type ChannelMembersResponse,
  type ManagedAgentsResponse,
  type MessageDto,
  RUNNER_PROTOCOLS,
  taskRef,
  type RunnerDto,
  type RunnerMachineFrame,
  type RunnerResponse,
  type RunnerSelfResponse,
  type RunnersResponse,
  type UpdateRunnerBody,
  type RuntimeCatalogDto,
} from "@pier/shared/protocol";

import { humanOwnerRows, isAdminAgent, isOwner, isOwnerOrChannelMember, ownerRoleRows, requireOwner, requireOwnerOrAdminAgent } from "./auth/permissions.ts";
import { generateToken, hashToken, type Actor } from "./auth/tokens.ts";
import type { DbPool, DbTx } from "./db/client.ts";
import { lockConversationsInOrder } from "./db/locks.ts";
import { channelNamed, isRootOfConversation, root } from "./conversations/access.ts";
import { holdCaller, managedVisibility, recordChannelChange } from "./conversations/channelAdmin.ts";
import { claimChannelName, lockChannelNames } from "./conversations/channelNames.ts";
import { actors, conversationMembers, conversations, runners, runs, sideQuestions, tasks, type RunnerMachineReading } from "./db/schema.ts";
import { ForbiddenError, InvalidRequestError, RunnerNotFoundError } from "./errors.ts";
import { withdrawAttention } from "./obligations/settle.ts";
import type { RuntimeUsage } from "./runs/runtimeUsage.ts";
import type { ShownAccounts } from "./runs/accountChoice.ts";
import { claudeAccountsDto, limitsOfAgents } from "./runs/claudeAccounts.ts";
import { withActiveTarget } from "./runs/activeTarget.ts";
import { disabledRuntimesOf, idleStopOfConfig, isOpen, runnerAgents, runnerSettings, taskSlotsOfConfig } from "./runs/runnerConfig.ts";
import { endRun, type EndedRun } from "./runs/runLifecycle.ts";
import { pauseColumns, pauseOf, protocolsOf, speaksWith } from "./runs/runnerPause.ts";
import { actorNamed, actorsNamed, claimHandle, isNameOf, lockActorHandles, refuseTakenHandle } from "./actors/handles.ts";

const NAME_RULE = 'Use 1 to 32 lower-case letters, digits, "-" or "_", starting with a letter or digit.';
const bare = (name: string): string => name.replace(/^[@#]/, "");

/** The trusted pier-server command has direct database access and no actor to record in a channel. */
export const serverCommand = Symbol("pier-server");
type AdminCaller = Actor | typeof serverCommand;

function requireOwnerOrServer(caller: AdminCaller): void {
  if (caller !== serverCommand) requireOwner(caller);
}

export interface CreateAgentOptions {
  readonly handle: string;
  readonly runtime: string;
  readonly model?: string | undefined;
  /** The runtime's own name for a reasoning effort; left out: the runtime's default. */
  readonly effort?: string | undefined;
  /** The runner it works on, by name; may be left out when there is only one. */
  readonly runner?: string | undefined;
  /** Channels to put it in. Left out: `#general`, when there is one. */
  readonly channels?: readonly string[] | undefined;
}

export interface CreatedAgent {
  readonly handle: string;
  readonly runtime: string;
  readonly model: string | undefined;
  readonly effort: string | undefined;
  readonly runner: string;
  readonly channels: readonly string[];
}

export async function createAgent(tx: DbTx, caller: AdminCaller, options: CreateAgentOptions): Promise<CreatedAgent> {
  requireOwnerOrServer(caller);
  // Who has which handle is decided under its lock, taken before any row (actors/handles.ts).
  await lockActorHandles(tx);
  return insertAgent(tx, caller, await resolveNewAgent(tx, options));
}

/** A new agent with every value fixed: the runner and channels it gets, by id and by the name they had then. */
export interface NewAgent {
  readonly handle: string;
  readonly runtime: string;
  readonly model: string | null;
  readonly effort: string | null;
  readonly runner: { readonly id: string; readonly name: string };
  readonly channels: readonly { readonly id: string; readonly name: string; readonly kind: string }[];
}

/** Checks what a new agent is asked to be and fixes where it goes, without making it. */
export async function resolveNewAgent(tx: DbTx, options: CreateAgentOptions): Promise<NewAgent> {
  const handle = bare(options.handle);
  if (!HANDLE_PATTERN.test(handle)) throw new InvalidRequestError(`"${handle}" is not a valid handle. ${NAME_RULE}`);
  if (!(AGENT_RUNTIMES as readonly string[]).includes(options.runtime)) {
    throw new InvalidRequestError(`"${options.runtime}" is not a runtime the daemon can start: use ${AGENT_RUNTIMES.join(", ")}.`);
  }
  if (options.model === "") throw new InvalidRequestError("The model name is empty; leave it out to use the runtime's default.");
  if (options.effort === "") throw new InvalidRequestError("The effort is empty; leave it out to use the runtime's default.");
  await refuseTakenHandle(tx, handle);

  const runner = await pickRunner(tx, options.runner);
  const channels =
    options.channels === undefined
      ? await openChannels(tx, ["general"], { missingIsFine: true })
      : await openChannels(tx, options.channels.map(bare));
  return { handle, runtime: options.runtime, model: options.model ?? null, effort: options.effort ?? null, runner, channels };
}


/**
 * Makes the agent. Its handle is checked again, since an agent may have taken it since it was asked for; the runner
 * and channels are the ones resolved, which the caller has checked still stand.
 */
export async function insertAgent(tx: DbTx, caller: AdminCaller, agent: NewAgent): Promise<CreatedAgent> {
  requireOwnerOrServer(caller);
  await claimHandle(tx, agent.handle);
  const [made] = await tx
    .insert(actors)
    .values({
      kind: "agent",
      handle: agent.handle,
      displayName: agent.handle,
      defaultRunnerId: agent.runner.id,
      runtime: agent.runtime,
      model: agent.model,
      effort: agent.effort,
    })
    .returning({ id: actors.id });
  if (made === undefined) throw new Error("Creating the agent returned no row");
  if (agent.channels.length > 0) {
    await tx.insert(conversationMembers).values(agent.channels.map((channel) => ({ conversationId: channel.id, actorId: made.id })));
  }
  return {
    handle: agent.handle,
    runtime: agent.runtime,
    model: agent.model ?? undefined,
    effort: agent.effort ?? undefined,
    runner: agent.runner.name,
    channels: agent.channels.map((c) => c.name),
  };
}

/**
 * A runner for another machine: its daemon connects with the token, shown here once.
 * It belongs to the owner, who sees its Runs and background processes as their own.
 */
export async function createRunner(
  tx: DbTx,
  caller: AdminCaller,
  options: { readonly name: string },
): Promise<{ readonly id: string; readonly name: string; readonly token: string }> {
  requireOwnerOrServer(caller);
  const { name } = options;
  await claimRunnerName(tx, name);
  const [owner] =
    caller === serverCommand
      ? await tx.select({ id: actors.id }).from(actors).where(ownerRoleRows).orderBy(asc(actors.createdAt)).limit(1)
      : [{ id: caller.id }];
  if (owner === undefined) throw new InvalidRequestError("There is no owner yet. Run bootstrap first.");

  const token = generateToken("pier_rnr");
  const [runner] = await tx
    .insert(runners)
    .values({ name, kind: "local_daemon", tokenHash: hashToken(token), ownerActorId: owner.id })
    .returning({ id: runners.id });
  if (runner === undefined) throw new Error("Creating the runner returned no row");
  return { id: runner.id, name, token };
}

/**
 * Moves an agent to another runner: its later Runs start there. Refused while it is
 * at work, since the Run in flight would go on where it is. Runs waiting between
 * turns end with the move, as `stopped`, and the caller has their daemons stop the
 * processes. What such a Run had been given and not taken stays undelivered, so it
 * wakes the agent again on the new runner. Sessions do not cross machines, so each
 * conversation and Task starts a new one there.
 */
export async function moveAgent(
  tx: DbTx,
  caller: AdminCaller,
  options: {
    readonly handle: string;
    /** The runner to move it to, by name; with `approved`, the runner is the one it names by id instead. */
    readonly runner: string;
    /**
     * What an approval was given on (T-129): the runner it moves from and to, by id, and the Runs it had then. The move
     * is refused when it is on another runner now, or has a Run it did not have, which the approval did not cover.
     */
    readonly approved?: { readonly from: string | null; readonly to: string; readonly runs: readonly string[] } | undefined;
  },
  now = new Date(),
): Promise<MovedAgent> {
  requireOwnerOrServer(caller);
  const handle = bare(options.handle);
  const [named] = await tx.select({ id: actors.id, kind: actors.kind }).from(actors).where(actorNamed(handle));
  if (named?.kind !== "agent") throw new InvalidRequestError(`No agent is called @${handle}.`);
  const { approved } = options;
  // An approval names the runner by id: renamed since, it is the same runner, and another that took its old name is not.
  const runner = approved === undefined ? await pickRunner(tx, options.runner) : await runnerWithId(tx, approved.to);

  // Runs are locked before the agent, the order in which a Run's end takes them (failRun, turnEnded in
  // orchestrator.ts). A turn starting meanwhile (turnStarted) either commits first and is seen here, or finds its Run ended.
  const locked = await liveRunsOf(tx, named.id).for("update");
  const [agent] = await tx
    .select({ from: runners.name, fromId: actors.defaultRunnerId })
    .from(actors)
    .leftJoin(runners, eq(runners.id, actors.defaultRunnerId))
    .where(eq(actors.id, named.id))
    // Excludes a Run starting meanwhile (orchestrator.ts): it either commits before this looks again for Runs, or sees the move.
    .for("no key update", { of: actors });
  if (agent === undefined) throw new InvalidRequestError(`No agent is called @${handle}.`);
  if (agent.fromId === runner.id) throw new InvalidRequestError(`@${handle} is on runner ${runner.name} already.`);
  if (approved !== undefined && agent.fromId !== approved.from) {
    throw new InvalidRequestError(`@${handle} is on runner ${agent.from ?? "(none)"} now, not where it was when this was asked.`);
  }
  const live = await idleRunsOrRefuse(tx, named.id, handle, locked, "move it");

  const unlisted = approved === undefined ? [] : live.filter((run) => !approved.runs.includes(run.id));
  if (unlisted.length > 0) {
    throw new InvalidRequestError(
      `@${handle} has Run ${unlisted.map((run) => run.id).join(", ")} now, which the request did not list, and the move would end it.`,
    );
  }

  const ended = await endRuns(tx, live, now);
  await tx.update(actors).set({ defaultRunnerId: runner.id }).where(eq(actors.id, named.id));
  return { handle, from: agent.from ?? undefined, to: runner.name, ended };
}

/** The agent's Runs that are not over, idle ones included. */
const liveRunsOf = (tx: DbTx, agentId: string) =>
  tx
    .select({ id: runs.id, status: runs.status })
    .from(runs)
    .where(and(eq(runs.agentId, agentId), inArray(runs.status, ACTIVE_RUN_STATUSES)))
    .orderBy(asc(runs.id));

/**
 * The agent's live Runs, once its Runs and then the agent are locked, when every one is idle; refused when one is at
 * work. One started between the two locks is not locked, and is starting: it refuses like any at work.
 */
async function idleRunsOrRefuse(
  tx: DbTx,
  agentId: string,
  handle: string,
  locked: readonly { readonly id: string }[],
  then: string,
): Promise<{ readonly id: string; readonly status: string }[]> {
  const lockedIds = new Set(locked.map((run) => run.id));
  const live = await liveRunsOf(tx, agentId);
  const working = live.filter((run) => run.status !== "idle" || !lockedIds.has(run.id));
  if (working.length > 0) {
    throw new InvalidRequestError(
      `@${handle} is at work (Run ${working.map((run) => run.id).join(", ")}). Wait for it to finish, or stop it with pier runs stop, then ${then}.`,
    );
  }
  return live;
}

async function endRuns(tx: DbTx, live: readonly { readonly id: string }[], now: Date): Promise<EndedRun[]> {
  const ended: EndedRun[] = [];
  for (const run of live) {
    const end = await endRun(tx, run.id, "stopped", now);
    if (end !== undefined) ended.push(end);
  }
  return ended;
}

/**
 * Switches an agent to another runtime, as a move switches its machine: refused while it is at work, its idle Runs
 * end, and its next Run starts on the new runtime with a session of its own, never one the old runtime kept
 * (`lastSessionOf` matches the runtime). Model and effort are the ones given, or the new runtime's defaults: a
 * name of the old runtime's means nothing to the new one. Its Runs so far stay with the runtime they ran on. When it
 * runs that runtime already, no Run ends and only a model or effort given changes.
 */
export async function setAgentRuntime(
  tx: DbTx,
  caller: Actor,
  options: { readonly handle: string; readonly runtime: string; readonly model?: string | null | undefined; readonly effort?: string | null | undefined },
  now = new Date(),
): Promise<EndedRun[]> {
  requireOwner(caller);
  const handle = bare(options.handle);
  if (!(AGENT_RUNTIMES as readonly string[]).includes(options.runtime)) {
    throw new InvalidRequestError(`"${options.runtime}" is not a runtime the daemon can start: use ${AGENT_RUNTIMES.join(", ")}.`);
  }
  const [named] = await tx.select({ id: actors.id, kind: actors.kind }).from(actors).where(actorNamed(handle));
  if (named?.kind !== "agent") throw new InvalidRequestError(`No agent is called @${handle}.`);
  // In the order moveAgent takes them: the Runs, then the agent.
  const locked = await liveRunsOf(tx, named.id).for("update");
  const [agent] = await tx.select({ runtime: actors.runtime }).from(actors).where(eq(actors.id, named.id)).for("no key update", { of: actors });
  if (agent === undefined) throw new InvalidRequestError(`No agent is called @${handle}.`);
  if (agent.runtime === options.runtime) {
    // As setAgentModel: what is given changes, and no Run ends.
    if (options.model !== undefined || options.effort !== undefined) await setAgentModel(tx, caller, options);
    return [];
  }
  const live = await idleRunsOrRefuse(tx, named.id, handle, locked, "switch its runtime");
  const ended = await endRuns(tx, live, now);
  await tx
    .update(actors)
    .set({ runtime: options.runtime, model: options.model ?? null, effort: options.effort ?? null })
    .where(eq(actors.id, named.id));
  return ended;
}

export interface MovedAgent {
  readonly handle: string;
  readonly from: string | undefined;
  readonly to: string;
  /** Runs that were waiting between turns and ended with the move; their daemons are to stop them. */
  readonly ended: readonly EndedRun[];
}

/** Who changes a channel through the API: an owner, or an admin agent (conversations/channelAdmin.ts). */
export type ChannelManager = Pick<Actor, "id" | "kind" | "role" | "run">;

function channelActor(caller: ChannelManager | typeof serverCommand): ChannelManager | undefined {
  if (caller === serverCommand) return undefined;
  requireOwnerOrAdminAgent(caller);
  return caller;
}

export interface CreateChannelOptions {
  readonly name: string;
  /** Seen only by its members, instead of by everyone. */
  readonly private: boolean;
  /** Handles to put in it besides the owner, who joins every channel made this way as its admin. */
  readonly members: readonly string[];
}

export interface CreatedChannel {
  readonly name: string;
  readonly private: boolean;
  readonly members: readonly string[];
  /** The record of it in the channel, when someone asked for it through the API. */
  readonly event?: MessageDto | undefined;
}

export async function createChannel(tx: DbTx, caller: ChannelManager | typeof serverCommand, options: CreateChannelOptions): Promise<CreatedChannel> {
  const creator = channelActor(caller);
  const wakeDepth = creator === undefined ? 0 : await holdCaller(tx, creator);
  const name = bare(options.name);
  if (!HANDLE_PATTERN.test(name)) throw new InvalidRequestError(`"${name}" is not a valid channel name. ${NAME_RULE}`);
  await lockChannelNames(tx);
  await claimChannelName(tx, name, creator === undefined ? {} : { viewerId: creator.id });

  // The owner joins every channel: the caller, when it is the owner. There is none before bootstrap.
  const owner = await tx
    .select({ id: actors.id, handle: actors.handle })
    .from(actors)
    .where(creator !== undefined && isOwner(creator) ? eq(actors.id, creator.id) : humanOwnerRows)
    .limit(1);
  // An agent that makes a channel is in it: it could not see a private one it made otherwise.
  const asked = [...(creator?.kind === "agent" ? await actorsByIds(tx, [creator.id]) : []), ...(await actorsByHandle(tx, options.members.map(bare)))];
  const others = asked.filter((actor, at) => !owner.some((o) => o.id === actor.id) && asked.findIndex((a) => a.id === actor.id) === at);
  const [channel] = await tx
    .insert(conversations)
    .values({ kind: options.private ? "private" : "channel", name })
    .returning({ id: conversations.id });
  if (channel === undefined) throw new Error("Creating the channel returned no row");
  await tx.insert(conversationMembers).values([
    ...owner.map((row) => ({ conversationId: channel.id, actorId: row.id, role: "admin" as const })),
    ...others.map((actor) => ({ conversationId: channel.id, actorId: actor.id })),
  ]);
  const named = others.filter((actor) => actor.id !== creator?.id).map((actor) => `@${actor.handle}`);
  const event =
    creator === undefined
      ? undefined
      : await recordChannelChange(
          tx,
          creator,
          channel.id,
          `created #${name}${options.private ? " (private)" : ""}${named.length === 0 ? "" : ` with ${named.join(", ")}`}`,
          wakeDepth,
        );
  return { name, private: options.private, members: [...owner, ...others].map((actor) => actor.handle), event };
}

/**
 * The open channel by name (its name now, or one it had) as the caller may manage it: any, for an owner and for the
 * server's own commands; one it can see, for an admin agent. One it cannot see is answered as one that does not exist.
 */
async function managedChannel(tx: DbTx, caller: ChannelManager | undefined, name: string): Promise<{ readonly id: string; readonly name: string; readonly kind: string }> {
  const [channel] = await tx
    .select({ id: conversations.id, name: conversations.name, kind: conversations.kind })
    .from(conversations)
    .innerJoin(root, isRootOfConversation)
    .where(and(channelNamed(name), caller === undefined ? undefined : managedVisibility(caller)));
  if (channel === undefined || channel.name === null) throw noChannelNamed([name]);
  return { id: channel.id, name: channel.name, kind: channel.kind };
}

export interface ChannelMembershipChange {
  readonly channel: string;
  readonly added: readonly string[];
  readonly alreadyIn: readonly string[];
  /** The record of it in the channel, when the API was asked and someone was added. */
  readonly event?: MessageDto | undefined;
}

/** Puts people and agents in a channel. Those already in it stay as they are, and are not recorded again. */
export async function addToChannel(
  tx: DbTx,
  manager: ChannelManager | typeof serverCommand,
  options: {
    readonly channel: string;
    readonly handles: readonly string[];
    readonly onAddedIds?: ((actorIds: readonly string[]) => void) | undefined;
  },
): Promise<ChannelMembershipChange> {
  const caller = channelActor(manager);
  const wakeDepth = caller === undefined ? 0 : await holdCaller(tx, caller);
  const channel = await managedChannel(tx, caller, bare(options.channel));
  const wanted = await actorsByHandle(tx, options.handles.map(bare));
  if (wanted.length === 0) throw new InvalidRequestError("Name at least one person or agent to add.");
  // The conversation's lock before its members, as a message that puts those it mentions in the channel takes them.
  await lockConversationsInOrder(tx, [channel.id]);
  const [locked] = await tx
    .select({ name: conversations.name, archivedAt: conversations.archivedAt })
    .from(conversations)
    .where(eq(conversations.id, channel.id))
    .for("no key update");
  if (locked === undefined || locked.name === null || locked.archivedAt !== null) throw noChannelNamed([bare(options.channel)]);
  const added = await tx
    .insert(conversationMembers)
    .values(wanted.map((actor) => ({ conversationId: channel.id, actorId: actor.id })))
    .onConflictDoNothing()
    .returning({ actorId: conversationMembers.actorId });
  const addedIds = new Set(added.map((row) => row.actorId));
  options.onAddedIds?.([...addedIds]);
  const addedHandles = wanted.filter((actor) => addedIds.has(actor.id)).map((actor) => actor.handle);
  const event =
    caller === undefined || addedHandles.length === 0
      ? undefined
      : await recordChannelChange(tx, caller, channel.id, `added ${addedHandles.map((handle) => `@${handle}`).join(", ")} to #${locked.name}`, wakeDepth);
  return {
    channel: locked.name,
    added: addedHandles,
    alreadyIn: wanted.filter((actor) => !addedIds.has(actor.id)).map((actor) => actor.handle),
    event,
  };
}

/**
 * Refuses `name` when it is not a valid runner name or another runner than `except` has it. Takes the lock that
 * serializes deciding who has which name, held until the transaction ends, so that adding and renaming runners
 * cannot give one name to two of them (as `lockChannelNames` does for channels).
 */
async function claimRunnerName(tx: DbTx, name: string, except?: string): Promise<void> {
  if (!HANDLE_PATTERN.test(name)) throw new InvalidRequestError(`"${name}" is not a valid runner name. ${NAME_RULE}`);
  await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended('runner-names', 0))`);
  const [taken] = await tx.select({ id: runners.id }).from(runners).where(eq(runners.name, name));
  if (taken !== undefined && taken.id !== except) throw new InvalidRequestError(`There is a runner named "${name}" already.`);
}

async function runnerWithId(tx: DbTx, id: string): Promise<{ readonly id: string; readonly name: string }> {
  const [runner] = await tx.select({ id: runners.id, name: runners.name }).from(runners).where(eq(runners.id, id));
  if (runner === undefined) throw new InvalidRequestError("The runner asked for is gone.");
  return runner;
}

export async function pickRunner(tx: DbTx, name: string | undefined): Promise<{ readonly id: string; readonly name: string }> {
  const all = await tx.select({ id: runners.id, name: runners.name }).from(runners);
  if (name !== undefined) {
    const named = all.find((runner) => runner.name === name);
    if (named === undefined) throw new InvalidRequestError(`There is no runner named "${name}". Runners: ${all.map((r) => r.name).join(", ")}.`);
    return named;
  }
  const [only, ...more] = all;
  if (only === undefined) throw new InvalidRequestError("There is no computer yet. Add one in the web page under Computers, Add a computer, or with pier-server runner create.");
  if (more.length > 0) throw new InvalidRequestError(`There is more than one runner; name one with --runner: ${all.map((r) => r.name).join(", ")}.`);
  return only;
}

const noChannelNamed = (names: readonly string[]): InvalidRequestError =>
  new InvalidRequestError(`No channel named ${names.map((name) => `#${name}`).join(", ")}.`);

/** Open channels by name, in the order asked; a name that is not one is an error unless `missingIsFine`. */
async function openChannels(
  tx: DbTx,
  names: readonly string[],
  { missingIsFine = false } = {},
): Promise<{ readonly id: string; readonly name: string; readonly kind: string }[]> {
  if (names.length === 0) return [];
  const found = await tx
    .select({ id: conversations.id, name: conversations.name, kind: conversations.kind, formerNames: conversations.formerNames })
    .from(conversations)
    .where(or(...names.map((name) => channelNamed(name))));
  const named = (name: string) => found.find((channel) => channel.name === name || channel.formerNames.includes(name));
  const missing = names.filter((name) => named(name) === undefined);
  if (missing.length > 0 && !missingIsFine) throw noChannelNamed(missing);
  // A channel named twice, by its name and a former one, is one channel.
  const seen = new Set<string>();
  return names.flatMap((name) => {
    const channel = named(name);
    if (channel === undefined || channel.name === null || seen.has(channel.id)) return [];
    seen.add(channel.id);
    return [{ id: channel.id, name: channel.name, kind: channel.kind }];
  });
}

async function actorsByIds(tx: DbTx, ids: readonly string[]): Promise<{ readonly id: string; readonly handle: string }[]> {
  return tx.select({ id: actors.id, handle: actors.handle }).from(actors).where(inArray(actors.id, [...ids]));
}

/** Actors by handle, in the order asked, each once; a handle that names no one is an error. */
async function actorsByHandle(tx: DbTx, handles: readonly string[]): Promise<{ readonly id: string; readonly handle: string }[]> {
  const unique = [...new Set(handles)];
  if (unique.length === 0) return [];
  const found = await tx.select({ id: actors.id, handle: actors.handle, formerHandles: actors.formerHandles }).from(actors).where(actorsNamed(unique));
  const missing = unique.filter((handle) => !found.some((actor) => isNameOf(actor, handle)));
  if (missing.length > 0) throw new InvalidRequestError(`No one is called ${missing.map((handle) => `@${handle}`).join(", ")}.`);
  // Each once, by id: `@new` and `@old` name one agent.
  const seen = new Set<string>();
  return unique.flatMap((handle) =>
    found.filter((actor) => isNameOf(actor, handle) && !seen.has(actor.id) && seen.add(actor.id)).map(({ id, handle: now }) => ({ id, handle: now })),
  );
}

export interface ChannelRemoval {
  readonly channel: string;
  readonly removed: string;
  /** False when the caller took itself out of a private channel, and so may no longer see who is in it. */
  readonly callerSees: boolean;
  readonly event: MessageDto;
}

/**
 * Takes a person or an agent out of a channel, and records it there. One who was not in it is an error. An admin
 * agent takes out anyone but an owner, itself included.
 */
export async function removeFromChannel(
  tx: DbTx,
  caller: ChannelManager,
  options: {
    readonly channel: string;
    readonly handle: string;
    readonly onRemovedId?: ((actorId: string) => void) | undefined;
  },
): Promise<ChannelRemoval> {
  requireOwnerOrAdminAgent(caller);
  const wakeDepth = await holdCaller(tx, caller);
  const channel = await managedChannel(tx, caller, bare(options.channel));
  const [actor] = await tx
    .select({ id: actors.id, handle: actors.handle, kind: actors.kind, role: actors.role })
    .from(actors)
    .where(actorNamed(bare(options.handle)));
  if (actor === undefined) throw new InvalidRequestError(`No one is called @${bare(options.handle)}.`);
  if (isOwner(actor) && !isOwner(caller)) throw new ForbiddenError(`@${actor.handle} is an owner. Only an owner takes an owner out of a channel.`);
  await lockConversationsInOrder(tx, [channel.id]);
  const [locked] = await tx
    .select({ name: conversations.name, archivedAt: conversations.archivedAt })
    .from(conversations)
    .where(eq(conversations.id, channel.id))
    .for("no key update");
  if (locked === undefined || locked.name === null || locked.archivedAt !== null) throw noChannelNamed([bare(options.channel)]);
  const leaves = and(eq(conversationMembers.conversationId, channel.id), eq(conversationMembers.actorId, actor.id));
  const removed = await tx.delete(conversationMembers).where(leaves).returning({ actorId: conversationMembers.actorId });
  if (removed.length === 0) throw new InvalidRequestError(`@${actor.handle} is not in #${locked.name}.`);
  await withdrawAttention(tx, actor.id, channel.id, "watched"); // Out of it, it watches it no more: as on standby.
  options.onRemovedId?.(actor.id);
  const self = actor.id === caller.id;
  const event = await recordChannelChange(tx, caller, channel.id, self ? `left #${locked.name}` : `removed @${actor.handle} from #${locked.name}`, wakeDepth);
  return { channel: locked.name, removed: actor.handle, callerSees: !(self && channel.kind === "private" && !isOwner(caller)), event };
}

/**
 * Who is in a channel, its admins first. Of each agent also whether it watches the channel, what runs it, and whether
 * it is held back from waking: the account of its runtime waits for a limit (as
 * `getAgentDetails` says).
 *
 * For those who are in it themselves, for owners, and for admin agents where the channel is public. Of a private
 * channel anyone else is told what they are told of one that does not exist, so that asking shows nobody which
 * private channels there are.
 */
export async function channelMembers(
  db: DbPool,
  viewer: Pick<Actor, "id" | "kind" | "role">,
  name: string,
  now = new Date(),
): Promise<ChannelMembersResponse> {
  const [channel] = await db
    .select({ id: conversations.id, name: conversations.name, kind: conversations.kind })
    .from(conversations)
    .where(channelNamed(bare(name)));
  if (channel === undefined || channel.name === null) throw noChannelNamed([bare(name)]);
  const members = await db
    .select({
      id: actors.id,
      handle: actors.handle,
      kind: actors.kind,
      display_name: actors.displayName,
      role: conversationMembers.role,
      avatar_seed: actors.avatarSeed,
      watchFromSeq: conversationMembers.watchFromSeq,
      description: actors.description,
      runtime: actors.runtime,
      runnerId: actors.defaultRunnerId,
      claudeAccounts: actors.claudeAccounts,
    })
    .from(conversationMembers)
    .innerJoin(actors, eq(actors.id, conversationMembers.actorId))
    .where(eq(conversationMembers.conversationId, channel.id))
    .orderBy(asc(conversationMembers.role), asc(actors.handle));
  // An admin agent manages the public channels it is not in, so it sees who is in them; a private one it is not in
  // does not exist for it.
  if (!isOwnerOrChannelMember(viewer, members.some((member) => member.id === viewer.id))) {
    if (channel.kind === "private") throw noChannelNamed([bare(name)]);
    if (!isAdminAgent(viewer)) {
      throw new ForbiddenError(`You are not in #${channel.name}. Who is in a channel is shown to those in it, to owners, and to admin agents.`);
    }
  }
  const runnerIds = [...new Set(members.flatMap((member) => (member.kind === "agent" && member.runnerId !== null ? [member.runnerId] : [])))];
  const limitOf = await limitsOfAgents(db, now, runnerIds);
  return {
    members: members.map(({ id: _id, watchFromSeq, description, runtime, runnerId, claudeAccounts, ...member }) =>
      member.kind === "agent"
        ? {
            ...member,
            watching: watchFromSeq !== null,
            description,
            runtime,
            usage_limit: limitOf({ runnerId, runtime, claudeAccounts }),
          }
        : member,
    ),
  };
}

/** Sets the model and effort an agent's later Runs ask their runtime for; null leaves one to the runtime. */
export async function setAgentModel(
  tx: DbTx,
  caller: Actor,
  options: {
    readonly handle: string;
    readonly ifRuntime?: string | null | undefined;
    readonly model?: string | null | undefined;
    readonly effort?: string | null | undefined;
    /**
     * What an approval was given on (T-129): the model and effort the agent had, as shown. Changed since, by an owner
     * say, the change is refused rather than overwriting theirs.
     */
    readonly approved?: { readonly model?: string | null | undefined; readonly effort?: string | null | undefined } | undefined;
  },
): Promise<void> {
  requireOwner(caller);
  const handle = bare(options.handle);
  const { approved } = options;
  if (approved !== undefined || options.ifRuntime !== undefined) {
    const [now] = await tx
      .select({ runtime: actors.runtime, model: actors.model, effort: actors.effort })
      .from(actors)
      .where(and(actorNamed(handle), eq(actors.kind, "agent")))
      .for("update");
    if (now === undefined) throw new InvalidRequestError(`No agent is called @${handle}.`);
    if (options.ifRuntime !== undefined && now.runtime !== options.ifRuntime) {
      throw new InvalidRequestError("The runtime changed elsewhere. Reopen the form to choose a model or effort for the new runtime.");
    }
    if (approved?.model !== undefined && now.model !== approved.model) {
      throw new InvalidRequestError(`@${handle}'s model is ${shown(now.model)} now, not ${shown(approved.model)} as when this was asked.`);
    }
    if (approved?.effort !== undefined && now.effort !== approved.effort) {
      throw new InvalidRequestError(`@${handle}'s effort is ${shown(now.effort)} now, not ${shown(approved.effort)} as when this was asked.`);
    }
  }
  const updated = await tx
    .update(actors)
    .set({
      ...(options.model === undefined ? {} : { model: options.model }),
      ...(options.effort === undefined ? {} : { effort: options.effort }),
    })
    .where(and(actorNamed(handle), eq(actors.kind, "agent")))
    .returning({ id: actors.id });
  if (updated.length === 0) throw new InvalidRequestError(`No agent is called @${handle}.`);
}

const shown = (value: string | null): string => value ?? "the runtime's default";

/**
 * Makes an agent an admin, which manages the channels it can see, or a member again. Only a person is an owner, and
 * only an owner may change an agent's role.
 */
export async function setAgentRole(tx: DbTx, caller: Actor, options: { readonly handle: string; readonly role: AgentRole }): Promise<void> {
  requireOwner(caller);
  const updated = await tx
    .update(actors)
    .set({ role: options.role })
    .where(and(actorNamed(bare(options.handle)), eq(actors.kind, "agent")))
    .returning({ id: actors.id });
  if (updated.length === 0) throw new InvalidRequestError(`No agent is called @${bare(options.handle)}.`);
}

/** Every agent, with what it runs, where, its role, and the channels it is in. `accounts`: how the Claude ones set for it stand. */
export async function listManagedAgents(db: DbPool, caller: Actor, accounts: ShownAccounts = async (_runnerId, { claudeAccounts }) => claudeAccounts): Promise<ManagedAgentsResponse> {
  requireOwner(caller);
  const rows = await db
    .select({
      id: actors.id,
      handle: actors.handle,
      kind: actors.kind,
      runtime: actors.runtime,
      model: actors.model,
      effort: actors.effort,
      role: actors.role,
      runnerId: actors.defaultRunnerId,
      runnerName: runners.name,
      claudeAccounts: actors.claudeAccounts,
      archivedAt: actors.archivedAt,
      portrait: actors.avatarSeed,
    })
    .from(actors)
    .leftJoin(runners, eq(runners.id, actors.defaultRunnerId))
    .where(eq(actors.kind, "agent"))
    .orderBy(asc(actors.handle));
  const memberships = await db
    .select({ actorId: conversationMembers.actorId, name: conversations.name })
    .from(conversationMembers)
    .innerJoin(conversations, eq(conversations.id, conversationMembers.conversationId))
    .where(and(inArray(conversations.kind, ["channel", "private"]), isNull(conversations.archivedAt)))
    .orderBy(asc(conversations.name));
  return {
    agents: await Promise.all(rows.map(async ({ claudeAccounts, ...row }) => ({
      handle: row.handle,
      runtime: row.runtime,
      model: row.model,
      effort: row.effort,
      runner_name: row.runnerName,
      runner_id: row.runnerId,
      ...(claudeAccounts === null ? {} : { claude_accounts: await accounts(row.runnerId, { ...row, claudeAccounts }) }),
      role: isAdminAgent(row) ? "admin" : "member",
      channels: memberships.filter((m) => m.actorId === row.id && m.name !== null).map((m) => m.name ?? ""),
      archived_at: row.archivedAt?.toISOString() ?? null,
      ...(row.portrait === null ? {} : { avatar_seed: row.portrait }),
    }))),
  };
}

/** Whether each runner's daemon is connected, and whether it is given work (the orchestrator's `acceptsWork`). */
export interface RunnerLiveness {
  isOnline(runnerId: string): boolean;
  defaultIdleStopMinutes?(runnerId: string): number | undefined;
  /** Its daemon can be told which Claude account to use (runs/claudeAccounts.ts). */
  knowsClaudeAccounts?(runnerId: string): boolean;
  acceptsWork(runnerId: string): boolean;
  /** While it is paused, which Runs its daemon last said keep it from coming to rest (`runner:drain`). */
  drainOf?(runnerId: string): { readonly pauseId: string; readonly busy: NonNullable<RunnerDto["drain"]>["busy"]; readonly quiet: boolean; readonly reportedAt: Date } | undefined;
  /** How many limit resets its daemon is spending now (runs/runtimeUsage.ts). */
  resetsInFlight(runnerId: string): number;
  readonly defaultTaskSlots?: number | undefined;
}

const runnerColumns = {
  id: runners.id,
  name: runners.name,
  config: runners.config,
  connectedAt: runners.lastSeenAt,
  createdAt: runners.createdAt,
  runtimes: runners.runtimeModels,
  machine: runners.machine,
  version: runners.version,
  buildSha: runners.buildSha,
  protocols: runners.protocols,
  ...pauseColumns,
} as const;

const selectRunners = (db: DbPool) => db.select(runnerColumns).from(runners);
type RunnerRow = Awaited<ReturnType<typeof selectRunners>>[number];

/** What the paused runner's daemon said of its drain, for the pause it is under now. */
function drainDto(row: RunnerRow, liveness: RunnerLiveness): Pick<RunnerDto, "drain"> {
  const drain = liveness.drainOf?.(row.id);
  if (drain === undefined || drain.pauseId !== pauseOf(row)?.id) return {};
  return { drain: { busy: drain.busy, quiet: drain.quiet, reported_at: drain.reportedAt.toISOString() } };
}

function runnerDto(row: RunnerRow, agents: readonly string[], liveness: RunnerLiveness, forOwner: boolean): RunnerDto {
  return {
    id: row.id,
    name: row.name,
    online: liveness.isOnline(row.id),
    connected_at: row.connectedAt?.toISOString() ?? null,
    created_at: row.createdAt.toISOString(),
    agents,
    runtimes: row.runtimes,
    claude_accounts: claudeAccountsDto(row.config, forOwner, liveness.knowsClaudeAccounts?.(row.id) === true),
    disabled_runtimes: disabledRuntimesOf(row.config),
    version: row.version,
    build_sha: row.buildSha,
    speaks: row.connectedAt === null ? null : speaksWith(protocolsOf(row.protocols)),
    pause: pauseOf(row) ?? null,
    accepts_work: liveness.acceptsWork(row.id),
    ...drainDto(row, liveness),
    task_slots: taskSlotsOfConfig(row.config, liveness.defaultTaskSlots ?? DEFAULT_TASK_SLOTS),
    idle_stop_minutes: idleStopOfConfig(row.config),
    default_idle_stop_minutes: liveness.defaultIdleStopMinutes?.(row.id),
    open: isOpen(row.config),
    repositories: row.machine?.repositories ?? null,
    machine: { device: row.machine?.device, memory: row.machine?.memory ?? null, disk: row.machine?.disk ?? null },
  };
}

export async function listRunners(db: DbPool, caller: Actor, liveness: RunnerLiveness, usage?: RuntimeUsage): Promise<RunnersResponse> {
  requireOwnerOrAdminAgent(caller);
  const rows = await selectRunners(db).orderBy(asc(runners.createdAt));
  const agents = await db
    .select({ runnerId: actors.defaultRunnerId, handle: actors.handle })
    .from(actors)
    .where(eq(actors.kind, "agent"))
    .orderBy(asc(actors.handle));
  return {
    runners: rows.map((row) => {
      const handles = agents.filter((agent) => agent.runnerId === row.id).map((agent) => agent.handle);
      return runnerDto(row, handles, liveness, isOwner(caller));
    }),
    ...(usage && { usage: await usage.cached(caller) }),
  };
}

/** What the server knows of a runner, for its own daemon's upgrade (`GET /api/runner`). */
export async function describeRunner(db: DbPool, runnerId: string, liveness: RunnerLiveness): Promise<RunnerSelfResponse> {
  const [row] = await selectRunners(db).where(eq(runners.id, runnerId));
  if (row === undefined) throw new RunnerNotFoundError("No such computer.");
  const agents = await db
    .select({ handle: actors.handle })
    .from(actors)
    .where(and(eq(actors.kind, "agent"), eq(actors.defaultRunnerId, runnerId)))
    .orderBy(asc(actors.handle));
  const live = await db
    .select({ id: runs.id, agent: actors.handle, status: runs.status, taskNumber: tasks.taskNumber, targetConversationId: runs.targetConversationId })
    .from(runs)
    .innerJoin(actors, eq(actors.id, runs.agentId))
    .leftJoin(tasks, eq(tasks.id, runs.taskId))
    .where(and(eq(runs.runnerId, runnerId), inArray(runs.status, ACTIVE_RUN_STATUSES)))
    .orderBy(asc(runs.startedAt));
  const [asked] = await db
    .select({ pending: count() })
    .from(sideQuestions)
    .where(and(eq(sideQuestions.runnerId, runnerId), eq(sideQuestions.status, "pending")));
  return {
    runner: runnerDto(row, agents.map((agent) => agent.handle), liveness, false),
    server_protocols: RUNNER_PROTOCOLS,
    in_flight: { side_questions: asked?.pending ?? 0, limit_resets: liveness.resetsInFlight(runnerId) },
    runs: live.map(withActiveTarget).map((run) => ({
      id: run.id,
      agent: run.agent,
      at_work: isRunAtWork(run.status),
      task: run.taskNumber === null ? null : taskRef(run.taskNumber),
      conversation_id: run.targetConversationId,
    })),
  };
}

/** Rename by id and merge only the settings supplied. The next pass uses them without interrupting live Runs. */
export async function updateRunner(
  db: DbPool,
  caller: Actor,
  runnerId: string,
  options: UpdateRunnerBody,
  liveness: RunnerLiveness,
): Promise<RunnerResponse> {
  requireOwner(caller);
  const { name, runtime_change, ...others } = options;
  const settings = runtime_change !== undefined || Object.values(others).some((value) => value !== undefined);
  if (name === undefined && !settings) throw new InvalidRequestError("Give a name, task_slots, idle_stop_minutes, runtime_change, claude_default_account or open.");
  return db.transaction(async (tx) => {
    if (name !== undefined) {
      const [current] = await tx.select({ name: runners.name }).from(runners).where(eq(runners.id, runnerId));
      if (current === undefined) throw new RunnerNotFoundError("No such computer.");
      if (current.name === name && !settings) throw new InvalidRequestError(`The computer is called ${name} already.`);
      await claimRunnerName(tx, name, runnerId);
    }
    const [updated] = await tx
      .update(runners)
      .set({
        ...(name === undefined ? {} : { name }),
        ...(settings ? { config: await runnerSettings(tx, runnerId, options) } : {}),
      })
      .where(eq(runners.id, runnerId))
      .returning(runnerColumns);
    if (updated === undefined) throw new RunnerNotFoundError("No such computer.");
    return { runner: runnerDto(updated, await runnerAgents(tx, runnerId, runtime_change), liveness, true) };
  });
}

/**
 * Keep the last successful device, memory and disk readings independently. Only memory and disk age. The repositories are
 * always what the daemon says now: one that says none, being older, has none known.
 */
export async function recordRunnerMachine(db: DbPool, runnerId: string, frame: RunnerMachineFrame, now: Date = new Date()): Promise<void> {
  const readAt = now.toISOString();
  const reading: RunnerMachineReading = {
    ...(frame.device === undefined ? {} : { device: frame.device }),
    ...(frame.memory === null ? {} : { memory: { total: frame.memory.total, available: frame.memory.available, read_at: readAt } }),
    ...(frame.disk === null
      ? {}
      : { disk: { path: frame.disk.path, total: frame.disk.total, used: frame.disk.used, free: frame.disk.free, read_at: readAt } }),
    ...(frame.repositories === undefined ? {} : { repositories: frame.repositories }),
  };
  await db
    .update(runners)
    .set({ machine: sql`(coalesce(${runners.machine}, '{}'::jsonb) - 'repositories') || ${JSON.stringify(reading)}::jsonb` })
    .where(eq(runners.id, runnerId));
}

/** Keeps what the runner's daemon says its runtimes offer, for choosing an agent's model and effort. */
export async function recordRuntimeModels(db: DbPool, runnerId: string, runtimes: Readonly<Record<string, RuntimeCatalogDto>>): Promise<void> {
  await db.update(runners).set({ runtimeModels: { ...runtimes } }).where(eq(runners.id, runnerId));
}
