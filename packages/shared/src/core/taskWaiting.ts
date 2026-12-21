/** Validation of what a Task waiting for an answer or an approval offers: options, and questions asked at once (T-473). */

import { z } from "zod";

import {
  MAX_TASK_NOTE_LENGTH,
  MAX_TASK_WAITING_OPTION_DETAIL_LENGTH,
  MAX_TASK_WAITING_OPTION_LENGTH,
  MAX_TASK_WAITING_OPTIONS,
  MAX_TASK_WAITING_QUESTION_LENGTH,
  MAX_TASK_WAITING_QUESTIONS,
  MAX_TASK_WAITING_URGENT_LENGTH,
  MIN_TASK_WAITING_QUESTION_OPTIONS,
  TASK_DECISIONS,
  UUID_PATTERN,
  type TaskDecisionBody,
} from "../protocol/index.ts";

const waitingOption = z.strictObject({
  text: z.string().trim().min(1).max(MAX_TASK_WAITING_OPTION_LENGTH),
  decision: z.enum(TASK_DECISIONS).optional(),
  detail: z.string().trim().min(1).max(MAX_TASK_WAITING_OPTION_DETAIL_LENGTH).optional(),
});
const differentOptions = {
  check: (options: readonly { readonly text: string }[]) => new Set(options.map((option) => option.text)).size === options.length,
  message: "Each option says something different",
};

export const waitingOptions = z.array(waitingOption).max(MAX_TASK_WAITING_OPTIONS).refine(differentOptions.check, { message: differentOptions.message });

export const waitingQuestions = z
  .array(
    z.strictObject({
      text: z.string().trim().min(1).max(MAX_TASK_WAITING_QUESTION_LENGTH),
      detail: z.string().max(MAX_TASK_NOTE_LENGTH).refine((text) => text.trim() !== "", { message: "The question detail is empty" }).optional(),
      multi: z.literal(true).optional(),
      options: z
        .array(waitingOption)
        .min(MIN_TASK_WAITING_QUESTION_OPTIONS, `A question offers at least ${MIN_TASK_WAITING_QUESTION_OPTIONS} options to choose from`)
        .max(MAX_TASK_WAITING_OPTIONS)
        .refine(differentOptions.check, { message: differentOptions.message }),
    }),
  )
  .min(1)
  .max(MAX_TASK_WAITING_QUESTIONS);

/** Why a request to a person is urgent (T-699): one line, so it fits under the request's title. */
export const waitingUrgent = z
  .string()
  .trim()
  .min(1)
  .max(MAX_TASK_WAITING_URGENT_LENGTH)
  .refine((text) => !/[\r\n]/.test(text), { message: "Say why it is urgent in one line" });

export const taskDecisionBodySchema: z.ZodType<TaskDecisionBody> = z.strictObject({
  note: z.string().trim().min(1).max(MAX_TASK_NOTE_LENGTH).optional(),
  waiting_event_id: z.string().regex(UUID_PATTERN, "waiting_event_id is a message id").optional(),
});
