/** What a daemon may say a person wrote on a Task's pull request (`PrFeedbackDto`, T-874). */

import { z } from "zod";

import { PR_FEEDBACK_BODY_MAX, PR_FEEDBACK_INLINE_COUNT, PR_FEEDBACK_INLINE_MAX, type PrFeedbackDto } from "../protocol/index.ts";

/** A handle as an agent signs with it: what `HANDLE_PATTERN` allows, in any case. */
const signed = z.string().min(1).max(32).optional();
const url = z.string().min(1).max(500);

export const prFeedbackId = z.string().regex(/^(comment|review):\d{1,20}$/);

export const prFeedbackSchema = z.object({
  id: prFeedbackId,
  url,
  author: z.string().min(1).max(100),
  action: z.enum(["commented", "reviewed", "approved", "changes_requested"]),
  created_at: z.iso.datetime({ offset: true }),
  body: z.string().max(PR_FEEDBACK_BODY_MAX),
  cut: z.literal(true).optional(),
  signed,
  inline: z
    .array(
      z.object({
        path: z.string().max(500),
        line: z.number().int().min(0).nullable(),
        url,
        body: z.string().max(PR_FEEDBACK_INLINE_MAX),
        cut: z.literal(true).optional(),
        signed,
      }),
    )
    .max(PR_FEEDBACK_INLINE_COUNT)
    .optional(),
  more: z.number().int().min(1).optional(),
});

/**
 * The owner's part of a piece of feedback, or undefined when there is none to say (T-874): what is signed with the
 * handle of an agent, now or before (`signers`, lower case), is the agent's. A review whose text is an agent's is
 * the agent's; of one without text, only the inline comments that are not, and it is said without them only when
 * it approves or asks for changes. Both the daemon, which then carries nothing more of it, and the server decide so.
 */
export function ownersFeedback(each: PrFeedbackDto, signers: ReadonlySet<string>): PrFeedbackDto | undefined {
  const byAgent = (handle: string | undefined): boolean => handle !== undefined && signers.has(handle.toLowerCase());
  if (byAgent(each.signed)) return undefined;
  const inline = each.inline?.filter((one) => !byAgent(one.signed));
  const silent = each.body === "" && each.cut !== true && (inline?.length ?? 0) === 0 && each.more === undefined;
  if (silent && (each.action === "commented" || each.action === "reviewed")) return undefined;
  return inline === undefined || inline.length === each.inline?.length ? each : { ...each, inline };
}
