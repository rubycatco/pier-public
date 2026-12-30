/**
 * One calendar day of the workspace in numbers and lists, for the owner to look back on (T-2175):
 * `GET /api/recap?day=YYYY-MM-DD&tz=<IANA zone>`, for the owner signed in to the web page only. The server says what
 * happened; what of it is worth a sentence is the page's.
 *
 * Every conversation counts in the numbers. A Task, title or conversation the owner does not see is never named. It is
 * left out of a ranking. In `decisions`, `done` and `merged`, whose lengths are numbers too, it stays as an entry with
 * the hour it was in for its `at`, what was decided, and null for all the rest.
 *
 * A turn is one turn of an agent's Run ("job" on the page), from when the server heard it start to when its daemon says
 * it ended, waiting for a command included. A turn cut short before its end was reported is not counted, on any day.
 */

/** A part the server has no whole record of for the day is null, never zero. */
export interface RecapResponse {
  /** As asked, `YYYY-MM-DD`. */
  readonly day: string;
  readonly time_zone: string;
  readonly since: string;
  /** The day's end, or now when the day is today. */
  readonly until: string;
  /** When each hour of the day begins, those still to come too: 23 or 25 of them when the clocks change. */
  readonly hours: readonly string[];
  /**
   * The names of the channels with the most running time, three at most, without their `#`. A `channel` below is an
   * index into it, null for all the rest. A thread, Task or Doc counts as its channel. Empty when `jobs` is null.
   */
  readonly channels: readonly string[];
  /** Null when the running time of the day's turns is not on record, also when every one of them came to no time. */
  readonly jobs: RecapJobs | null;
  readonly tokens: RecapTokens | null;
  /** What the owner approved or declined, in Tasks and in messages, oldest first. */
  readonly decisions: readonly RecapDecision[];
  /** The Tasks the day closed as done, oldest first. */
  readonly done: readonly RecapDone[];
  /** The pull requests Pier recorded as merged, by a Task's watch or in a channel that follows the repository, oldest first. */
  readonly merged: readonly RecapMerged[] | null;
  /** Null for a day whose wake records are not all kept any more, like `waits`: only today and the six days before have them. */
  readonly calls: RecapCalls | null;
  readonly waits: RecapWaits | null;
}

export interface RecapTask {
  readonly ref: string;
  readonly title: string;
}

export interface RecapDecision {
  readonly at: string;
  readonly decision: "approved" | "declined";
  readonly asked_by: string | null;
  /** Where it was asked (`T-42`, `#dev:12`, `@keel`), with the Task's title or the request's first line. Null when not seen: then who asked is not said either. */
  readonly about: { readonly target: string; readonly title: string } | null;
  readonly channel: number | null;
}

export interface RecapDone {
  readonly at: string;
  readonly assignee: string | null;
  /** Null when not seen: then its assignee is not said either. */
  readonly task: RecapTask | null;
  readonly channel: number | null;
}

export interface RecapMerged {
  /** When Pier first recorded the merge, some minutes after it. One recorded on both sides of midnight is the first day's. */
  readonly at: string;
  /** Null when only a conversation not seen has it. `repo` is `owner/name` in lower case; `title` is known where a channel follows the repository. */
  readonly pr: { readonly repo: string; readonly number: number; readonly url: string; readonly title: string | null } | null;
  /** The Task it belongs to; null when none does, or not seen. */
  readonly task: RecapTask | null;
  readonly channel: number | null;
}

export interface RecapJobs {
  /** Turns that ran in some part of the day. */
  readonly turns: number;
  /** Their time within the day, added up: an hour with three at once counts three hours. */
  readonly running_ms: number;
  /** How many ran at once on average, between `since` and `until`. */
  readonly mean: number;
  /** The most that ran at once, and when that was first so. Null when none ran. */
  readonly peak: { readonly jobs: number; readonly at: string } | null;
  /** The most agents at work at once. */
  readonly peak_agents: number;
  /** One for each of `hours`; null for one still to come. One under way is measured so far. */
  readonly by_hour: readonly (RecapHour | null)[];
  /** Every agent that had a turn, by running time, longest first. */
  readonly agents: readonly RecapAgentAtWork[];
  /** The six longest by running time. A turn is of the Task whose workroom it was for, whoever took it. */
  readonly tasks: readonly (RecapTask & { readonly running_ms: number })[];
  /** Ten minutes or more with no turn recorded; empty when `partial`. */
  readonly quiet: readonly { readonly from: string; readonly to: string }[];
  /**
   * The longest turn that ended in the day, in full even when it began the day before; today also one still going
   * (`ended_at` null). `target` is null when not seen.
   */
  readonly longest: { readonly handle: string; readonly target: string | null; readonly ms: number; readonly ended_at: string | null } | null;
  /**
   * Some turns of the day are not on record and not counted, as a Run keeps only its last thousand; or some that ended in
   * it have no start on record, and count as turns that took no time.
   */
  readonly partial: boolean;
}

