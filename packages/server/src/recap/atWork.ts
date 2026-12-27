/** A day's running time from its turns: how many ran at once, by hour, by agent and by channel (recap.ts). Pure. */

import type { RecapAgentAtWork, RecapHour, RecapJobs } from "@pier/shared/protocol";

/** No turn for this long is a quiet stretch of the day. */
const QUIET_MS = 10 * 60_000;

/** The day in milliseconds: `until` is its `end`, or now when the day is not over. */
export interface DaySpan {
  readonly since: number;
  readonly until: number;
  readonly end: number;
  /** When each hour begins, up to `end`. */
  readonly hours: readonly number[];
}

/** A turn that ran in the day, or ended in it. */
export interface Turn {
  readonly handle: string;
  /** Null once the conversation was deleted. */
  readonly conversationId: string | null;
  /** Null when not on record. */
  readonly start: number | null;
  /** Null while it goes on. */
  readonly end: number | null;
}

/** The part of a turn within the day; none when it took no time there. */
function within(turn: Turn, { since, until }: DaySpan): { readonly from: number; readonly to: number } | undefined {
  if (turn.start === null) return undefined;
  const from = Math.max(turn.start, since);
  const to = Math.min(turn.end ?? until, until);
  return from < to ? { from, to } : undefined;
}

/** How long the turn ran within the day. */
export function msWithin(turn: Turn, day: DaySpan): number {
  const part = within(turn, day);
  return part === undefined ? 0 : part.to - part.from;
}

/** The longest turn that ended in the day, whole; while the day is not over also one still going. */
export function longestOf(turns: readonly Turn[], day: DaySpan): { readonly turn: Turn; readonly ms: number } | undefined {
  let longest: { readonly turn: Turn; readonly ms: number } | undefined;
  for (const turn of turns) {
    if (turn.start === null || (turn.end === null ? day.until >= day.end : turn.end >= day.until)) continue;
    const ms = (turn.end ?? day.until) - turn.start;
    if (ms > (longest?.ms ?? 0)) longest = { turn, ms };
  }
  return longest;
}

const iso = (ms: number): string => new Date(ms).toISOString();

type AtWork = Pick<RecapJobs, "turns" | "running_ms" | "mean" | "peak" | "peak_agents" | "by_hour" | "agents" | "quiet" | "partial">;

/**
 * `channelOf` says which of `channels` a turn's conversation belongs to, `channels` itself for all the rest; `missing`,
 * whether other turns may have run in the day that are not on record.
 */
export function atWork(turns: readonly Turn[], day: DaySpan, channels: number, channelOf: (turn: Turn) => number, missing = false): AtWork {
  const agents = new Map<string, { turns: number; running: number; byHour: number[] }>();
  const changes = new Map<number, { readonly handle: string; readonly channel: number; readonly by: 1 | -1 }[]>();
  const change = (at: number, handle: string, channel: number, by: 1 | -1): void => {
    const here = changes.get(at);
    if (here === undefined) changes.set(at, [{ handle, channel, by }]);
    else here.push({ handle, channel, by });
  };
  let running = 0;
  for (const turn of turns) {
    const agent = agents.get(turn.handle) ?? { turns: 0, running: 0, byHour: day.hours.map(() => 0) };
    agents.set(turn.handle, agent);
    agent.turns += 1;
    const part = within(turn, day);
    if (part === undefined) continue;
    agent.running += part.to - part.from;
    running += part.to - part.from;
    const channel = channelOf(turn);
    change(part.from, turn.handle, channel, 1);
    change(part.to, turn.handle, channel, -1);
  }

  // From one moment something changed to the next, the hours' beginnings among them, as many run all the time.
  const hours = day.hours.map((from, index) => {
    const ms = Math.min(day.hours[index + 1] ?? day.end, day.until) - from;
    return ms <= 0 ? null : { ms, sum: 0, most: 0, agents: new Set<string>(), byChannel: Array.from({ length: channels + 1 }, () => 0) };
  });
  const moments = [...new Set([day.since, day.until, ...changes.keys(), ...day.hours.filter((at) => at < day.until)])].toSorted((a, b) => a - b);
  const going = new Map<string, number>();
  const inChannel = Array.from({ length: channels + 1 }, () => 0);
  const quiet: { from: number; to: number }[] = [];
  let jobs = 0;
  let peak: { jobs: number; at: number } | null = null;
  let peakAgents = 0;
  let hour = 0;
  for (const [index, at] of moments.entries()) {
    const next = moments[index + 1];
    if (next === undefined) break;
    for (const { handle, channel, by } of changes.get(at) ?? []) {
      jobs += by;
      inChannel[channel]! += by;
      const left = (going.get(handle) ?? 0) + by;
      if (left === 0) going.delete(handle);
      else going.set(handle, left);
    }
    while ((day.hours[hour + 1] ?? Infinity) <= at) hour += 1;
    const ms = next - at;
    if (jobs === 0) {
      const before = quiet.at(-1);
      if (before?.to === at) before.to = next;
      else quiet.push({ from: at, to: next });
      continue;
    }
    if (jobs > (peak?.jobs ?? 0)) peak = { jobs, at };
    peakAgents = Math.max(peakAgents, going.size);
    const here = hours[hour];
    if (here == null) continue;
    here.sum += jobs * ms;
    here.most = Math.max(here.most, jobs);
    for (const [channel, count] of inChannel.entries()) here.byChannel[channel]! += count * ms;
    for (const handle of going.keys()) {
      here.agents.add(handle);
      agents.get(handle)!.byHour[hour]! += ms;
    }
  }

  const partial = missing || turns.some((turn) => turn.start === null);
  const length = day.until - day.since;
  return {
    turns: turns.length,
    running_ms: running,
    mean: length <= 0 ? 0 : running / length,
    peak: peak === null ? null : { jobs: peak.jobs, at: iso(peak.at) },
    peak_agents: peakAgents,
    by_hour: hours.map((each): RecapHour | null =>
      each === null ? null : { mean: each.sum / each.ms, most: each.most, agents: each.agents.size, by_channel: each.byChannel.map((sum) => sum / each.ms) },
    ),
    agents: [...agents]
      .map(([handle, agent]): RecapAgentAtWork => ({ handle, turns: agent.turns, running_ms: agent.running, by_hour: agent.byHour }))
      .toSorted((a, b) => b.running_ms - a.running_ms || b.turns - a.turns || a.handle.localeCompare(b.handle)),
    // A turn not on record, or with no start there, ran at a time nobody knows: then no stretch is known to be quiet.
    quiet: partial ? [] : quiet.filter(({ from, to }) => to - from >= QUIET_MS).map(({ from, to }) => ({ from: iso(from), to: iso(to) })),
    partial,
  };
}
