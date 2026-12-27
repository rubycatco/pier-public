/**
 * What the Day recap points out above its charts (T-2175): facts, each by a rule with a threshold, so a day with nothing
 * out of the ordinary says nothing. None gives a cause the numbers do not show, and where the record has a gap none is
 * made from it.
 */
import type { RecapResponse } from "@pier/shared/protocol";

import { waitText } from "../tasks/boardMetrics.ts";
import { formatHourMinute } from "../time.ts";
import { shareText } from "./recap.ts";

/** Words, an agent by its handle, or a reference to open. */
export type Part = string | { readonly agent: string } | { readonly target: string };

export interface Finding {
  readonly id: string;
  readonly text: readonly Part[];
  readonly detail: readonly Part[];
}

/**
 * From how much on each is said. Set on the seven days up to 2026-12-27, so that none is said every day: what is so
 * every day is no news, and stands in the page's lists.
 */
export const THRESHOLDS = {
  /** Messages to one agent that waited over ten minutes. */
  waited: 20,
  /** Messages the hop limit kept from waking anyone. */
  hopLimited: 30,
  failed: 10,
  /** The longest pause of a day that had a job in every hour, when it is as short as this. */
  pauseMs: 30 * 60_000,
  /** An agent's share of the day's tokens, and how many times its usual share that is. */
  tokenShare: 0.4,
  tokenGrowth: 1.25,
  longTurnMs: 3 * 3_600_000,
  /** Calls between two agents, their share of all, and how many of them go the other way. */
  pairCalls: 50,
  pairShare: 0.6,
  pairBack: 10,
} as const;

/** What an agent's part of a count is called: `13 of them to @muse`, or all of them. */
const partOf = (count: number, whole: number): string => (count === whole ? "all of them" : `${count} of them`);

/** What may need a look: messages that waited or woke nobody, and runs that failed. */
export function looksWrong({ waits }: RecapResponse): Finding[] {
  if (waits === null) return [];
  const found: Finding[] = [];
  const slow = waits.over_ten_minutes
    .map((row) => ({ ...row, messages: row.elsewhere + row.here }))
    .filter(({ messages }) => messages >= THRESHOLDS.waited)
    .toSorted((one, other) => other.messages - one.messages);
  const [worst, second] = slow;
  if (worst !== undefined) {
    const reasons = [
      ...(worst.elsewhere > 0 ? [`${worst.elsewhere} because it was at work elsewhere`] : []),
      ...(worst.here > 0 ? [`${worst.here} because its last turn there was still running`] : []),
    ];
    found.push({
      id: "waited",
      text: [`${worst.messages} messages to `, { agent: worst.handle }, " waited over 10 minutes."],
      detail: [
        `At first, ${reasons.join(" and ")}. The longest waited ${waitText(worst.longest_ms)}`,
        ...(worst.longest_target === null ? [] : [" in ", { target: worst.longest_target }]),
        ".",
        ...(second === undefined ? [] : [` ${second.messages} messages to `, { agent: second.handle }, " also waited over 10 minutes."]),
      ],
    });
  }
  const { hop_limited: held, failed } = waits;
  const most = held.agents[0];
  if (held.messages >= THRESHOLDS.hopLimited) {
    found.push({
      id: "hop-limited",
      text: [`${held.messages} messages woke nobody`, ...(most === undefined ? [] : [`, ${partOf(most.messages, held.messages)} to `, { agent: most.handle }]), "."],
      detail: [
        "Agents had passed the work along up to the limit, where Pier stops waking them.",
        ...(held.example === null ? [] : [" One is in ", { target: held.example }, "."]),
      ],
    });
  }
  if (failed.jobs >= THRESHOLDS.failed) {
    const first = failed.agents[0];
    found.push({
      id: "failed",
      text: [`${failed.jobs} runs failed`, ...(first === undefined ? [] : [`, ${partOf(first.jobs, failed.jobs)} by `, { agent: first.handle }]), "."],
      detail: ["What went wrong is not looked into here."],
    });
  }
  return found;
}

