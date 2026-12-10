/**
 * Pure single-line summary logic for pending `pier wake` entries (`<Wakes>`),
 * keeping the composer footer compact by default while surfacing how many
 * returns are scheduled and who comes back soonest.
 */

import type { WakeDto } from "@pier/shared/protocol";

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

/**
 * Summarizes 1 or more pending wakes for a conversation into a compact single
 * line, ordering soonest return first. Returns `undefined` when `wakes` is empty.
 */
export function summarizeWakes(
  wakes: readonly WakeDto[],
  formatAt: (iso: string) => string,
): WakesSummary | undefined {
  if (wakes.length === 0) return undefined;

  const ordered = wakes.toSorted((one, other) => {
    const diff = Date.parse(one.due_at) - Date.parse(other.due_at);
    return diff !== 0 ? diff : one.number - other.number;
  });
  const soonest = ordered[0];
  if (soonest === undefined) return undefined;

  const soonestAt = formatAt(soonest.due_at);
  const cleanReason = collapseLine(soonest.reason);

  if (ordered.length === 1) {
    const headline = `@${soonest.agent_handle} comes back at ${soonestAt}`;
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
