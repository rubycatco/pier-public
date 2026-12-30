/** What an owner changes of an agent in Manage, and what it is for, which itself, admin agents and the owner set (T-746). */
import { z } from "zod";

import {
  AGENT_DESCRIPTION_MAX_LENGTH,
  AGENT_PORTRAITS,
  AGENT_RUNTIMES,
  CLAUDE_ACCOUNT_LIMITS,
  HANDLE_PATTERN,
  RUNTIME_CATALOG_LIMITS,
  type SetAgentDescriptionBody,
  type UpdateAgentBody,
} from "../protocol/index.ts";

import { claudeAccountRefSchema } from "./claudeAccounts.ts";

/**
 * An agent's description as saved: line breaks as `\n`, trimmed, empty as null. Tabs and line breaks are kept; other
 * control characters are refused, as is anything over `AGENT_DESCRIPTION_MAX_LENGTH` characters.
 */
export const agentDescriptionSchema = z
  .string()
  .max(AGENT_DESCRIPTION_MAX_LENGTH * 4, `A description is at most ${AGENT_DESCRIPTION_MAX_LENGTH} characters.`)
  .transform((text) => text.replace(/\r\n?/g, "\n").trim())
  .refine((text) => [...text].length <= AGENT_DESCRIPTION_MAX_LENGTH, `A description is at most ${AGENT_DESCRIPTION_MAX_LENGTH} characters.`)
  // eslint-disable-next-line no-control-regex
  .refine((text) => !/[\u0000-\u0008\u000b-\u001f\u007f]/.test(text), "A description may hold line breaks, but no other control characters.")
  .nullable()
  .transform((text) => (text === null || text === "" ? null : text));

export const setAgentDescriptionBodySchema: z.ZodType<SetAgentDescriptionBody, unknown> = z.strictObject({
  description: agentDescriptionSchema,
});

export const updateAgentBodySchema: z.ZodType<UpdateAgentBody, unknown> = z.strictObject({
  // A new handle (T-752), with or without its `@`.
  handle: z
    .string()
    .trim()
    .transform((name) => name.replace(/^@/, ""))
    .pipe(z.string().regex(HANDLE_PATTERN, 'Use 1 to 32 lower-case letters, digits, "-" or "_", starting with a letter or digit.'))
    .optional(),
  runtime: z.enum(AGENT_RUNTIMES).optional(),
  if_runtime: z.string().min(1).nullable().optional(),
  model: z.string().trim().min(1).max(RUNTIME_CATALOG_LIMITS.id).nullable().optional(),
  effort: z.string().trim().min(1).max(RUNTIME_CATALOG_LIMITS.effort).nullable().optional(),
  runner: z.string().min(1).max(100).optional(),
  claude_accounts: z
    .array(claudeAccountRefSchema)
    .max(CLAUDE_ACCOUNT_LIMITS.per_agent)
    .refine((order) => new Set(order.map(({ name }) => name)).size === order.length, "Name each Claude account once.")
    .optional(),
  role: z.enum(["admin", "member"]).optional(),
  description: agentDescriptionSchema.optional(),
  avatar_seed: z.enum(AGENT_PORTRAITS).nullable().optional(),
}).refine(
  body => body.if_runtime === undefined || (body.runtime === undefined && (body.model !== undefined || body.effort !== undefined)),
  "Use if_runtime only to edit a model or effort without switching runtimes.",
);
