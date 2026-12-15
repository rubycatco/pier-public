import { describe, inject, test } from "vitest";

import type { EmailSender } from "../../packages/server/src/email/sender.ts";
import type { McpConnections } from "../../packages/server/src/mcp/connections.ts";
import type { RuntimeRelease } from "../../packages/server/src/release.ts";
import { hasWebKit } from "./available.ts";
import { startWebStack } from "./stack.ts";

export type { WebApi } from "./stack.ts";

export const describeWeb = describe.skipIf(!hasWebKit);

export function webTests(options: { release?: RuntimeRelease; writableWebRoot?: boolean; mcp?: McpConnections; emailSender?: EmailSender } = {}) {
  // Vitest reads fixture dependencies from the destructured first parameter.
  // oxlint-disable-next-line no-empty-pattern
  return test.extend("web", { scope: "file" }, async ({}, { onCleanup }) => {
    const stack = await startWebStack({ ...options, webBuild: inject("webBuild") });
    onCleanup(() => stack[Symbol.asyncDispose]());
    return stack;
  });
}

export const webTest = webTests();
