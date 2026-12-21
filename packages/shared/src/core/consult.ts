/** Zod schemas for `pier consult` and a channel's advisors (T-1386, protocol/consult.ts). */

import { z } from "zod";

import {
  ADVISOR_NAME_PATTERN,
  ISOLATED_PANEL_RUNTIMES,
  PANEL_LIMITS,
  PANEL_MODEL_PATTERN,
  RUNTIME_CATALOG_LIMITS,
  type ChannelAdvisorsBody,
  type ConsultRequestBody,
} from "../protocol/index.ts";

const advisorName = z.string().trim().regex(new RegExp(ADVISOR_NAME_PATTERN), {
  message: "An advisor's name is 1 to 24 lower-case letters, digits and -, starting with a letter or digit.",
});

/** The longest a file's name may be. */
const FILE_NAME_LENGTH = 300;
/** At most this many files go with one question. */
export const CONSULT_MAX_FILES = 20;

export const channelAdvisorsBodySchema: z.ZodType<ChannelAdvisorsBody, unknown> = z.strictObject({
  advisors: z
    .array(
      z.strictObject({
        id: z.uuid().optional(),
        name: advisorName.optional(),
        runtime: z.enum(ISOLATED_PANEL_RUNTIMES, {
          message: `An advisor runs ${ISOLATED_PANEL_RUNTIMES.slice(0, -1).join(", ")} or ${ISOLATED_PANEL_RUNTIMES.at(-1)}.`,
        }),
        model: z
          .string()
          .trim()
          .min(1)
          .max(RUNTIME_CATALOG_LIMITS.id)
          .regex(new RegExp(PANEL_MODEL_PATTERN), { message: "A model name starts with a letter or digit and has only letters, digits and . _ : / @ [ ] -." })
          .nullable()
          .optional(),
        effort: z.string().trim().min(1).max(RUNTIME_CATALOG_LIMITS.effort).regex(/^[A-Za-z0-9][A-Za-z0-9._-]*$/).nullable().optional(),
      }),
    )
    .max(PANEL_LIMITS.maxAdvisors, { message: `A channel has at most ${PANEL_LIMITS.maxAdvisors} advisors.` }),
});

export const consultRequestBodySchema: z.ZodType<ConsultRequestBody, unknown> = z
  .strictObject({
    question: z.string().trim().min(1, { message: "Ask a question." }),
    files: z
      .array(z.strictObject({ name: z.string().min(1).max(FILE_NAME_LENGTH), text: z.string() }))
      .max(CONSULT_MAX_FILES, { message: `Send at most ${CONSULT_MAX_FILES} files with one question.` })
      .optional(),
    advisors: z.array(advisorName).min(1).max(PANEL_LIMITS.maxAdvisors).optional(),
    all: z.boolean().optional(),
    new: z.boolean().optional(),
    idempotency_key: z.string().trim().min(1).max(200).optional(),
  })
  .refine((body) => !(body.all === true && body.advisors !== undefined), { message: "Name advisors or ask them all, not both." })
  .refine(
    (body) => body.question.length + (body.files ?? []).reduce((sum, file) => sum + file.name.length + file.text.length, 0) <= PANEL_LIMITS.consultQuestionLength,
    { message: `The question and its files together may be at most ${PANEL_LIMITS.consultQuestionLength} characters.` },
  );
