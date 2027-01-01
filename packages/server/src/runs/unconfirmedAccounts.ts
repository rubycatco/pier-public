/**
 * Turns that did not begin because Claude Code did not say who is signed in to their account (T-2713, docs/DESIGN.md §4.5).
 *
 * That is a computer too busy to answer, and no failure of the turn's: the Run ends and the turn is kept to be done again
 * (`keepForRetry`), in the same session, but not at once, as the answer is as late a moment after. Its place, the agent and
 * the conversation, waits a minute and holds no slot meanwhile; the agent's other conversations and all other agents go on.
 * How often in a row is not counted: an account that says nothing for long is reported so by its daemon, and then waited for.
 *
 * Kept in memory: a server that starts anew tries again a little sooner, and nothing else is lost.
 */

import { eq } from "drizzle-orm";

import { OWN_CLAUDE_ACCOUNT } from "@pier/shared/protocol";

import type { DbPool } from "../db/client.ts";
import { runs } from "../db/schema.ts";
import { credentialOfRun } from "./credentialLimits.ts";
import type { WaitCause } from "./waitingWakes.ts";

const AGAIN_AFTER_MS = 60_000;

interface Place {
  readonly agentId: string;
  readonly conversationId: string;
}
type Unconfirmed = Extract<WaitCause, { reason: "account_unavailable" }> & { readonly until: Date };

const placeOf = ({ agentId, conversationId }: Place): string => `${agentId} ${conversationId}`;

export function createUnconfirmedAccounts(db: DbPool, now: () => Date) {
  const held = new Map<string, Unconfirmed>();
  return {
    /** The Run was refused for it: what it was to do waits from now on. */
    async refused(runId: string): Promise<void> {
      const { run, credential } = await db.transaction(async (tx) => {
        const [found] = await tx
          .select({ agentId: runs.agentId, conversationId: runs.targetConversationId, sessionStart: runs.sessionStart, sessionId: runs.runtimeSessionId })
          .from(runs)
          .where(eq(runs.id, runId));
        return { run: found, credential: await credentialOfRun(tx, runId) };
      });
      if (run?.conversationId == null || credential === undefined) return;
      // It was to go on with another account's session (runLifecycle.ts `neverCarried`): which of the two was not confirmed is not said.
      const eitherOf = run.sessionStart === "resumed" && run.sessionId === null;
      held.set(placeOf({ agentId: run.agentId, conversationId: run.conversationId }), {
        reason: "account_unavailable",
        runnerId: credential.runnerId,
        runtime: credential.runtime,
        ...(eitherOf ? {} : { account: credential.account ?? OWN_CLAUDE_ACCOUNT }),
        obstacle: "unknown",
        until: new Date(now().getTime() + AGAIN_AFTER_MS),
      });
    },
    /** What waits for it now, by place. Those whose time has come are forgotten. */
    waits(): (place: Place) => WaitCause | undefined {
      for (const [place, { until }] of held) if (until <= now()) held.delete(place);
      return (place) => held.get(placeOf(place));
    },
  };
}
