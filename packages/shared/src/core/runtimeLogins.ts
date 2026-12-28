/** The frames by which a runtime on a machine is signed in by a one-time code (protocol/runtimeLogins.ts, T-2265). */

import { z } from "zod";

import { RUNTIME_LOGIN_LIMITS, RUNTIME_LOGIN_STATUSES } from "../protocol/index.ts";

const loginId = z.string().min(1).max(100);
const runtimeName = z.string().min(1).max(40);
const text = z.string().max(RUNTIME_LOGIN_LIMITS.text);
const reason = z.string().max(RUNTIME_LOGIN_LIMITS.reason);

export const runtimeLoginRequestSchema = z.object({
  type: z.literal("runtime:login_request"),
  login_id: loginId,
  runtime: runtimeName,
  action: z.enum(["start", "cancel"]),
});

export const runtimeLoginSchema = z.object({
  type: z.literal("runtime:login"),
  login_id: loginId,
  runtime: runtimeName,
  status: z.enum(RUNTIME_LOGIN_STATUSES),
  verification_url: z.string().min(1).max(RUNTIME_LOGIN_LIMITS.url).optional(),
  user_code: z.string().min(1).max(RUNTIME_LOGIN_LIMITS.code).optional(),
  expires_in_ms: z.number().int().min(0).optional(),
  note: reason.optional(),
  email: text.optional(),
  plan: text.optional(),
  reason: reason.optional(),
});
