// The in-memory Pier a browser looks at: PGlite, a seeded workspace, the server serving a built page, and WebKit.
// Both the WebKit suites (harness.ts) and the screenshot script (snap.ts) start it, so they see the same page.

import { cp, mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { webkit, type Page } from "playwright";

import { createPgliteDatabase, seedWorkspace, type WorkspaceNames } from "../../packages/server/src/db/testing.ts";
import type { EmailSender } from "../../packages/server/src/email/sender.ts";
import type { RuntimeRelease } from "../../packages/server/src/release.ts";
import { startServer } from "../../packages/server/src/server.ts";
import type { LoginResponse } from "../../packages/shared/src/protocol/index.ts";

export type WebApi = <T>(method: string, path: string, body?: unknown, token?: string) => Promise<T>;

export interface WebStackOptions {
  /** A built `packages/web/dist`. */
  readonly webBuild: string;
  readonly release?: RuntimeRelease;
  /** Serve a copy of the build that the test may change. */
  readonly writableWebRoot?: boolean;
  /** Fixed names for the seeded owner, agent and channel; random by default. */
  readonly names?: WorkspaceNames;
  /** How the server sends email; none by default, so email is off. */
  readonly emailSender?: EmailSender;
}

/** Starts the stack; disposing the returned stack stops everything and removes its files. */
export async function startWebStack(options: WebStackOptions) {
  await using startup = new AsyncDisposableStack();
  const tempRoot = await mkdtemp(join(tmpdir(), "pier-web-workspace-"));
  startup.defer(() => rm(tempRoot, { recursive: true, force: true }));
  const memoryRoot = join(tempRoot, "memory");
  const attachmentsRoot = join(tempRoot, "attachments");
  await mkdir(memoryRoot);
  await mkdir(attachmentsRoot);
  const webRoot = options.writableWebRoot ? join(tempRoot, "web-live") : options.webBuild;
  if (options.writableWebRoot) await cp(options.webBuild, webRoot, { recursive: true });

  const database = await createPgliteDatabase();
  startup.defer(() => database.close());
  const workspace = await database.db.transaction((tx) => seedWorkspace(tx, options.names));
  const server = await startServer({
    db: database.db,
    port: 0,
    hostname: "127.0.0.1",
    webRoot,
    memoryRoot,
    attachmentsRoot,
    twoFactorKeyPath: join(tempRoot, "two-factor.key"),
    release: options.release,
    emailSender: options.emailSender,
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

  /** Open a new page with both halves of a real sign-in. A reload must never restore a key the page cleared. */
  async function signIn(page: Page, token = workspace.owner.token) {
    const response = await page.request.post(`${server.url}/auth/login`, {
      headers: { origin: server.url },
      data: { token },
    });
    if (!response.ok()) throw new Error(`POST /auth/login failed (${response.status()})`);
    const { session_key } = (await response.json()) as LoginResponse;
    if (!session_key) throw new Error("POST /auth/login returned no session key");
    const script = await page.addInitScript(`
      if (window === window.top && location.origin === ${JSON.stringify(server.url)}) {
        localStorage.setItem("pier.sessionKey", ${JSON.stringify(session_key)});
      }
    `);
    try {
      await page.goto(server.url, { waitUntil: "domcontentloaded" });
    } finally {
      await script.dispose();
    }
    await page.waitForSelector('main header:visible, nav[aria-label="Conversations"]:visible');
  }

  /** Use the form when the test observes the sign-in page or the transition from one account to another. */
  async function signInThroughForm(page: Page, token = workspace.owner.token) {
    await page.goto(server.url, { waitUntil: "domcontentloaded" });
    await page.getByRole("button", { name: /API token/i }).click();
    await page.fill("input#token", token);
    await page.getByRole("button", { name: /^Sign in$/i }).click();
    await page.waitForSelector('main header:visible, nav[aria-label="Conversations"]:visible');
  }

  const stack = startup.move();
  return {
    tempRoot,
    memoryRoot,
    webRoot,
    database,
    workspace,
    server,
    browser,
    api,
    signIn,
    signInThroughForm,
    [Symbol.asyncDispose]: () => stack.disposeAsync(),
  };
}

export type WebStack = Awaited<ReturnType<typeof startWebStack>>;
