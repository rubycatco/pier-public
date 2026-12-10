/**
 * Pure single-line summary logic for pending `pier wake` entries (`<Wakes>`),
 * keeping the composer footer compact by default while surfacing how many
 * returns are scheduled and who comes back soonest.
 */

import { describeStoredEvery, type WakeDto } from "@pier/shared/protocol";

export interface WakesSummary {
  readonly count: number;
  /** Ordered soonest `due_at` first (ties broken by ascending `number`). */
  readonly ordered: readonly WakeDto[];
  readonly soonest: WakeDto;
  readonly headline: string;
  readonly detail: string | undefined;
  readonly title: string;
}

const collapseLine = (text: string): string => text.replace(/\s+/g, " ").trim();

/** Orders pending wakes soonest `due_at` first, breaking ties by ascending wake `number`. */
export function sortWakesSoonestFirst(wakes: readonly WakeDto[]): WakeDto[] {
  return wakes.toSorted((one, other) => {
    const a = Date.parse(one.due_at);
    const b = Date.parse(other.due_at);
    const diff = a - b;
    if (Number.isFinite(diff) && diff !== 0) return diff;
    if (Number.isNaN(a) !== Number.isNaN(b)) return Number.isNaN(a) ? 1 : -1;
    return one.number - other.number;
  });
}

/** After when a wake comes due next: the rule it comes back by, such as `, then every day at 00:20 UTC`; empty for one that comes due once. */
export const thenEvery = (wake: Pick<WakeDto, "every">): string =>
  wake.every === undefined || wake.every === null ? "" : `, then ${describeStoredEvery(wake.every)}`;

/**
 * The wakes that come back by a rule, for Manage: by agent, then soonest first. Those that come due once are left
 * out; they are shown in their conversations.
 */
export function repeatingWakes(wakes: readonly WakeDto[]): WakeDto[] {
  const repeating = wakes.filter((wake) => wake.every !== undefined && wake.every !== null);
  // A stable sort keeps each agent's wakes soonest first.
  return sortWakesSoonestFirst(repeating).toSorted((one, other) => one.agent_handle.localeCompare(other.agent_handle));
}

/**
 * Summarizes 1 or more pending wakes for a conversation into a compact single
 * line, ordering soonest return first. Returns `undefined` when `wakes` is empty.
 */
export function summarizeWakes(
  wakes: readonly WakeDto[],
  formatAt: (iso: string) => string,
): WakesSummary | undefined {
  if (wakes.length === 0) return undefined;

  const ordered = sortWakesSoonestFirst(wakes);
  const soonest = ordered[0];
  if (soonest === undefined) return undefined;

  const soonestAt = formatAt(soonest.due_at);
  const cleanReason = collapseLine(soonest.reason);

  if (ordered.length === 1) {
    const headline = `@${soonest.agent_handle} comes back at ${soonestAt}${thenEvery(soonest)}`;
    const detail = cleanReason !== "" ? cleanReason : undefined;
    return {
      count: 1,
      ordered,
      soonest,
      headline,
      detail,
      title: detail === undefined ? headline : `${headline} — ${detail}`,
    };
  }

  const headline = `${ordered.length} scheduled returns · next @${soonest.agent_handle} at ${soonestAt}`;
  const otherHandles: string[] = [];
  for (const wake of ordered.slice(1)) {
    if (wake.agent_handle !== soonest.agent_handle && !otherHandles.includes(wake.agent_handle)) {
      otherHandles.push(wake.agent_handle);
    }
  }

  let detail: string | undefined;
  if (otherHandles.length > 0) {
    const shown = otherHandles.slice(0, 2).map((handle) => `@${handle}`).join(", ");
    const rest = otherHandles.length > 2 ? ` +${otherHandles.length - 2}` : "";
    detail = `also ${shown}${rest}`;
  } else if (cleanReason !== "") {
    detail = cleanReason;
  }

  const scheduleList = ordered.map((wake) => `@${wake.agent_handle} at ${formatAt(wake.due_at)}`).join(", ");
  return {
    count: ordered.length,
    ordered,
    soonest,
    headline,
    detail,
    title: `${ordered.length} scheduled returns: ${scheduleList}`,
  };
}
