import { mkdtemp } from "node:fs/promises";
import { join } from "node:path";

import { webkit, type BrowserContext } from "playwright";
import { describe, inject, test, type TestContext } from "vitest";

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
function takeRoutesDownOnClose(context: BrowserContext): void {
  const close = context.close.bind(context);
  let closed: Promise<void> | undefined;
  context.close = (options) =>
    (closed ??= Promise.all([context, ...context.pages()].map((routed) => routed.unrouteAll({ behavior: "ignoreErrors" }))).then(() => close(options)));
}

interface WebTestOptions {
  release?: RuntimeRelease;
  writableWebRoot?: boolean;
  emailSender?: EmailSender;
  /**
   * Starts a Pier of its own for a second attempt at a test; the first attempts share the one for the file. For a test
   * that counts all there is or makes something under a fixed name: CI runs a failed test once more, and what the first
   * attempt left would fail the second. Ordinary runs take no longer for it. Not for a file with `it.beforeAll`.
   */
  ownPier?: boolean;
}

type OnCleanup = (cleanup: () => Promise<void>) => void;

export function webTests({ ownPier = false, ...options }: WebTestOptions = {}) {
  const startPier = async (onCleanup: OnCleanup) => {
    const stack = await startWebStack({ ...options, webBuild: inject("webBuild") });
    onCleanup(() => stack[Symbol.asyncDispose]());
    stack.browser.on("context", takeRoutesDownOnClose);
    const pageErrors = new PageErrors(stack.browser);
    /**
     * A context that keeps its storage on disk, as Safari and a Home Screen app do, in a WebKit of its own. A context
     * of `browser` is a private window, whose storage is in memory. There WebKit loses what a cache holds once it
     * closes and reopens it: the files stay listed, cannot be read, and a `put` of one resolves without storing it
     * (T-1776). For a test that opens the app from the service worker's cache.
     */
    const newContextOnDisk = async (contextOptions: Parameters<typeof webkit.launchPersistentContext>[1]) => {
      const context = await webkit.launchPersistentContext(await mkdtemp(join(stack.tempRoot, "browser-")), contextOptions);
      takeRoutesDownOnClose(context);
      pageErrors.watch(context);
      return context;
    };
    return { ...stack, pageErrors, newContextOnDisk };
  };
  type Pier = Awaited<ReturnType<typeof startPier>>;
  // Vitest reads fixture dependencies from the destructured first parameter, and only a fixture for a test has a task.
  const shared = async ({ filePier }: { filePier: Pier }) => filePier;
  const freshOnRetry = async ({ filePier, task }: { filePier: Pier; task: TestContext["task"] }, { onCleanup }: { onCleanup: OnCleanup }) =>
    (task.result?.retryCount ?? 0) === 0 ? filePier : startPier(onCleanup);
  return (
    test
      // oxlint-disable-next-line no-empty-pattern
      .extend("filePier", { scope: "file" }, async ({}, { onCleanup }) => startPier(onCleanup))
      .extend("web", { scope: (ownPier ? "test" : "file") as "file" }, (ownPier ? freshOnRetry : shared) as typeof shared)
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
