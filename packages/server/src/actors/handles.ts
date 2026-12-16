/**
 * An actor's handles: the one it has, and, for an agent, those it had before it was renamed (`actors.former_handles`,
 * docs/DESIGN.md §3.2). Renaming works as renaming a channel does (conversations/channelNames.ts), except that an
 * agent keeps its old names for good, archived or not:
 *
 * - `@old` still names the agent everywhere a handle is looked up: mentions wake it, `pier send @old`, `@old:7` and
 *   `dm:a+old:7` reach the same direct conversation (which is keyed by actor ids), and a Task can be given to `@old`.
 *   Every such lookup goes through `actorNamed` / `actorsNamed`; `tests/handleLookups.test.ts` refuses a plain
 *   comparison with `actors.handle` in a `where`. Answers always give the current handle.
 * - No one else may take a name any actor has or had: a new agent, and another agent's rename, are refused it. An
 *   agent may rename back to one of its own old names; the list keeps it, so its first entry stays the first.
 * - The first handle an agent had (`runnerKeyOf`) is its key on runners: `run:start` sends it as `agent_handle`, so a
 *   daemon of any version keeps the agent's directory, memory and background processes where they were, and a session
 *   that began there goes on. A daemon that knows `current_handle` tells the session the handle it has now.
 * - The display name follows when it was the old handle; one of its own stays. Its avatar seed is left as it is: the
 *   web page draws an agent without one from its first handle (`former_handles[0]`, web agents/firstHandles.ts), so
 *   it looks as it did. Nothing else changes: no Run is ended, and Runs at work go on (their messages arrive by Run
 *   id, and what they write with the old name still reaches whom it named).
 *
 * Who renames: owners (`PATCH /api/agents/:handle` with `handle`), and admin agents by asking an owner to approve
 * (`pier agents set @x --handle <new> --task T-n`, tasks/waitingAction.ts). People are not renamed.
 *
 * Locks: who has which handle is decided under the transaction-level advisory lock `actor-handles`, which a transaction
 * that makes or renames an agent takes first, before any row (`lockActorHandles`): the owner's rename and making an
 * agent at their start, and approving a request to do either before the Task's row (tasks/decideTask.ts). So no one
 * holds a row while waiting for it, and it cannot close a cycle with the rows others lock, such as a request's Task
 * reading its agent `FOR SHARE`. Asking to make or rename an agent only checks the name, without the lock: the
 * approval checks it again. A Run starting reads the agent `FOR SHARE` (runs/orchestrator.ts), so it sends the handle
 * as it stands once the rename has committed.
 */

import { and, eq, inArray, ne, or, sql, type SQL } from "drizzle-orm";

import { HANDLE_PATTERN, isReservedHandle, reservedHandleRefusal } from "@pier/shared/protocol";

import type { DbTx } from "../db/client.ts";
import { actors } from "../db/schema.ts";
import { AgentNotFoundError, InvalidRequestError } from "../errors.ts";

export const HANDLE_RULE = 'Use 1 to 32 lower-case letters, digits, "-" or "_", starting with a letter or digit.';

/** The actor `handle` names: by the handle it has, or by one it had. */
export const actorNamed = (handle: string): SQL =>
  or(eq(actors.handle, handle), sql`${actors.formerHandles} @> ARRAY[${handle}]::text[]`) as SQL;

/** The actors any of `handles` names, now or before. */
export function actorsNamed(handles: readonly string[]): SQL {
  if (handles.length === 0) return sql`false`;
  const list = sql.join(
    handles.map((handle) => sql`${handle}`),
    sql`, `,
  );
  return or(inArray(actors.handle, [...handles]), sql`${actors.formerHandles} && ARRAY[${list}]::text[]`) as SQL;
}

/** Whether `name` is one of the actor's names, now or before. */
export const isNameOf = (actor: { readonly handle: string; readonly formerHandles: readonly string[] }, name: string): boolean =>
  actor.handle === name || actor.formerHandles.includes(name);

/** The agent's key on runners: the first handle it had. */
export const runnerKeyOf = (actor: { readonly handle: string; readonly formerHandles: readonly string[] }): string =>
  actor.formerHandles[0] ?? actor.handle;

/**
 * Serializes deciding who has which handle. Held until the transaction ends. Take it before the transaction locks any
 * row (see the header); taking it again is free.
 */
export async function lockActorHandles(tx: DbTx): Promise<void> {
  await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended('actor-handles', 0))`);
}

/**
 * Refuses `handle` when it is reserved, or an actor other than `except` has it now or had it. Without the lock: for a
 * request, which `claimHandle` checks again when it is carried out.
 */
export async function refuseTakenHandle(tx: DbTx, handle: string, options: { readonly except?: string } = {}): Promise<void> {
  if (isReservedHandle(handle)) throw new InvalidRequestError(reservedHandleRefusal(handle));
  const [holder] = await tx
    .select({ handle: actors.handle })
    .from(actors)
    .where(and(actorNamed(handle), options.except === undefined ? undefined : ne(actors.id, options.except)))
    .limit(1);
  if (holder === undefined) return;
  throw new InvalidRequestError(holder.handle === handle ? `@${handle} already exists.` : `@${handle} is taken: it is a former handle of @${holder.handle}.`);
}

/** `refuseTakenHandle` under the advisory lock; the caller makes the actor or renames it in the same transaction. */
export async function claimHandle(tx: DbTx, handle: string, options: { readonly except?: string } = {}): Promise<void> {
  await lockActorHandles(tx);
  await refuseTakenHandle(tx, handle, options);
}

export interface Renamed {
  readonly from: string;
  readonly to: string;
}

/**
 * Renames the agent `handle` names (now or before) to `to`. With `expected`, only while it is that agent and has that
 * handle still: an approved request does not undo a rename made since it was asked. The caller checks who may.
 */
export async function renameAgent(
  tx: DbTx,
  options: { readonly handle: string; readonly to: string; readonly expected?: { readonly id: string; readonly handle: string } | undefined },
): Promise<Renamed> {
  const asked = options.handle.trim().replace(/^@/, "").toLowerCase();
  const to = options.to.trim().replace(/^@/, "").toLowerCase();
  if (!HANDLE_PATTERN.test(to)) throw new InvalidRequestError(`"${to}" is not a valid handle. ${HANDLE_RULE}`);
  // The advisory lock before the row (see the header): the caller took it already when it locked rows before.
  await lockActorHandles(tx);
  const [agent] = await tx
    .select({ id: actors.id, handle: actors.handle, formerHandles: actors.formerHandles, displayName: actors.displayName })
    .from(actors)
    .where(and(options.expected === undefined ? actorNamed(asked) : eq(actors.id, options.expected.id), eq(actors.kind, "agent")))
    .for("update");
  if (agent === undefined) throw new AgentNotFoundError(`@${asked}`);
  if (options.expected !== undefined && agent.handle !== options.expected.handle) {
    throw new InvalidRequestError(`@${options.expected.handle} is called @${agent.handle} now: ask again.`);
  }
  if (agent.handle === to) throw new InvalidRequestError(`@${to} is called @${to} already.`);
  await claimHandle(tx, to, { except: agent.id });
  const formerHandles = agent.formerHandles.includes(agent.handle) ? agent.formerHandles : [...agent.formerHandles, agent.handle];
  await tx
    .update(actors)
    .set({
      handle: to,
      formerHandles,
      ...(agent.displayName === agent.handle ? { displayName: to } : {}),
    })
    .where(eq(actors.id, agent.id));
  return { from: agent.handle, to };
}
