/**
 * OAR's events as the daemon reads them: which are a session's own, and which of those decide its state
 * (runtimeSession.ts `RuntimeEvent`).
 */

import type { Event } from "@botiverse/oar/browser";

import type { RuntimeEvent } from "./runtimeSession.ts";

/**
 * Whether the event is the root agent's of this session. Sub-agents report their own turns and compactions, and so
 * do the child threads of a Codex session: theirs come with the root's empty path, under their own session's id.
 */
export const isRootEvent = (event: Event, sessionId: string): boolean => event.agentPath.length === 0 && event.sessionId === sessionId;

/** A root event (`isRootEvent`) of session `sessionId` as Pier's, for those that decide its state. Exported for tests. */
export function runtimeEvent(event: Event, sessionId: string): RuntimeEvent | undefined {
  if (!isRootEvent(event, sessionId)) return undefined;
  switch (event.kind) {
    // A turn the runtime reports at work, also one it began itself. A prompt's `turn_started` is not one: the prompt
    // may yet be refused, and Pier's own are known from the prompt's answer.
    case "turn_active":
      return { kind: "turn_began" };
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
