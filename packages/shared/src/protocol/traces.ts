/**
 * What became of a message that needs an agent, for the owner to look at (T-18), and for agents as far as they
 * may see (T-408): who it would wake, why nobody
 * was woken yet, which Run it was handed to, and what that Run's runtime then did with it.
 *
 * The server keeps one record per thing that happened, and links it to every message it answers. Records are
 * kept for a week. Nothing decides anything from them: what needs an agent is worked out anew each time.
 */

/**
 * What happened. The first group is the server's decision for an agent; the second, what a Run reported.
 *
 * - `waiting`: the agent is needed, and gets no Run yet. `reason` says why: one of `WAKE_TRACE_WAIT_REASONS`.
 *   Recorded when the reason for a message changes, not on every pass.
 * - `run_started`: a Run was created and given the messages; `delivery_seq` names that delivery. `detail.away` when it is on
 *   another computer than the agent's own, and `detail.passed_over` says why each other computer was not chosen (`PassedOver`).
 * - `delivered`: a live Run was given the messages. `detail.starts_turn` is true when it was at rest.
 * - `run_stopped`: a Run was ended without failing. `reason`: `other_conversation` (it waited in another
 *   conversation, and this one needs the agent), `other_model` (another was chosen for its Task), `task_closed`, `task_reassigned`, `requested` (a person, or
 *   a change to its Task, ended it), or what its daemon said (`idle`, `fenced`).
 * - `inbox_notice`: a Run at work was told in one line that the message is in the agent's inbox.
 * - `not_woken`: the message would have woken the agent, and was too many hops from a person's (`hop_limit`).
 * - `broadcast_unread_only`: nobody is woken by the message; it only counts as unread.
 * - `turn_start`, `turn_end`: a turn of the Run began or ended (`reason` is the outcome: ok, error, aborted).
 *   `turn_seq` numbers it, where the daemon says. A `turn_end`'s `delivery_seq` is how far the Run's turns were given.
 * - `received`: the runtime took the messages into a turn, shown in full (`run:received`). A message the delivery
 *   left out for its length caused the delivery and is not received.
 * - `failed`: the Run ended as failed. `detail.by` says who decided: `server` (its lease ran out, its daemon
 *   restarted, or a delivery to it was lost) or `runtime`.
 */
export const WAKE_TRACE_STEPS = [
  "waiting",
  "run_started",
  "delivered",
  "run_stopped",
  "inbox_notice",
  "not_woken",
  "broadcast_unread_only",
  "turn_start",
  "turn_end",
  "received",
  "failed",
] as const;
export type WakeTraceStep = (typeof WAKE_TRACE_STEPS)[number];

/**
 * Why an agent that is needed gets no Run yet.
 *
 * - `no_runner`: it has no runtime or no machine set.
 * - `runner_offline`: its machine is not connected, or is draining.
 * - `runtime_disabled`: the owner turned off the agent's runtime on its computer.
 * - `runner_paused`: its machine is connected but paused, by an owner or for an upgrade (`detail.by`).
 * - `backoff`: its last Run in the conversation failed; `detail.until` says when it is tried again.
 * - `usage_limit`: the account it uses waits for a limit.
 * - `account_unavailable`: the Claude account chosen for it cannot be used on its machine.
 * - `computer_unfit`: its Task has to start on a computer where it cannot; `detail.obstacle` says why.
 * - `no_slot`, `no_task_slot`: as many Runs as the machine allows are at work (for Tasks: as many as allowed for Tasks).
 * - `busy`: its one Run outside its Tasks is at work in another conversation.
 * - `turn_in_flight`: its Run here is at work, and what agents say waits for the turn to end.
 */
export const WAKE_TRACE_WAIT_REASONS = [
  "no_runner",
  "runner_offline",
  "runner_paused",
  "runtime_disabled",
  "backoff",
  "usage_limit",
  "account_unavailable",
  "computer_unfit",
  "no_slot",
  "no_task_slot",
  "busy",
  "turn_in_flight",
] as const;

export interface WakeTraceDto {
  readonly id: string;
  readonly at: string;
  readonly step: WakeTraceStep;
  readonly reason: string | null;
  /** The agent it is about; null for `broadcast_unread_only`. */
  readonly agent_handle: string | null;
  /** The conversation the agent was needed in, or the one the Run is for. */
  readonly conversation_id: string | null;
  /** That conversation as the viewer writes it (`#dev`, `T-18`), when the viewer may see it. */
  readonly conversation_target: string | null;
  /** The Run it is about; for `waiting`, the Run that holds the agent up (`busy`, `turn_in_flight`), if one does. */
  readonly run_id: string | null;
  /** For a delivery: its `delivery_seq`. For a `turn_end`: the `delivered_through` it reported. */
  readonly delivery_seq: number | null;
  readonly turn_seq: number | null;
  /** The messages it answers, oldest first: what needed the agent. Empty for what a Run reported of itself. */
  readonly source_message_ids: readonly string[];
  /**
   * For `run_started` and `delivered`: the `turn_end` of the turn that was given the delivery, once one ended
   * (the first of the Run's whose `delivery_seq` reached it). A delivery sent as a turn was ending goes to the next.
   */
  readonly given_to_turn_end_id?: string | null;
  readonly detail: Readonly<Record<string, unknown>>;
}

/**
 * Who reads the records: the owner, each as it was written; and agents, only the records of conversations they
 * may see, with a Run and its numbers only where they may see the Run's conversation, only the messages they may
 * see, the reason as a `DebugReportCode`, and of `detail` only flags, counts and codes, never words.
 */

/**
 * `GET /api/debug/messages/:id/trace` (the owner and agents): what the message led to, oldest first. The records linked to
 * it, and what the Runs it reached reported from then on: until the end of the turn that was given it, or to now
 * while no turn given it has ended. Empty for a message nothing was recorded of, as one older than a week.
 */
export interface MessageTraceResponse {
  readonly message: { readonly id: string; readonly conversation_id: string; readonly conv_seq: number };
  readonly traces: readonly WakeTraceDto[];
}

/**
 * `GET /api/debug/traces[?agent=<handle>][&conversation_id=<id>][&run_id=<id>][&before=<cursor>][&limit=<n>]`
 * (the owner and agents): the latest records, newest first. `next_before` continues the list; null at its end.
 */
export interface WakeTracesResponse {
  readonly traces: readonly WakeTraceDto[];
  readonly next_before: string | null;
}
