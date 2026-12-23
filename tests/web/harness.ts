import type { Browser } from "playwright";
import { describe, inject, test } from "vitest";

import type { EmailSender } from "../../packages/server/src/email/sender.ts";
import type { RuntimeRelease } from "../../packages/server/src/release.ts";
import { hasWebKit } from "./available.ts";
import { PageErrors } from "./pageErrors.ts";
import { startWebStack } from "./stack.ts";

export type { WebApi } from "./stack.ts";

export const describeWeb = describe.skipIf(!hasWebKit);

/**
 * Closing a context takes the routes in it down first. The page may just have asked for something, and a handler still
 * inside `route.fetch()` would go on with an answer that went with the context: an error no test can catch, which fails
 * the run with every test in it passed (T-372, T-1609). What a handler throws before the close still counts.
 */
function takeRoutesDownOnClose(browser: Browser): void {
  browser.on("context", (context) => {
    const close = context.close.bind(context);
    let closed: Promise<void> | undefined;
    context.close = (options) =>
      (closed ??= Promise.all([context, ...context.pages()].map((routed) => routed.unrouteAll({ behavior: "ignoreErrors" }))).then(() => close(options)));
  });
}

interface WebTestOptions {
  release?: RuntimeRelease;
  writableWebRoot?: boolean;
  emailSender?: EmailSender;
  /**
   * Starts a Pier for each test, and for each attempt at it, instead of one for the file. For a test that counts all
   * there is: CI runs a failed test once more, and what the first attempt left would fail the second.
   */
  ownPier?: boolean;
}

export function webTests({ ownPier = false, ...options }: WebTestOptions = {}) {
  return (
    test
      // Vitest reads fixture dependencies from the destructured first parameter.
      // oxlint-disable-next-line no-empty-pattern
      .extend("web", { scope: (ownPier ? "test" : "file") as "file" }, async ({}, { onCleanup }) => {
        const stack = await startWebStack({ ...options, webBuild: inject("webBuild") });
        onCleanup(() => stack[Symbol.asyncDispose]());
        takeRoutesDownOnClose(stack.browser);
        return { ...stack, pageErrors: new PageErrors(stack.browser) };
      })
      // Every test, whether it asks for it or not: an error the page threw fails it, unless it said to expect one.
      .extend("noPageErrors", { auto: true }, async ({ web }, { onCleanup }) => {
        onCleanup(() => {
          const thrown = web.pageErrors.take();
          if (thrown.length > 0) throw new Error(`The page threw ${thrown.length === 1 ? "an error" : `${thrown.length} errors`} nobody caught:\n\n${thrown.join("\n\n")}`);
        });
      })
  );
}

export const webTest = webTests();
