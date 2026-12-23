/**
 * Email addresses and forgotten passwords (server: auth/emailRoutes.ts). The sign-in page and the pages
 * the emailed links open use these without sending a sign-in key.
 */

import {
  type ApiErrorResponse, type AuthOptionsResponse, type EmailResponse,
} from "@pier/shared/protocol";

import { ApiError, withRequestDeadline } from "./client.ts";

const ask = <T>(method: "GET" | "POST", path: string, body?: unknown): Promise<T> => withRequestDeadline(async signal => {
  let response: Response;
  try {
    response = await fetch(path, {
      method, signal,
      headers: body === undefined ? {} : { "content-type": "application/json" },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  } catch {
    throw new ApiError(0, "SERVER_UNREACHABLE", "The Pier server cannot be reached.");
  }
  const answer = (await response.json().catch(() => undefined)) as (T & Partial<ApiErrorResponse>) | undefined;
  if (!response.ok || answer === undefined) {
    throw new ApiError(response.status, answer?.error?.code ?? "INTERNAL", answer?.error?.message ?? `The server answered with HTTP ${response.status}.`, answer);
  }
  return answer;
});

/** Whether the server sends email; false when it cannot be asked. */
export const emailOffered = (): Promise<boolean> =>
  ask<AuthOptionsResponse>("GET", "/auth/options").then((options) => options.email, () => false);

export const forgotPassword = (login: string): Promise<unknown> => ask("POST", "/auth/password/forgot", { login });
export const resetPassword = (token: string, password: string): Promise<unknown> => ask("POST", "/auth/password/reset", { token, password });
export const verifyEmail = (token: string): Promise<EmailResponse> => ask("POST", "/auth/email/verify", { token });
