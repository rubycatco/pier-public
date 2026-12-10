/**
 * An agent's own wake at a later time, and what is said when a wake is stopped
 * by the limit on agents waking agents (docs/DESIGN.md §4.5).
 *
 * `pier wake --in 10m "look at the review"`: once, at that time, the agent is
 * woken in the conversation it set the wake in, and given its reason back.
 */

import type { ConversationDto } from "./index.ts";

/** A reason is quoted in three lines of the conversation and given back to the agent, so it is kept short. */
export const MAX_WAKE_REASON_LENGTH = 500;

/** A wake that has neither come due nor been called off. */
export interface WakeDto {
  /** What it is called: `pier wake cancel 12`. */
  readonly number: number;
  readonly agent_handle: string;
  /** Where the agent comes back to. */
  readonly conversation: ConversationDto;
  readonly due_at: string;
  readonly reason: string;
  readonly created_at: string;
}

/** `POST /api/wakes`: an agent, from a Run, plans to come back to the conversation that Run is in. */
export interface SetWakeBody {
  readonly in_seconds: number;
  readonly reason: string;
}

/** `POST /api/wakes` and `POST /api/wakes/:number/cancel` */
export interface WakeResponse {
  readonly wake: WakeDto;
  /**
   * `POST /api/wakes` only: the agent's other wakes still to come in the same conversation, soonest first, so
   * that it sees what it may no longer need. Absent from an older server.
   */
  readonly others?: readonly WakeDto[];
}

/**
 * `GET /api/wakes[?conversation=<target>]`: the wakes still to come, soonest first. An agent is shown its
 * own; a person, those of every agent in the conversations the person sees.
 */
export interface WakesResponse {
  readonly wakes: readonly WakeDto[];
}

/**
 * Agents that a message, or what happened to a Task, would have woken and did not: it is `hop` hops of agents
 * waking agents away from a person's message, and the count has reached `limit`.
 */
export interface NotWoken {
  readonly handles: readonly string[];
  readonly hop: number;
  /**
   * The limit that kept them from waking. Below `task_limit` it is the one for what agents say, and changes to
   * Tasks still wake; at `task_limit` nothing does.
   */
  readonly limit: number;
  /**
   * From this hop on, changes to Tasks (giving one, asking, answering, reopening) wake no agents either. Absent
   * from an older server, where one limit held for everything.
   */
  readonly task_limit?: number;
}

const UNITS = { d: 86_400, h: 3_600, m: 60, s: 1 } as const;

/** Seconds in a length of time written as `90s`, `10m`, `2h`, `1h30m` or `1d`; undefined for anything else. */
export function secondsIn(text: string): number | undefined {
  const parts = /^(?:(\d{1,6})d)?(?:(\d{1,6})h)?(?:(\d{1,6})m)?(?:(\d{1,6})s)?$/.exec(text.trim().toLowerCase());
  if (parts === null || parts[0] === "") return undefined;
  const [, days = "0", hours = "0", minutes = "0", seconds = "0"] = parts;
  return Number(days) * UNITS.d + Number(hours) * UNITS.h + Number(minutes) * UNITS.m + Number(seconds) * UNITS.s;
}

/** A length of time in its two largest units, such as `1 h 30 min`, `10 min` or `45 s`. */
export function formatDuration(seconds: number): string {
  const whole = Math.max(0, Math.round(seconds));
  const parts = [
    [Math.floor(whole / UNITS.d), "d"],
    [Math.floor((whole % UNITS.d) / UNITS.h), "h"],
    [Math.floor((whole % UNITS.h) / UNITS.m), "min"],
    [whole % UNITS.m, "s"],
  ] as const;
  const first = parts.findIndex(([count]) => count > 0);
  if (first === -1) return "0 s";
  return parts
    .slice(first, first + 2)
    .filter(([count]) => count > 0)
    .map(([count, unit]) => `${count} ${unit}`)
    .join(" ");
}

/**
 * Why a message or change this many hops from a person's message wakes no agent, after "this is hop n since a
 * person's message, and": the limit that held, and what still wakes beyond it.
 */
export function hopLimitReason(limit: number, taskLimit: number | undefined): string {
  if (taskLimit === undefined) return `from hop ${limit} on agents wake no agents`;
  if (limit >= taskLimit) return `from hop ${taskLimit} on nothing agents do wakes an agent, changes to Tasks included`;
  return `from hop ${limit} on what agents say wakes no agents; changes to Tasks (giving one, asking, answering, reopening) still do below hop ${taskLimit}`;
}

/** What a receipt says when what was sent or done did not wake the agents it would have. */
export function formatNotWoken({ handles, hop, limit, task_limit }: NotWoken): string {
  const names = handles.map((handle) => `@${handle}`).join(", ");
  return `${names} ${handles.length === 1 ? "is" : "are"} not woken by it: this is hop ${hop} since a person's message, and ${hopLimitReason(limit, task_limit)}. A person's message starts the count over.`;
}
