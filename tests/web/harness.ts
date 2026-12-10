import { cp, mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { webkit, type Page } from "playwright";
import { describe, inject, test } from "vitest";

import { createPgliteDatabase, seedWorkspace } from "../../packages/server/src/db/testing.ts";
import type { RuntimeRelease } from "../../packages/server/src/release.ts";
import { startServer } from "../../packages/server/src/server.ts";
import { hasWebKit } from "./available.ts";

export type WebApi = <T>(method: string, path: string, body?: unknown, token?: string) => Promise<T>;

export const describeWeb = describe.skipIf(!hasWebKit);

export function webTests(options: { release?: RuntimeRelease; writableWebRoot?: boolean } = {}) {
  // Vitest reads fixture dependencies from the destructured first parameter.
  // oxlint-disable-next-line no-empty-pattern
  return test.extend("web", { scope: "file" }, async ({}, { onCleanup }) => {
    await using startup = new AsyncDisposableStack();
    const tempRoot = await mkdtemp(join(tmpdir(), "pier-web-workspace-"));
    startup.defer(() => rm(tempRoot, { recursive: true, force: true }));
    const memoryRoot = join(tempRoot, "memory");
    const attachmentsRoot = join(tempRoot, "attachments");
    await mkdir(memoryRoot);
    await mkdir(attachmentsRoot);
    const webBuild = inject("webBuild");
    const webRoot = options.writableWebRoot ? join(tempRoot, "web-live") : webBuild;
    if (options.writableWebRoot) await cp(webBuild, webRoot, { recursive: true });

    const database = await createPgliteDatabase();
    startup.defer(() => database.close());
    const workspace = await database.db.transaction(seedWorkspace);
    const server = await startServer({
      db: database.db,
      port: 0,
      hostname: "127.0.0.1",
      webRoot,
      memoryRoot,
      attachmentsRoot,
      release: options.release,
      orchestrator: { reconcileIntervalMs: 600_000 },
    });
    startup.defer(() => server.close());
    const browser = await webkit.launch();
    startup.defer(() => browser.close());

    const api: WebApi = async <T>(method: string, path: string, body?: unknown, token = workspace.owner.token) => {
      const response = await fetch(`${server.url}${path}`, {
        method,
        headers: { authorization: `Bearer ${token}`, ...(body === undefined ? {} : { "content-type": "application/json" }) },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
      if (!response.ok) throw new Error(`${method} ${path} failed (${response.status}): ${await response.text()}`);
      return (await response.json()) as T;
    };

    async function signIn(page: Page, token = workspace.owner.token) {
      await page.goto(server.url, { waitUntil: "domcontentloaded" });
      await page.getByRole("button", { name: /API token/i }).click();
      await page.fill("input#token", token);
      await page.getByRole("button", { name: /^Sign in$/i }).click();
      await page.waitForSelector('main header:visible, nav[aria-label="Conversations"]:visible');
    }

    const cleanup = startup.move();
    onCleanup(() => cleanup.disposeAsync());
    return { tempRoot, memoryRoot, webRoot, database, workspace, server, browser, api, signIn };
  });
}

export const webTest = webTests();
