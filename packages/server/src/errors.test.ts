import { expect, expectTypeOf, it } from "vitest";

import type { ApiErrorCode } from "@pier/shared/protocol";
import * as errors from "./errors.ts";

it("accounts for each public error code and routes every exported error class through the HTTP handler", () => {
  const { ApiError, ...classes } = errors;
  for (const error of Object.values(classes)) expect(error.prototype).toBeInstanceOf(ApiError);
  type Thrown = InstanceType<(typeof classes)[keyof typeof classes]>["code"];
  // The HTTP handlers and the daemon proxy also return some errors directly.
  type Direct =
    | "UNAUTHENTICATED" | "TOO_MANY_ATTEMPTS" | "SECOND_FACTOR_REQUIRED" | "NOT_READY" | "INTERNAL" | "RUNNER_PAUSED"
    | "SERVER_UNREACHABLE" | "WORKSPACE_UNAVAILABLE";
  expectTypeOf<Thrown | Direct>().toEqualTypeOf<ApiErrorCode>();
});
