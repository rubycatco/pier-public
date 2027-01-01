/** Schemas of what a runtime on a machine offers, and of the Claude accounts on it (protocol/claudeAccounts.ts). */

import { z } from "zod";

import { CLAUDE_ACCOUNT_LIMITS, CLAUDE_ACCOUNT_NAME, CLAUDE_ACCOUNT_PROBLEMS, RUNTIME_CATALOG_LIMITS } from "../protocol/index.ts";

import { runtimeExecSchema } from "./execSources.ts";

export const runtimeCatalogSchema = z.discriminatedUnion("status", [
  z.object({
    status: z.literal("ok"),
    models: z
      .array(
        z.object({
          id: z.string().min(1).max(RUNTIME_CATALOG_LIMITS.id),
          display_name: z.string().max(RUNTIME_CATALOG_LIMITS.id).optional(),
          effort_levels: z.array(z.string().min(1).max(RUNTIME_CATALOG_LIMITS.effort)).max(RUNTIME_CATALOG_LIMITS.effortLevels).optional(),
          default_effort: z.string().min(1).max(RUNTIME_CATALOG_LIMITS.effort).optional(),
          default: z.boolean().optional(),
        }),
      )
      .max(RUNTIME_CATALOG_LIMITS.models),
    side_question: z.boolean().optional(),
    isolated_panel: z.boolean().optional(),
    isolated_panel_reason: z.string().max(RUNTIME_CATALOG_LIMITS.reason).optional(),
    exec: runtimeExecSchema,
  }),
  z.object({ status: z.literal("unavailable"), reason: z.string().max(RUNTIME_CATALOG_LIMITS.reason), signed_out: z.literal(true).optional() }),
]);

export const claudeAccountRefSchema = z.object({
  name: z.string().regex(CLAUDE_ACCOUNT_NAME),
  who: z.string().min(1).max(CLAUDE_ACCOUNT_LIMITS.who),
});

const accountText = z.string().max(CLAUDE_ACCOUNT_LIMITS.text);

/** Read leniently: an odd account must not cost the machine its runtimes' lists, which come in the same frame. */
export const claudeAccountsReportSchema = z
  .object({
    directory: z.string().min(1).max(CLAUDE_ACCOUNT_LIMITS.directory),
    accounts: z
      .array(
        z.object({
          name: claudeAccountRefSchema.shape.name,
          who: claudeAccountRefSchema.shape.who.optional(),
          email: accountText.optional(),
          organization: accountText.optional(),
          plan: accountText.optional(),
          problem: z.enum(CLAUDE_ACCOUNT_PROBLEMS).optional(),
          catalog: runtimeCatalogSchema.optional(),
        }),
      )
      .max(CLAUDE_ACCOUNT_LIMITS.accounts),
  })
  .optional()
  .catch(undefined);
