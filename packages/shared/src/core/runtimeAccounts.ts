/** The frames and body by which a runtime's accounts on a machine are listed and switched (protocol/runtimeAccounts.ts, T-649). */

import { z } from "zod";

import { RUNTIME_ACCOUNT_LIMITS, RUNTIME_ACCOUNT_OUTCOMES, type RuntimeAccountSwitchBody } from "../protocol/index.ts";

const requestId = z.string().min(1).max(100);
const runtimeName = z.string().min(1).max(40);
const accountId = z.string().min(1).max(RUNTIME_ACCOUNT_LIMITS.id);
const text = z.string().max(RUNTIME_ACCOUNT_LIMITS.text);

export const runtimeAccountRequestSchema = z.object({
  type: z.literal("runtime:account_request"),
  request_id: requestId,
  runtime: runtimeName,
  switch_to: accountId.optional(),
});

export const runtimeAccountResultSchema = z.object({
  type: z.literal("runtime:account_result"),
  request_id: requestId,
  runtime: runtimeName,
  outcome: z.enum(RUNTIME_ACCOUNT_OUTCOMES),
  accounts: z
    .array(
      z.object({
        id: accountId,
        email: z.string().min(1).max(RUNTIME_ACCOUNT_LIMITS.id),
        organization: text.optional(),
        alias: text.optional(),
        plan: text.optional(),
        active: z.boolean(),
        lapsed: z.boolean().optional(),
        windows: z
          .array(
            z.object({
              name: z.string().min(1).max(RUNTIME_ACCOUNT_LIMITS.text),
              used: z.number().finite(),
              remaining: z.number().finite().optional(),
              unit: z.string().min(1).max(20).optional(),
              resets_at: z.iso.datetime({ offset: true }).optional(),
            }),
          )
          .max(RUNTIME_ACCOUNT_LIMITS.windows)
          .optional(),
        balance: text.optional(),
        read_at: z.iso.datetime({ offset: true }).optional(),
      }),
    )
    .max(RUNTIME_ACCOUNT_LIMITS.accounts)
    .optional(),
  from: accountId.optional(),
  reason: z.string().max(RUNTIME_ACCOUNT_LIMITS.reason).optional(),
});

export const runtimeAccountSwitchBodySchema: z.ZodType<RuntimeAccountSwitchBody> = z.strictObject({ account: accountId });
