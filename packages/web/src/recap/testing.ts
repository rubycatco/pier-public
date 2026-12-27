/** An invented day for the tests of the Day recap: 24 hours in UTC, with every part on record and nothing in it. */
import type { RecapJobs, RecapResponse, RecapWaits } from "@pier/shared/protocol";

const DAY = "2027-03-10";
export const at = (hour: number, minute = 0): string => new Date(Date.parse(`${DAY}T00:00:00Z`) + (hour * 60 + minute) * 60_000).toISOString();

export const QUIET_HOUR = { mean: 0, most: 0, agents: 0, by_channel: [0, 0] };

export const jobs = (part: Partial<RecapJobs> = {}): RecapJobs => ({
  turns: 0, running_ms: 0, mean: 0, peak: null, peak_agents: 0, by_hour: Array.from({ length: 24 }, () => QUIET_HOUR),
  agents: [], tasks: [], quiet: [], longest: null, partial: false, ...part,
});

export const waits = (part: Partial<RecapWaits> = {}): RecapWaits => ({
  reasons: [], over_ten_minutes: [], hop_limited: { messages: 0, agents: [], example: null }, failed: { jobs: 0, agents: [] }, ...part,
});

export const recap = (part: Partial<RecapResponse> = {}): RecapResponse => ({
  day: DAY, time_zone: "UTC", since: at(0), until: at(24), hours: Array.from({ length: 24 }, (_, hour) => at(hour)), channels: ["harbor"],
  jobs: jobs(), tokens: { total: 0, cache_read: 0, agents: [], tasks: [], partial: false }, decisions: [], done: [], merged: [],
  calls: { between_agents: 0, by_people: 0, pairs: [], callers: [], called: [], called_by_people: [] }, waits: waits(), ...part,
});
