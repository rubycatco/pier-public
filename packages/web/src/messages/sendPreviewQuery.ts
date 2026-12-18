/**
 * The queries that hold whom a draft is for (sendPreview.ts), and which changes ask them again (timelineStore.ts).
 * The live updates load this with the first screen. The box to write in, in the shared chunk, may import only its
 * types: a value from here would make that chunk import the entry back (tests/webBundleBudget.test.ts).
 */

import type { SendPreviewResponse } from "@pier/shared/protocol";

/** The first part of the queries' keys: `["send-preview", previewKey(…)]`. */
export const SEND_PREVIEW = "send-preview";

/** What a preview query holds: the answer, with the key it was asked for. */
export interface HeldPreview {
  readonly key: string;
  readonly response: SendPreviewResponse;
}

/**
 * Whether something said in a conversation may change whom the draft of a held preview is for: something said where
 * it would be said or in the channel its thread is under (who joined or left it), anywhere while that conversation
 * does not exist yet (the first reply makes a thread), and anything while the first answer is on its way, so that
 * answer is followed up rather than kept.
 */
export function previewFollows(held: unknown, conversationId: string): boolean {
  if (typeof held !== "object" || held === null || !("response" in held)) return true;
  const { conversation_id: where, parent_conversation_id: under } = (held as HeldPreview).response;
  return where === undefined || where === conversationId || under === conversationId;
}