/** What `looksWrong` counts but is too little to be pointed out, in plain words for the page's lists. */
export function alsoCounted({ waits }: RecapResponse): string | undefined {
  if (waits === null) return undefined;
  const { hop_limited: held, failed } = waits;
  const words = [
    ...(held.messages > 0 && held.messages < THRESHOLDS.hopLimited ? [`${held.messages} ${held.messages === 1 ? "message" : "messages"} woke nobody, as agents had passed the work along up to the limit.`] : []),
    ...(failed.jobs > 0 && failed.jobs < THRESHOLDS.failed ? [`${failed.jobs} ${failed.jobs === 1 ? "run" : "runs"} failed.`] : []),
  ];
  return words.length === 0 ? undefined : words.join(" ");
}

/** What was out of the ordinary, good or bad. */
export function standsOut({ jobs, tokens, calls }: RecapResponse, timeZone: string): Finding[] {
  const found: Finding[] = [];
  if (tokens !== null && !tokens.partial) {
    const grown = tokens.agents.find(({ tokens: spent, usual_share: usual }) => {
      const share = tokens.total > 0 ? spent / tokens.total : 0;
      return usual !== null && share >= THRESHOLDS.tokenShare && share >= usual * THRESHOLDS.tokenGrowth;
    });
    if (grown !== undefined) {
      const ran = jobs?.partial === false && jobs.running_ms > 0 ? jobs.agents.find(({ handle }) => handle === grown.handle) : undefined;
      found.push({
        id: "tokens",
        text: [{ agent: grown.handle }, ` used ${shareText(grown.tokens, tokens.total)} of all tokens, against ${shareText(grown.usual_share!, 1)} on the six days before.`],
        detail: ran === undefined ? [] : [`It had ${shareText(ran.running_ms, jobs!.running_ms)} of the running time.`],
      });
    }
  }
  const pair = calls?.pairs[0];
  if (calls != null && pair !== undefined) {
    const { a, b, a_to_b: there, b_to_a: back, places } = pair;
    const both = there + back;
    if (both >= THRESHOLDS.pairCalls && both >= calls.between_agents * THRESHOLDS.pairShare && Math.min(there, back) >= THRESHOLDS.pairBack) {
      found.push({
        id: "pair",
        text: [{ agent: a }, " and ", { agent: b }, ` called each other ${both} times, ${shareText(both, calls.between_agents)} of all calls between agents.`],
        detail: [`That was in ${places} ${places === 1 ? "Task or conversation" : "Tasks and conversations"}.`],
      });
    }
  }
  const longest = jobs?.longest;
  if (longest != null && longest.ms >= THRESHOLDS.longTurnMs) {
    found.push({
      id: "long-turn",
      text: ["One turn of ", { agent: longest.handle }, `${longest.ended_at === null ? " has run" : " ran"} for ${waitText(longest.ms)}.`],
      detail: [
        ...(longest.target === null ? ["It"] : ["In ", { target: longest.target }, ", it"]),
        longest.ended_at === null ? " is still going." : ` ended at ${formatHourMinute(longest.ended_at, timeZone)}.`,
        " The time a turn waits for a command or a test counts too.",
      ],
    });
  }
  // Work around the clock: a job in every hour, and hardly a pause.
  const pause = jobs?.partial === false ? jobs.quiet.toSorted((one, other) => length(other) - length(one))[0] : undefined;
  if (pause !== undefined && jobs!.by_hour.every((hour) => hour !== null && hour.mean > 0) && length(pause) <= THRESHOLDS.pauseMs) {
    found.push({
      id: "quiet",
      text: [`The longest time without a recorded turn was ${waitText(length(pause))}.`],
      detail: [`That was from ${formatHourMinute(pause.from, timeZone)} to ${formatHourMinute(pause.to, timeZone)}. Jobs ran in every hour.`],
    });
  }
  return found;
}

const length = ({ from, to }: { readonly from: string; readonly to: string }): number => Date.parse(to) - Date.parse(from);