export interface RecapHour {
  /** Turns at once on average. */
  readonly mean: number;
  readonly most: number;
  /** Agents with a turn at some time in the hour. */
  readonly agents: number;
  /** `mean` by channel: one for each of `channels`, then one for all the rest. */
  readonly by_channel: readonly number[];
}

export interface RecapAgentAtWork {
  readonly handle: string;
  readonly turns: number;
  /** Turns at the same time each count, as in `RecapJobs.running_ms`. */
  readonly running_ms: number;
  /** For each of `hours`, the milliseconds with at least one turn going on: an hour at most, 0 for one still to come. */
  readonly by_hour: readonly number[];
}

/**
 * What was used in the day, the same as the day's total in `WorkspaceUsageResponse`: turns count whole on the day they
 * ended. Headless panels are in `total` and `cache_read`, and are no agent's.
 */
export interface RecapTokens {
  /** Input, what was read from the cache included, and output. */
  readonly total: number;
  /** What of it was read from the cache, as far as the runtimes said; null when none did. */
  readonly cache_read: number | null;
  /**
   * Every agent that spent some, most first. `usual_share` (0 to 1) is the average of its shares of the six days before;
   * null when one of them has no whole record.
   */
  readonly agents: readonly { readonly handle: string; readonly tokens: number; readonly usual_share: number | null }[];
  /** The six largest. A turn is of the Task whose workroom it was for, whoever took it. */
  readonly tasks: readonly (RecapTask & { readonly tokens: number })[];
  /** Some turns around the day's beginning or end are not on record: a part of what they spent may count on the wrong side of it. */
  readonly partial: boolean;
}

/**
 * Messages an agent was handed in the day because they called on it, each once for each agent. What it wrote to itself,
 * what Pier said, and what it had read by itself before Pier handed it over, are not among them.
 */
export interface RecapCalls {
  readonly between_agents: number;
  readonly by_people: number;
  /** The six largest, as the lists below. `a` called `b` at least as often as `b` called `a`; `places` counts the Tasks, Docs, channels and direct conversations it was in. */
  readonly pairs: readonly { readonly a: string; readonly b: string; readonly a_to_b: number; readonly b_to_a: number; readonly places: number }[];
  /** Agents by how many messages of theirs reached other agents. */
  readonly callers: readonly RecapCallCount[];
  /** Agents by how many messages of other agents reached them. */
  readonly called: readonly RecapCallCount[];
  readonly called_by_people: readonly RecapCallCount[];
}

export interface RecapCallCount {
  readonly handle: string;
  readonly calls: number;
}

export interface RecapWaits {
  /**
   * Messages that first waited for an agent in the day and were handed to it since, or shown along with another: each once
   * for each agent, by the first reason it waited for, which may have changed meanwhile. One the agent read by itself
   * before that is left out, as when it did is not known. Most messages first.
   */
  readonly reasons: readonly {
    /** One of `WAKE_TRACE_WAIT_REASONS`; `no_slot` also holds `no_task_slot`. */
    readonly reason: string;
    readonly messages: number;
    readonly median_ms: number;
    readonly longest_ms: number;
    readonly longest_target: string | null;
  }[];
  /**
   * Of those, the ones that waited over ten minutes because the agent was at work, by agent, most first: `elsewhere` in
   * another conversation (`busy`), `here` in the message's own (`turn_in_flight`).
   */
  readonly over_ten_minutes: readonly {
    readonly handle: string;
    readonly elsewhere: number;
    readonly here: number;
    readonly longest_ms: number;
    readonly longest_target: string | null;
  }[];
  /** Messages that woke nobody, being too many hops from a person's. `example` is where most of them were, of the conversations seen. */
  readonly hop_limited: { readonly messages: number; readonly agents: readonly { readonly handle: string; readonly messages: number }[]; readonly example: string | null };
  /** Runs that ended as failed. */
  readonly failed: { readonly jobs: number; readonly agents: readonly { readonly handle: string; readonly jobs: number }[] };
}
