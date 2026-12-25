/**
 * OAR's events and control records as the daemon reads them: which are a session's own, and which of those decide its
 * state (runtimeSession.ts `RuntimeEvent`).
 */

import type { DeliverResult, Event, RawEvent } from "@botiverse/oar/browser";

import type { RuntimeEvent, TurnOutcome } from "./runtimeSession.ts";

/**
 * Whether the event is the root agent's of this session. Sub-agents report their own turns and compactions, and so
 * do the child threads of a Codex session: theirs come with the root's empty path, under their own session's id.
 */
export const isRootEvent = (event: Pick<Event, "agentPath" | "sessionId">, sessionId: string): boolean =>
  event.agentPath.length === 0 && event.sessionId === sessionId;

/** Whether OAR holds this queued delivery in its adapter queue until it dispatches a `prompt` carrying its `inputId`. */
export const isAdapterQueued = (result: DeliverResult): boolean =>
  result.landed === "queued" && result.result.response.body.kind === "accepted" && result.result.response.body.queued === "adapter";

/**
 * The runtimes seen to say when they have read input steered into a turn, and to keep in the conversation what they said
 * so of (T-1800): Claude Code does once the command it runs has ended, Codex at once. The rest count as reading it when they
 * take it: Pi's word for it names no input, and the others were not tried.
 */
const SAY_WHEN_READ: readonly string[] = ["claude", "codex"];

/** Whether the input joined the running turn of a runtime that has not read it yet, and will say when it has. */
export const saysWhenRead = (result: DeliverResult, runtimeId: string): boolean => result.landed === "steered" && SAY_WHEN_READ.includes(runtimeId);

function droppedOutcome(
  event: { readonly reason: "turn_interrupted" } | { readonly reason: "runtime_refused"; readonly failure?: string; readonly message?: string },
): TurnOutcome {
  return event.reason === "turn_interrupted"
    ? { kind: "aborted" }
    : {
        kind: "failed",
        failure: event.failure ?? "runtime_refused",
        reason: event.message ?? "The runtime refused the input.",
      };
}

/** A root event (`isRootEvent`) of session `sessionId` as Pier's, for those that decide its state. Exported for tests. */
export function runtimeEvent(event: Event, sessionId: string): RuntimeEvent | undefined {
  if (!isRootEvent(event, sessionId)) return undefined;
  switch (event.kind) {
    // A turn the runtime reports at work, also one it began itself. A prompt's `turn_started` is not one: the prompt
    // may yet be refused, and Pier's own are known from the prompt's answer.
    case "turn_active":
      return { kind: "turn_began", ...(event.inputId === undefined ? {} : { inputIds: [event.inputId] }) };
    // Codex and DeepSeek Harness report each user input a turn actually runs as a `turn_item`. Claude Code repeats
    // (`acknowledged`) each input once it is in the conversation, which says nothing about where a turn begins or ends.
    case "user_message":
      if (event.inputId === undefined) return undefined;
      if (event.evidence === "turn_item") return { kind: "turn_began", inputIds: [event.inputId] };
      return event.evidence === "acknowledged" ? { kind: "input_read", inputId: event.inputId } : undefined;
    case "input_dropped":
      return {
        kind: "input_dropped",
        outcome: droppedOutcome(event),
        ...(event.inputId === undefined ? {} : { inputId: event.inputId }),
      };
    case "turn_ended": {
      const { outcome } = event;
      const ran = event.inputIds === undefined ? {} : { inputIds: [...event.inputIds] };
      if (outcome.kind !== "failed") return { kind: "turn_ended", outcome: { kind: outcome.kind }, ...ran };
      const limit =
        outcome.failure === "quota"
          ? {
              ...(outcome.resetsAt === undefined ? {} : { resetsAt: outcome.resetsAt }),
              ...(outcome.rateLimitType === undefined ? {} : { limitType: outcome.rateLimitType }),
            }
          : {};
      return { kind: "turn_ended", outcome: { kind: "failed", failure: outcome.failure, reason: outcome.reason, ...limit }, ...ran };
    }
    case "compaction_ended":
      return { kind: "compaction_ended" };
    case "exited":
      return { kind: "exited", code: event.code };
    default:
      return undefined;
  }
}

/**
 * Watches a session's raw control records for prompts the adapter itself dispatches out of its queue (`carries`).
 * OAR's `events()` stream emits nothing when such a prompt is accepted, while `status()` already reports `running`
 * before dispatch (`T-1219`): only an accepted carried prompt begins that queued turn, and a rejected one without an
 * `input_dropped` frame drops its carried inputs.
 */
export function observeCarriedDispatches(
  session: { readonly id: string; readonly rawEvents?: (observer: (record: RawEvent) => void) => unknown },
  onEvent: (event: RuntimeEvent) => void,
): void {
  const carried = new Map<string, readonly string[]>();
  const droppedRequests = new Set<string>();
  session.rawEvents?.((record) => {
    if (!isRootEvent(record, session.id)) return;
    if (record.kind === "request" && record.direction === "toRuntime" && record.body.kind === "prompt" && record.body.carries?.length) {
      carried.set(record.id, [...record.body.carries]);
      return;
    }
    if (record.kind === "frame") {
      for (const body of record.body.events) {
        if (body.kind !== "input_dropped" || body.requestId === undefined) continue;
        droppedRequests.add(body.requestId);
        if (body.inputId !== undefined) continue;
        const inputIds = carried.get(body.requestId);
        if (inputIds === undefined) continue;
        const outcome = droppedOutcome(body);
        for (const inputId of inputIds) onEvent({ kind: "input_dropped", outcome, inputId });
      }
      return;
    }
    if (record.kind !== "response") return;
    const inputIds = carried.get(record.requestId);
    carried.delete(record.requestId);
    const alreadyDropped = droppedRequests.delete(record.requestId);
    if (inputIds === undefined) return;
    if (record.body.kind === "accepted") {
      onEvent({ kind: "turn_began", inputIds });
      return;
    }
    if (
      record.body.kind === "rejected" &&
      !alreadyDropped &&
      record.body.code !== "disposed" &&
      record.body.code !== "runtime_exited" &&
      record.body.code !== "session_released"
    ) {
      const outcome: TurnOutcome = { kind: "failed", failure: record.body.failure ?? record.body.code, reason: record.body.reason };
      for (const inputId of inputIds) onEvent({ kind: "input_dropped", outcome, inputId });
    }
  });
}
