/**
 * End-to-end iOS Home Screen PWA verification in WebKit (`390x844` iPhone 15):
 *
 * 1. Web App Manifest (`manifest.webmanifest`), opaque `apple-touch-icon.png`,
 *    `viewport-fit=cover`, safe-area clearance around top headers and bottom
 *    composers, `visualViewport` soft-keyboard shrinking, `>= 44px` touch hit
 *    targets, no `autoFocus` on entering conversations, and `Enter` inserting a
 *    newline on `pointer: coarse`.
 * 2. Per-`actor.id` local draft persistence across process eviction, lost-response
 *    retry deduplication reusing the original `idempotency_key` (`201` stored on
 *    server -> response dropped -> app reopened -> retry gets `200` without
 *    duplicate messages), offline send blocking, and account-switch / sign-out
 *    isolation so actor B never sees or sends actor A's draft.
 * 3. Two-build Service Worker static-shell rollout: still-open build-1 tab lazy-loads
 *    its `DocEditor` chunk cleanly after build-2 activates (`skipWaiting` + retained
 *    prior shell cache), and subsequent offline cold-start boots build-2's shell
 *    with the unsent draft intact, zero white screen, zero `markRead` side effects,
 *    and zero reload loops.
 */

import { createECDH, randomBytes } from "node:crypto";
import { cp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";

import type { BrowserContext, Page } from "playwright";
import { expect, inject } from "vitest";

import * as schema from "../packages/server/src/db/schema.ts";
import { createActor, startRun, type TestActor } from "../packages/server/src/db/testing.ts";
import type { RuntimeRelease } from "../packages/server/src/release.ts";
import { injectBuildMeta } from "../packages/web/src/pwa/viewSourceBanner.ts";
import { shouldPrecacheShellPath } from "../packages/web/src/pwa/webBundle.ts";
import { hashForTarget } from "../packages/web/src/routeHash.ts";

import { describeWeb, webTests } from "./web/harness.ts";

const IPHONE_USER_AGENT =
  "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1";

async function replaceDirectoryContents(targetDir: string, sourceDir: string): Promise<void> {
  const existing = await readdir(targetDir);
  await Promise.all(existing.map((entry) => rm(join(targetDir, entry), { recursive: true, force: true })));
  const incoming = await readdir(sourceDir);
  await Promise.all(incoming.map((entry) => cp(join(sourceDir, entry), join(targetDir, entry), { recursive: true })));
}

/** Makes a test build look like a packaged release of `commit`, as the deploy's release manifest does. */
async function stampReleaseCommit(webRoot: string, commit: string): Promise<void> {
  const index = join(webRoot, "index.html");
  await writeFile(index, injectBuildMeta(await readFile(index, "utf8"), commit));
  await Promise.all([rm(`${index}.br`, { force: true }), rm(`${index}.gz`, { force: true })]);
}

/** Puts an earlier build's worker script back, so the browser keeps that worker however often it checks. */
async function keepWorkerOf(webRoot: string, earlierBuild: string): Promise<void> {
  for (const name of await readdir(earlierBuild)) {
    if (name === "sw.js" || name.startsWith("sw.js.")) await cp(join(earlierBuild, name), join(webRoot, name));
  }
}

/** The commit the open page says it was built from. */
const builtFrom = (page: Page) =>
  page.evaluate(`document.querySelector('meta[name="pier-build"]')?.getAttribute("content") ?? null`);

const COMMIT_A = "a".repeat(40);
const COMMIT_B = "b".repeat(40);
/** What `/api/version` reports; the T-579 case changes it the way a deploy does. */
const RELEASE: RuntimeRelease = {
  build: { version: `0.0.0-${COMMIT_A}`, commit: COMMIT_A, built_at: "2026-12-13T10:00:00.000Z" },
  previous_commit: null,
  added_pr_count: 0,
  pull_requests: [],
  checkpoints: {},
};

const WAIT_FOR_SW_CONTROLLER_SCRIPT = `(async () => {
  const reg = await Promise.race([
    navigator.serviceWorker.ready,
    new Promise((_, rej) => setTimeout(() => rej(new Error("SW ready timeout: " + ("serviceWorker" in navigator) + " url=" + location.href)), 15000)),
  ]);
  if (navigator.serviceWorker.controller === null) {
    await Promise.race([
      new Promise((resolve) => {
        navigator.serviceWorker.addEventListener("controllerchange", () => resolve(null), { once: true });
      }),
      new Promise((_, rej) => setTimeout(() => rej(new Error("SW controllerchange 1 timeout: active=" + reg?.active?.state)), 15000)),
    ]);
  }
  const keys = await caches.keys();
  return keys.filter((key) => key.startsWith("pier-shell-"));
})()`;

const UPDATE_SW_AND_GET_CACHES_SCRIPT = `(async () => {
  const reg = await navigator.serviceWorker.getRegistration();
  if (!reg) throw new Error("Missing registration");
  const controllerChanged = new Promise((resolve) => {
    navigator.serviceWorker.addEventListener("controllerchange", () => resolve(null), { once: true });
  });
  await reg.update();
  await Promise.race([
    controllerChanged,
    new Promise((_, rej) => setTimeout(async () => {
      const keys = await caches.keys();
      rej(new Error("SW update controllerchange timeout: installing=" + reg.installing?.state + " waiting=" + reg.waiting?.state + " active=" + reg.active?.state + " caches=" + JSON.stringify(keys)));
    }, 15000)),
  ]);
  const keys = await caches.keys();
  return keys.filter((key) => key.startsWith("pier-shell-"));
})()`;

/** WebKit automation cannot authorize an OS push service. Only the browser's permission and subscription are substituted. */
async function stubBrowserPush(context: BrowserContext, push: { endpoint: string; keys: { auth: string; p256dh: string } }): Promise<void> {
  await context.addInitScript(({ endpoint, keys }) => {
    Object.defineProperty(globalThis, "Notification", { value: { permission: "granted" }, configurable: true });
    Object.defineProperty(globalThis, "PushManager", { value: {}, configurable: true });
    const existing = () => {
      const currentEndpoint = localStorage.getItem("test-push-endpoint") ?? endpoint;
      return localStorage.getItem("test-push")
        ? {
            endpoint: currentEndpoint,
            options: {},
            expirationTime: null,
            toJSON: () => ({ endpoint: currentEndpoint, keys }),
            unsubscribe: async () => {
              localStorage.removeItem("test-push");
              return true;
            },
          }
        : null;
    };
    Object.defineProperty(Reflect.get(globalThis, "ServiceWorkerRegistration").prototype, "pushManager", { configurable: true, get: () => ({
      getSubscription: async () => existing(),
      subscribe: async () => { localStorage.setItem("test-push", "on"); return existing(); },
    }) });
  }, push);
}

const offerBack = (page: Page) => page.getByRole("status").filter({ hasText: "Notifications on this device turned off when you signed in again." });

async function waitForServiceWorkerShellCaches(page: Page): Promise<readonly string[]> {
  return (await page.evaluate(WAIT_FOR_SW_CONTROLLER_SCRIPT)) as readonly string[];
}

const it = webTests({ writableWebRoot: true, release: RELEASE });

describeWeb("iOS Home Screen PWA shell, touch UX, and draft resilience in WebKit", () => {
  let secondHuman: TestActor;

  let channel = "";
  let threadTarget = "";
  let docRef = "";

  it.beforeAll(async ({ web }) => {
    const { api: apiCall, database, workspace } = web;
    secondHuman = await database.db.transaction(async (tx) => {
      const bob = await createActor(tx, "human", { handle: "bob", displayName: "Bob", role: "member" });
      await tx.insert(schema.conversationMembers).values({
        conversationId: workspace.channelId,
        actorId: bob.id,
      });
      return bob;
    });

    channel = `#${workspace.channelName}`;
    const first = await apiCall<{ message: { conv_seq: number } }>(
      "POST",
      `/api/conversations/${encodeURIComponent(channel)}/messages`,
      { content: "Welcome to the iOS PWA verification channel." },
    );
    threadTarget = `${channel}:${first.message.conv_seq}`;
    for (let i = 1; i <= 12; i += 1) {
      await apiCall("POST", `/api/conversations/${encodeURIComponent(threadTarget)}/messages`, {
        content: `Thread reply #${i}: verifying scrollable message history above the iOS software keyboard.`,
      });
    }

    const createdDoc = await apiCall<{ doc: { ref: string } }>("POST", "/api/docs", {
      title: "PWA Shell Upgrade Doc",
      home: channel,
      content: "# Shell Upgrade\n\nVerifying lazy CodeMirror chunks across Service Worker rollouts.",
    });
    docRef = createdDoc.doc.ref;
  }, 90_000);

  it("saves a device's preview choice with its browser subscription and removes it on opt-out", async ({ web }) => {
    const { browser, database, server, workspace } = web;
    const context = await browser.newContext();
    const push = {
      endpoint: "https://web.push.apple.com/test-installation",
      keys: { auth: randomBytes(16).toString("base64url"), p256dh: createECDH("prime256v1").generateKeys().toString("base64url") },
    };
    await stubBrowserPush(context, push);
    try {
      const page = await context.newPage();
      await page.goto(server.url);
      await page.getByRole("button", { name: /API token/i }).click();
      await page.locator("input#token").fill(workspace.owner.token);
      await page.getByRole("button", { name: /^Sign in$/i }).click();
      await page.locator('nav[aria-label="Workspace tools"]').getByRole("link", { name: "Settings" }).click();
      const notifications = page.getByRole("region", { name: "Device notifications" });
      await notifications.waitFor();
      await waitForServiceWorkerShellCaches(page);
      const preview = notifications.getByLabel("Notification preview");
      expect(await preview.inputValue()).toBe("hide");
      await preview.selectOption("show");
      await notifications.getByRole("button", { name: "Enable notifications" }).click();
      await notifications.getByRole("button", { name: "Turn off notifications" }).waitFor();
      expect(await database.db.select({ preview: schema.pushSubscriptions.preview }).from(schema.pushSubscriptions)).toEqual([{ preview: true }]);

      // A SW push renewal arriving while hidden must sync on first foreground return even within the 60s throttle
      // window, while a subsequent ordinary visibility toggle without a renewal remains throttled (T-1743).
      await page.waitForTimeout(500);
      const renewal = "https://web.push.apple.com/test-renewal";
      await page.evaluate(`(() => {
        Object.defineProperty(document, "visibilityState", { configurable: true, value: "hidden" });
        document.dispatchEvent(new Event("visibilitychange"));
        localStorage.setItem("test-push-endpoint", ${JSON.stringify(renewal)});
        navigator.serviceWorker.dispatchEvent(new MessageEvent("message", { data: "pier:push-subscription-changed" }));
      })()`);
      await page.waitForTimeout(1200);
      const endpointInDb = async () => (await database.db.select({ endpoint: schema.pushSubscriptions.endpoint }).from(schema.pushSubscriptions))[0]?.endpoint;
      await page.evaluate(`(() => {
        Object.defineProperty(document, "visibilityState", { configurable: true, value: "visible" });
        document.dispatchEvent(new Event("visibilitychange"));
      })()`);
      await expect.poll(endpointInDb).toBe(renewal);

      const pushPuts: string[] = [];
      page.on("request", (req) => {
        if (req.method() === "PUT" && req.url().includes("/api/push/installations")) pushPuts.push(req.url());
      });
      await page.evaluate(`(() => {
        Object.defineProperty(document, "visibilityState", { configurable: true, value: "hidden" });
        document.dispatchEvent(new Event("visibilitychange"));
      })()`);
      await page.waitForTimeout(200);
      await page.evaluate(`(() => {
        Object.defineProperty(document, "visibilityState", { configurable: true, value: "visible" });
        document.dispatchEvent(new Event("visibilitychange"));
      })()`);
      await page.waitForTimeout(400);
      expect(pushPuts).toEqual([]);

      // Reload directly inside a mobile conversation without ever opening the sidebar or account menu:
      // a rotated browser push endpoint must still synchronize in the background.
      const rotatedEndpoint = "https://web.push.apple.com/test-installation-rotated";
      await page.setViewportSize({ width: 390, height: 844 });
      await page.evaluate(`localStorage.setItem("test-push-endpoint", ${JSON.stringify(rotatedEndpoint)})`);
      await page.goto(`${server.url}/${hashForTarget(channel)}`, { waitUntil: "networkidle" });
      await page.reload({ waitUntil: "networkidle" });
      await page.locator(`textarea[aria-label="Message ${channel}"]`).waitFor();
      expect(await page.getByRole("menu").count()).toBe(0);
      await expect
        .poll(async () =>
          database.db
            .select({ endpoint: schema.pushSubscriptions.endpoint, preview: schema.pushSubscriptions.preview })
            .from(schema.pushSubscriptions),
        )
        .toEqual([{ endpoint: rotatedEndpoint, preview: true }]);

      await page.goto(`${server.url}/#/`, { waitUntil: "networkidle" });
      await page.locator('nav[aria-label="Workspace"]').getByRole("button", { name: /^More\b/ }).click();
      await page.getByRole("menuitem", { name: "Settings" }).click();
      await notifications.getByRole("button", { name: "Turn off notifications" }).waitFor();
      expect(await preview.inputValue()).toBe("show");
      await preview.selectOption("hide");
      await notifications.getByRole("button", { name: "Save preview" }).click();
      await expect.poll(() => database.db.select({ preview: schema.pushSubscriptions.preview }).from(schema.pushSubscriptions))
        .toEqual([{ preview: false }]);
      await notifications.getByRole("button", { name: "Turn off notifications" }).click();
      await notifications.getByRole("button", { name: "Enable notifications" }).waitFor();
      expect(await database.db.select({ id: schema.pushSubscriptions.id }).from(schema.pushSubscriptions)).toEqual([]);
      // With them off here, what became of notifications lately on all devices still shows.
      await expect.poll(() => notifications.locator("[data-push-outcomes]").textContent())
        .toMatch(/^Last 7 days, all devices: \d+ notifications? accepted by the push service, /);
    } finally {
      await context.close();
    }
  }, 90_000);

  it("keeps a preview chosen as soon as Settings shows, before the page's effects have run (T-754)", async ({ web: { browser, server, signIn } }) => {
    const context = await browser.newContext();
    await stubBrowserPush(context, {
      endpoint: "https://web.push.apple.com/test-first-choice",
      keys: { auth: randomBytes(16).toString("base64url"), p256dh: createECDH("prime256v1").generateKeys().toString("base64url") },
    });
    try {
      const page = await context.newPage();
      await signIn(page);
      await page.goto(`${server.url}/#/`, { waitUntil: "networkidle" });
      // Chooses in the same task that draws the select, before React runs Settings' effects: on a busy machine a
      // click can land that early, and a reset on arrival used to undo it.
      await page.evaluate(`new MutationObserver((_, observer) => {
        const select = document.querySelector("#device-notification-preview");
        if (select === null) return;
        observer.disconnect();
        select.value = "show";
        select.dispatchEvent(new Event("change", { bubbles: true }));
        window.__previewChosen = true;
      }).observe(document.body, { childList: true, subtree: true })`);
      await page.evaluate(`location.hash = "#/settings"`);
      const preview = page.getByRole("region", { name: "Device notifications" }).getByLabel("Notification preview");
      await preview.waitFor();
      await expect.poll(() => page.evaluate("window.__previewChosen === true")).toBe(true);
      expect(await preview.inputValue()).toBe("show");
    } finally {
      await context.close();
    }
  }, 90_000);

  it("keeps notifications when signing in again before the sign-in ends, and offers them back in one step otherwise", async ({ web }) => {
    const { browser, database, server, workspace } = web;
    const context = await browser.newContext();
    await stubBrowserPush(context, {
      endpoint: "https://web.push.apple.com/test-renewal",
      keys: { auth: randomBytes(16).toString("base64url"), p256dh: createECDH("prime256v1").generateKeys().toString("base64url") },
    });
    const subscriptions = () =>
      database.db.select({ session: schema.pushSubscriptions.sessionId, preview: schema.pushSubscriptions.preview }).from(schema.pushSubscriptions);
    const signInWithToken = async (page: Page) => {
      await page.getByRole("button", { name: /API token/i }).click();
      await page.locator("input#token").fill(workspace.owner.token);
      await page.getByRole("button", { name: /^Sign in$/i }).click();
    };
    const signOut = async (page: Page) => {
      await page.locator('nav[aria-label="Conversations"]').getByRole("button", { name: `@${workspace.owner.handle}` }).click();
      await page.getByRole("menuitem", { name: "Sign out" }).click();
    };
    // Every sign-in ends in three days, or has ended: what the clock would do.
    const endAllSignInsIn = (ms: number) => database.db.update(schema.webSessions).set({ expiresAt: new Date(Date.now() + ms) });
    try {
      await database.db.delete(schema.pushSubscriptions);
      const page = await context.newPage();
      await page.goto(server.url);
      await signInWithToken(page);
      await page.locator('nav[aria-label="Workspace tools"]').getByRole("link", { name: "Settings" }).click();
      const notifications = page.getByRole("region", { name: "Device notifications" });
      await waitForServiceWorkerShellCaches(page);
      await notifications.getByLabel("Notification preview").selectOption("show");
      await notifications.getByRole("button", { name: "Enable notifications" }).click();
      await notifications.getByRole("button", { name: "Turn off notifications" }).waitFor();
      const [before] = await subscriptions();
      // Checked here too, so a failure below says whether the preview was lost in signing in again or never saved.
      expect(before).toEqual({ session: expect.any(String), preview: true });

      // Drafts in this tab and another one survive the new sign-in.
      const composer = (tab: Page) => tab.locator(`textarea[aria-label="Message ${channel}"]`);
      await page.goto(`${server.url}/${hashForTarget(channel)}`);
      await composer(page).fill("draft kept across signing in again");
      // Signing in again keeps this page as it is (uploads under way go on): the same composer, not a new one.
      await page.evaluate(`document.querySelector('textarea[aria-label="Message ${channel}"]').dataset.before = "renewal"`);
      const other = await context.newPage();
      await other.goto(`${server.url}/${hashForTarget(threadTarget)}`);
      const threadComposer = other.locator('textarea[aria-label="Reply…"]');
      await threadComposer.fill("draft in the other tab");

      await endAllSignInsIn(3 * 24 * 60 * 60 * 1_000 - 60_000);
      // Back in view, the page's own refresh asks again when its sign-in ends (at most once a second).
      const notice = page.getByRole("status").filter({ hasText: "Your sign-in on this device ends in 3 days. Notifications here stop then." });
      await expect.poll(async () => {
        await page.evaluate(`document.dispatchEvent(new Event("visibilitychange", { bubbles: true }))`);
        return notice.count();
      }, { timeout: 15_000, interval: 1_000 }).toBe(1);
      await notice.getByRole("button", { name: "Sign in again" }).click();
      await notice.getByRole("button", { name: "Use API token" }).click();
      await notice.getByPlaceholder("pier_usr_…").fill("pier_usr_wrong");
      await notice.getByRole("button", { name: /^Sign in$/ }).click();
      await notice.getByText("The server knows no person with this token.").waitFor();
      expect(await subscriptions()).toEqual([before]);
      await notice.getByPlaceholder("pier_usr_…").fill(workspace.owner.token);
      await notice.getByRole("button", { name: /^Sign in$/ }).click();
      await notice.waitFor({ state: "detached" });

      const [after] = await subscriptions();
      expect(after).toEqual({ session: expect.any(String), preview: true });
      expect(after!.session).not.toBe(before!.session);
      expect(await composer(page).inputValue()).toBe("draft kept across signing in again");
      expect(await composer(page).getAttribute("data-before")).toBe("renewal");
      await expect.poll(() => threadComposer.inputValue()).toBe("draft in the other tab");
      await other.close();
      // Due again on the same page: the notice is back as it first was, ready to sign in again.
      await endAllSignInsIn(3 * 24 * 60 * 60 * 1_000 - 60_000);
      await expect.poll(async () => {
        await page.evaluate(`document.dispatchEvent(new Event("visibilitychange", { bubbles: true }))`);
        return notice.getByRole("button", { name: "Sign in again" }).count();
      }, { timeout: 15_000, interval: 1_000 }).toBe(1);
      await page.goto(`${server.url}/#/settings`);
      await notifications.getByRole("button", { name: "Turn off notifications" }).waitFor();
      expect(await offerBack(page).count()).toBe(0);

      // Signing out ends them; signing in again offers them back with the same preview.
      await signOut(page);
      await signInWithToken(page);
      await offerBack(page).getByRole("button", { name: "Turn back on" }).click();
      await offerBack(page).waitFor({ state: "detached" });
      await expect.poll(subscriptions).toEqual([{ session: expect.any(String), preview: true }]);

      // A sign-in that ended while the app was closed: the same offer after signing in.
      await page.close();
      await endAllSignInsIn(-60_000);
      const cold = await context.newPage();
      await cold.goto(server.url);
      await signInWithToken(cold);
      await offerBack(cold).waitFor();
      await offerBack(cold).getByRole("button", { name: "Not now" }).click();
      await cold.reload();
      await cold.locator('nav[aria-label="Conversations"]').waitFor();
      expect(await offerBack(cold).count()).toBe(0);
    } finally {
      await context.close();
    }
  }, 60_000);

  it("authenticates a notification target after cold start and opens the inbox for another account", async ({ web }) => {
    const { api: apiCall, browser, server, workspace } = web;
    const { task } = await apiCall<{ task: { ref: string } }>("POST", "/api/tasks", { title: "Review the proposal", home: channel });
    const target = `${server.url}/#/push/${workspace.owner.id}/${task.ref}`;
    for (const person of [workspace.owner, secondHuman]) {
      const context = await browser.newContext();
      try {
        const page = await context.newPage();
        await page.goto(target);
        await page.getByRole("button", { name: /API token/i }).click();
        await page.locator("input#token").fill(person.token);
        await page.getByRole("button", { name: /^Sign in$/i }).click();
        if (person === workspace.owner) {
          await page.waitForURL(`**/#/board?task=${task.ref}`);
          await page.getByText("Review the proposal", { exact: true }).first().waitFor();
          const places = page.locator('nav[aria-label="Workspace tools"]');
          await places.getByRole("link", { name: /^Runs\b/ }).waitFor();
          await places.getByRole("link", { name: "Manage", exact: true }).waitFor();
        } else {
          await page.getByRole("heading", { name: "Activity", exact: true }).waitFor();
          expect(new URL(page.url()).hash).toBe("#/inbox");
        }
      } finally {
        await context.close();
      }
    }
  }, 90_000);

  it("opens a notified message by its conversation's id after its channel is renamed", async ({ web }) => {
    const { api: apiCall, browser, server, workspace } = web;
    await apiCall("POST", "/api/channels", { name: "push-target", private: false });
    const sent = await apiCall<{ message: { conv_seq: number } }>("POST", `/api/conversations/${encodeURIComponent("#push-target")}/messages`, {
      content: "A message a notification points at.",
    });
    const { channels } = await apiCall<{ channels: { id: string; target: string }[] }>("GET", "/api/channels");
    const id = channels.find((row) => row.target === "#push-target")?.id;
    expect(id).toBeDefined();
    await apiCall("PATCH", `/api/channels/${encodeURIComponent("push-target")}`, { name: "push-renamed" });
    const context = await browser.newContext();
    try {
      const page = await context.newPage();
      await page.goto(`${server.url}/#/push/${workspace.owner.id}/m/${id}/${sent.message.conv_seq}`);
      await page.getByRole("button", { name: /API token/i }).click();
      await page.locator("input#token").fill(workspace.owner.token);
      await page.getByRole("button", { name: /^Sign in$/i }).click();
      await page.waitForURL(`**/${hashForTarget("#push-renamed")}?m=${sent.message.conv_seq}`);
      await page.getByText("A message a notification points at.").first().waitFor();
    } finally {
      await context.close();
    }
  }, 90_000);

  it("opens a notified reply in a thread resolved since, on the Doc page", async ({ web }) => {
    const { api: apiCall, browser, server, workspace } = web;
    const { doc } = await apiCall<{ doc: { ref: string } }>("POST", "/api/docs", { title: "Notified reply", home: channel, content: "Step one." });
    const root = await apiCall<{ comment: { number: number } }>("POST", `/api/docs/${doc.ref}/comments`, { quote: "Step one.", body: "Is this clear?" });
    const reply = await apiCall<{ comment: { number: number } }>("POST", `/api/docs/${doc.ref}/comments`, {
      reply_to: root.comment.number, body: "The reply a notification points at.",
    });
    await apiCall("PATCH", `/api/docs/${doc.ref}/comments/${root.comment.number}`, { resolved: true });
    const context = await browser.newContext();
    try {
      const page = await context.newPage();
      await page.goto(`${server.url}/#/push/${workspace.owner.id}/${doc.ref}/c/${reply.comment.number}`);
      await page.getByRole("button", { name: /API token/i }).click();
      await page.locator("input#token").fill(workspace.owner.token);
      await page.getByRole("button", { name: /^Sign in$/i }).click();
      await page.waitForURL(`**/#/d/${doc.ref}`);
      await page.locator(`#doc-comment-${reply.comment.number}`).getByText("The reply a notification points at.").waitFor();
    } finally {
      await context.close();
    }
  }, 90_000);

  it("serves manifest, apple-touch-icon, safe-area insets, >=44px DM tiles and menu rows with compact controls, no autoFocus, newline Return, and visualViewport keyboard layout", async ({ web }) => {
    const { api: apiCall, browser, database, server, signIn, workspace } = web;
    const htmlRes = await fetch(`${server.url}/`);
    const html = await htmlRes.text();
    expect(html).toContain("viewport-fit=cover");
    expect(html).toContain('rel="manifest" href="/manifest.webmanifest"');
    expect(html).toContain('rel="apple-touch-icon"');

    const manifestRes = await fetch(`${server.url}/manifest.webmanifest`);
    expect(manifestRes.status).toBe(200);
    expect(manifestRes.headers.get("content-type")).toContain("application/manifest+json");
    const manifest = (await manifestRes.json()) as {
      display: string;
      start_url: string;
      scope: string;
      icons: readonly { src: string; type: string; purpose?: string }[];
    };
    expect(manifest.display).toBe("standalone");
    expect(manifest.start_url).toBe("/");
    expect(manifest.scope).toBe("/");

    for (const iconPath of ["/apple-touch-icon.png", ...manifest.icons.map((icon) => icon.src)]) {
      const iconRes = await fetch(`${server.url}${iconPath}`);
      expect([iconPath, iconRes.status]).toEqual([iconPath, 200]);
      const bytes = new Uint8Array(await iconRes.arrayBuffer());
      expect(bytes.byteLength).toBeGreaterThan(200);
    }

    const context = await browser.newContext({
      viewport: { width: 390, height: 844 },
      deviceScaleFactor: 3,
      isMobile: true,
      hasTouch: true,
      userAgent: IPHONE_USER_AGENT,
    });
    await context.addInitScript({
      content: 'Object.defineProperty(window.navigator, "standalone", { value: true, configurable: true });',
    });

    const page = await context.newPage();
    try {
      await signIn(page);
      // Activity is caught up for owner, so mobile `/` lands directly on the primary channel instead of `#/`.
      await page.waitForURL(`**/${hashForTarget(channel)}`);
      const mobileBottomNav = page.locator('nav[aria-label="Workspace"]');
      await mobileBottomNav.waitFor();

      // Simulate iPhone 15 Dynamic Island (59px top) and Home indicator (34px bottom) safe-area insets
      // inside `@layer base` so `html[data-keyboard-open="true"] { --safe-bottom: 0px; }` overrides cleanly.
      await page.addStyleTag({
        content: "@layer base { :root { --safe-top: 59px; --safe-bottom: 34px; } }",
      });

      const composer = page.locator(`textarea[aria-label="Message ${channel}"]`);
      await composer.waitFor();
      const activeTag = (await page.evaluate('document.activeElement?.tagName ?? "BODY"')) as string;
      expect(activeTag).not.toBe("TEXTAREA");
      expect(await composer.getAttribute("enterkeyhint")).toBe("enter");

      // Header clears the 59px Dynamic Island; compact 40px bottom bar owns the 34px Home bar with no double safe-area gap above it.
      const headerBox = await page.locator("main header").first().boundingBox();
      const composerWrapperBox = await composer.locator("..").boundingBox();
      const bottomNavBox = await mobileBottomNav.boundingBox();
      const bottomNavInnerBox = await mobileBottomNav.locator("> div").boundingBox();
      const mainBox = await page.locator("main").boundingBox();
      expect(headerBox?.y).toBeGreaterThanOrEqual(59);
      expect(bottomNavInnerBox?.height).toBe(40);
      expect(Math.round((bottomNavBox?.y ?? 0) + (bottomNavBox?.height ?? 0))).toBe(844);
      expect(Math.round((mainBox?.y ?? 0) + (mainBox?.height ?? 0))).toBe(Math.round(bottomNavBox?.y ?? 0));
      expect((composerWrapperBox?.y ?? 0) + (composerWrapperBox?.height ?? 0)).toBeLessThanOrEqual(bottomNavBox?.y ?? 0);
      // Only Composer's own 8px (`p-2`) padding separates the input box from the bottom bar — zero extra 34px `--safe-bottom`.
      expect((bottomNavBox?.y ?? 999) - ((composerWrapperBox?.y ?? 0) + (composerWrapperBox?.height ?? 0))).toBeLessThanOrEqual(12);

      // Tapping Channels in the bottom bar opens `#/` and stays there; the compact channel rows now precede the 44px DM tiles.
      await mobileBottomNav.locator('a[data-mobile-nav="channels"]').click();
      await page.waitForURL("**/#/");
      const sidebarNav = page.locator('nav[aria-label="Conversations"]');
      await sidebarNav.waitFor();
      expect(await sidebarNav.locator('a[href="#/activity"]').isVisible()).toBe(false);
      const channelRow = await sidebarNav.locator(`a[href="${hashForTarget(channel)}"]`).boundingBox();
      expect(channelRow?.height).toBeGreaterThanOrEqual(34);
      await sidebarNav.locator('button[data-sidebar-section="dms"]').click();
      const firstDm = await sidebarNav.locator("a[data-mobile-dm-tile]").first().boundingBox();
      expect(firstDm?.height).toBeGreaterThanOrEqual(44);
      const sidebarBox = await sidebarNav.boundingBox();
      expect(Math.round((sidebarBox?.y ?? 0) + (sidebarBox?.height ?? 0))).toBe(Math.round(bottomNavBox?.y ?? 0));

      const moreTrigger = mobileBottomNav.getByRole("button", { name: /^More\b/ });
      await moreTrigger.click();
      await page.waitForSelector('[role="menu"]:not([data-starting-style])');
      expect((await page.getByRole("menu").textContent()) ?? "").toContain(`@${workspace.owner.handle}`);
      await expect
        .poll(async () => (await page.getByRole("menuitem", { name: "Sign out" }).boundingBox())?.height ?? 0)
        .toBeGreaterThanOrEqual(44);
      await page.keyboard.press("Escape");
      await page.getByRole("menu").waitFor({ state: "detached" });

      // Navigate back into the conversation: Composer must NOT auto-focus on coarse pointer.
      await sidebarNav.locator(`a[href="${hashForTarget(channel)}"]`).click();
      await composer.waitFor();
      expect((await page.evaluate('document.activeElement?.tagName ?? "BODY"')) as string).not.toBe("TEXTAREA");
      expect(headerBox?.height ?? 999).toBeLessThanOrEqual(44);
      expect(composerWrapperBox?.height ?? 999).toBeLessThanOrEqual(42);
      expect(await composer.getAttribute("placeholder")).toBe("Start a new topic…");
      const emptyComposerMetrics = (await page.evaluate(`(() => {
        const box = document.querySelector("[data-composer-box]");
        const outer = box?.parentElement?.parentElement;
        const ta = box?.querySelector("textarea");
        return {
          outerPaddingTop: outer ? Number.parseFloat(getComputedStyle(outer).paddingTop) : -1,
          fontSize: ta ? Number.parseFloat(getComputedStyle(ta).fontSize) : 0,
          textareaHeight: ta ? Math.round(ta.getBoundingClientRect().height) : 999,
        };
      })()`)) as { outerPaddingTop: number; fontSize: number; textareaHeight: number };
      expect(emptyComposerMetrics.outerPaddingTop).toBe(0);
      expect(emptyComposerMetrics.fontSize).toBeGreaterThanOrEqual(16);
      expect(emptyComposerMetrics.textareaHeight).toBeLessThanOrEqual(32);

      // Header and composer action buttons stay compact across desktop and mobile.
      for (const locator of [
        page.getByRole("link", { name: "Back to all conversations" }),
        page.getByRole("button", { name: "Attach files" }),
        page.getByRole("button", { name: "Send" }),
      ]) {
        const box = await locator.boundingBox();
        expect(box?.width).toBeGreaterThanOrEqual(24);
        expect(box?.height).toBeGreaterThanOrEqual(24);
        expect(box?.height).toBeLessThanOrEqual(32);
      }

      // Pressing Enter on touch inserts a newline instead of sending; multi-line drafts still grow and shrink back on send.
      const beforeSend = await apiCall<{ messages: readonly unknown[] }>(
        "GET",
        `/api/conversations/${encodeURIComponent(channel)}/messages?peek=true&limit=50`,
      );
      await composer.click();
      await page.keyboard.type("Line one");
      await page.keyboard.press("Enter");
      await page.keyboard.type("Line two");
      expect(await composer.inputValue()).toBe("Line one\nLine two");
      const multilineHeight = (await composer.boundingBox())?.height ?? 0;
      expect(multilineHeight).toBeGreaterThan(emptyComposerMetrics.textareaHeight);

      const afterEnter = await apiCall<{ messages: readonly unknown[] }>(
        "GET",
        `/api/conversations/${encodeURIComponent(channel)}/messages?peek=true&limit=50`,
      );
      expect(afterEnter.messages.length).toBe(beforeSend.messages.length);

      await page.getByRole("button", { name: "Send" }).click();
      await expect.poll(async () => composer.inputValue()).toBe("");
      await expect.poll(async () => (await composer.boundingBox())?.height ?? 999).toBeLessThanOrEqual(32);
      const afterTapSend = await apiCall<{ messages: readonly { content: string }[] }>(
        "GET",
        `/api/conversations/${encodeURIComponent(channel)}/messages?peek=true&limit=50`,
      );
      expect(afterTapSend.messages.at(-1)?.content).toBe("Line one\nLine two");

      // Entering a Thread on touch also keeps focus out of Reply textarea and renders a compact close button.
      await page.goto(`${server.url}/${hashForTarget(threadTarget)}`, { waitUntil: "networkidle" });
      const replyBox = page.locator('textarea[aria-label="Reply…"]');
      await replyBox.waitFor();
      expect((await page.evaluate('document.activeElement?.tagName ?? "BODY"')) as string).not.toBe("TEXTAREA");
      const closeThreadBox = await page.getByRole("button", { name: "Close the thread" }).boundingBox();
      expect(closeThreadBox?.width).toBeGreaterThanOrEqual(24);
      expect(closeThreadBox?.width).toBeLessThanOrEqual(32);
      expect(closeThreadBox?.height).toBeGreaterThanOrEqual(24);
      expect(closeThreadBox?.height).toBeLessThanOrEqual(32);

      // Manual tap focus + Home Screen PWA keyboard open (including WebKit bug 237851):
      // `visualViewport` fires `resize` when `height` shrinks from 844px to 520px while `offsetTop`
      // still reads 0, then mutates `offsetTop` to 324px after `resize` returns without firing `scroll`.
      // On iOS `innerHeight` shrinks with it, which WebKit on a computer does not do (T-2666).
      await replyBox.click();
      expect((await page.evaluate('document.activeElement?.tagName ?? "BODY"')) as string).toBe("TEXTAREA");
      const openKeyboardMetrics = (await page.evaluate(`(async () => {
        const vv = window.visualViewport;
        if (vv === null) throw new Error("visualViewport missing");
        Object.defineProperty(vv, "height", { value: 520, configurable: true });
        Object.defineProperty(vv, "offsetTop", { value: 0, configurable: true });
        Object.defineProperty(window, "innerHeight", { value: 520, configurable: true });
        vv.dispatchEvent(new Event("resize"));
        // Mutate offsetTop asynchronously after resize without dispatching any scroll or second resize event.
        Object.defineProperty(vv, "offsetTop", { value: 324, configurable: true });
        await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));

        const rootRect = document.getElementById("root").getBoundingClientRect();
        const pane = document.querySelector('[aria-label*="Thread under message"]');
        const headerRect = pane.querySelector("header").getBoundingClientRect();
        const scroller = pane.querySelector("[data-message-scroller]");
        const scrollerRect = scroller.getBoundingClientRect();
        const textarea = pane.querySelector('textarea[aria-label="Reply…"]');
        const composerBoxRect = textarea.parentElement.getBoundingClientRect();
        const bottomNav = document.querySelector("[data-mobile-bottom-nav]");

        return {
          appHeight: document.documentElement.style.getPropertyValue("--app-height"),
          appOffsetTop: document.documentElement.style.getPropertyValue("--app-offset-top"),
          keyboardOpen: document.documentElement.dataset.keyboardOpen,
          bottomNavDisplay: bottomNav ? getComputedStyle(bottomNav).display : "missing",
          rootTop: Math.round(rootRect.top),
          rootHeight: Math.round(rootRect.height),
          rootBottom: Math.round(rootRect.bottom),
          headerScreenTop: Math.round(headerRect.top - vv.offsetTop),
          headerScreenBottom: Math.round(headerRect.bottom - vv.offsetTop),
          scrollerScreenTop: Math.round(scrollerRect.top - vv.offsetTop),
          scrollerScreenBottom: Math.round(scrollerRect.bottom - vv.offsetTop),
          scrollerHeight: Math.round(scrollerRect.height),
          scrollerScrollable: scroller.scrollHeight > scroller.clientHeight,
          composerScreenTop: Math.round(composerBoxRect.top - vv.offsetTop),
          composerScreenBottom: Math.round(composerBoxRect.bottom - vv.offsetTop),
        };
      })()`)) as {
        appHeight: string;
        appOffsetTop: string;
        keyboardOpen: string | undefined;
        bottomNavDisplay: string;
        rootTop: number;
        rootHeight: number;
        rootBottom: number;
        headerScreenTop: number;
        headerScreenBottom: number;
        scrollerScreenTop: number;
        scrollerScreenBottom: number;
        scrollerHeight: number;
        scrollerScrollable: boolean;
        composerScreenTop: number;
        composerScreenBottom: number;
      };
      expect(openKeyboardMetrics.appHeight).toBe("520px");
      expect(openKeyboardMetrics.appOffsetTop).toBe("324px");
      expect(openKeyboardMetrics.keyboardOpen).toBe("true");
      expect(openKeyboardMetrics.bottomNavDisplay).toBe("none");
      expect(openKeyboardMetrics.rootTop).toBe(324);
      expect(openKeyboardMetrics.rootHeight).toBe(520);
      expect(openKeyboardMetrics.rootBottom).toBe(844);
      // Header remains pinned at the top of the visible screen below the 59px Dynamic Island.
      expect(openKeyboardMetrics.headerScreenTop).toBeGreaterThanOrEqual(59);
      expect(openKeyboardMetrics.headerScreenBottom).toBeLessThanOrEqual(120);
      // Message list stays visible and scrollable directly above the composer.
      expect(openKeyboardMetrics.scrollerScreenTop).toBeGreaterThanOrEqual(openKeyboardMetrics.headerScreenBottom - 2);
      expect(openKeyboardMetrics.scrollerScreenBottom).toBeLessThanOrEqual(openKeyboardMetrics.composerScreenTop + 2);
      expect(openKeyboardMetrics.scrollerHeight).toBeGreaterThanOrEqual(250);
      expect(openKeyboardMetrics.scrollerScrollable).toBe(true);
      // Composer sits flush above the keyboard (520px visible height with --safe-bottom collapsed to 0),
      // never pushed up to the header with an occluded blank gap below it.
      expect(openKeyboardMetrics.composerScreenTop).toBeGreaterThan(400);
      expect(openKeyboardMetrics.composerScreenBottom).toBeGreaterThanOrEqual(520 - 16);
      expect(openKeyboardMetrics.composerScreenBottom).toBeLessThanOrEqual(520);

      // Closing the software keyboard clears inline viewport overrides so CSS restores full 100dvh (844px), offsetTop 0, and single 34px Home-bar clearance.
      const closedKeyboardMetrics = (await page.evaluate(`(() => {
        const vv = window.visualViewport;
        Object.defineProperty(vv, "height", { value: 844, configurable: true });
        Object.defineProperty(vv, "offsetTop", { value: 0, configurable: true });
        Object.defineProperty(window, "innerHeight", { value: 844, configurable: true });
        vv.dispatchEvent(new Event("resize"));
        vv.dispatchEvent(new Event("scroll"));

        const rootRect = document.getElementById("root").getBoundingClientRect();
        const pane = document.querySelector('[aria-label*="Thread under message"]');
        const composerBoxRect = pane.querySelector('textarea[aria-label="Reply…"]').parentElement.getBoundingClientRect();
        const bottomNav = document.querySelector("[data-mobile-bottom-nav]");
        return {
          appHeight: document.documentElement.style.getPropertyValue("--app-height"),
          appOffsetTop: document.documentElement.style.getPropertyValue("--app-offset-top"),
          keyboardOpen: document.documentElement.dataset.keyboardOpen,
          bottomNavDisplay: bottomNav ? getComputedStyle(bottomNav).display : "missing",
          rootTop: Math.round(rootRect.top),
          rootHeight: Math.round(rootRect.height),
          composerBottom: Math.round(composerBoxRect.bottom),
        };
      })()`)) as {
        appHeight: string;
        appOffsetTop: string;
        keyboardOpen: string | undefined;
        bottomNavDisplay: string;
        rootTop: number;
        rootHeight: number;
        composerBottom: number;
      };
      expect(closedKeyboardMetrics.appHeight).toBe("");
      expect(closedKeyboardMetrics.appOffsetTop).toBe("");
      expect(closedKeyboardMetrics.keyboardOpen).toBe("false");
      expect(closedKeyboardMetrics.bottomNavDisplay).toBe("block");
      expect(closedKeyboardMetrics.rootTop).toBe(0);
      expect(closedKeyboardMetrics.rootHeight).toBe(844);
      expect(closedKeyboardMetrics.composerBottom).toBeLessThanOrEqual(844 - 34);

      // Hardware keyboard (editable focused, full viewport height): keeps 100dvh and bottom nav visible.
      const hardwareKeyboardMetrics = (await page.evaluate(`(() => {
        const ta = document.querySelector('textarea[aria-label="Reply…"]');
        ta.focus();
        window.visualViewport.dispatchEvent(new Event("resize"));
        const bottomNav = document.querySelector("[data-mobile-bottom-nav]");
        return {
          activeTag: document.activeElement?.tagName,
          appHeight: document.documentElement.style.getPropertyValue("--app-height"),
          keyboardOpen: document.documentElement.dataset.keyboardOpen,
          bottomNavDisplay: bottomNav ? getComputedStyle(bottomNav).display : "missing",
        };
      })()`)) as { activeTag: string; appHeight: string; keyboardOpen: string | undefined; bottomNavDisplay: string };
      expect(hardwareKeyboardMetrics).toEqual({
        activeTag: "TEXTAREA",
        appHeight: "",
        keyboardOpen: "false",
        bottomNavDisplay: "block",
      });

      // Pinch-zoom while focused on an editable element clears viewport overrides and restores bottom nav.
      const pinchZoomMetrics = (await page.evaluate(`(() => {
        const vv = window.visualViewport;
        Object.defineProperty(vv, "height", { value: 520, configurable: true });
        Object.defineProperty(vv, "offsetTop", { value: 120, configurable: true });
        Object.defineProperty(vv, "scale", { value: 1.5, configurable: true });
        vv.dispatchEvent(new Event("resize"));
        const bottomNav = document.querySelector("[data-mobile-bottom-nav]");
        const result = {
          appHeight: document.documentElement.style.getPropertyValue("--app-height"),
          appOffsetTop: document.documentElement.style.getPropertyValue("--app-offset-top"),
          keyboardOpen: document.documentElement.dataset.keyboardOpen,
          bottomNavDisplay: bottomNav ? getComputedStyle(bottomNav).display : "missing",
        };
        Object.defineProperty(vv, "scale", { value: 1, configurable: true });
        Object.defineProperty(vv, "height", { value: 844, configurable: true });
        Object.defineProperty(vv, "offsetTop", { value: 0, configurable: true });
        vv.dispatchEvent(new Event("resize"));
        return result;
      })()`)) as { appHeight: string; appOffsetTop: string; keyboardOpen: string | undefined; bottomNavDisplay: string };
      expect(pinchZoomMetrics).toEqual({
        appHeight: "",
        appOffsetTop: "",
        keyboardOpen: "false",
        bottomNavDisplay: "block",
      });

      // Stale short visualViewport height after returning to foreground with NO editable focus never pins #root or hides bottom nav,
      // and blurring out of an active keyboard session clears stale overrides on the next animation frame.
      const staleRecoveryMetrics = (await page.evaluate(`(async () => {
        const vv = window.visualViewport;
        const ta = document.querySelector('textarea[aria-label="Reply…"]');
        ta.focus();
        Object.defineProperty(vv, "height", { value: 520, configurable: true });
        Object.defineProperty(window, "innerHeight", { value: 520, configurable: true });
        Object.defineProperty(vv, "offsetTop", { value: 324, configurable: true });
        vv.dispatchEvent(new Event("resize"));
        const whileFocusedOpen = document.documentElement.dataset.keyboardOpen;

        // Blur without restoring vv.height (simulating iOS stale visualViewport after background resume).
        ta.blur();
        window.dispatchEvent(new Event("pageshow"));
        await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
        const rootRect = document.getElementById("root").getBoundingClientRect();
        const bottomNav = document.querySelector("[data-mobile-bottom-nav]");
        const afterBlur = {
          whileFocusedOpen,
          appHeight: document.documentElement.style.getPropertyValue("--app-height"),
          appOffsetTop: document.documentElement.style.getPropertyValue("--app-offset-top"),
          keyboardOpen: document.documentElement.dataset.keyboardOpen,
          rootHeight: Math.round(rootRect.height),
          bottomNavDisplay: bottomNav ? getComputedStyle(bottomNav).display : "missing",
        };
        Object.defineProperty(vv, "height", { value: 844, configurable: true });
        Object.defineProperty(window, "innerHeight", { value: 844, configurable: true });
        Object.defineProperty(vv, "offsetTop", { value: 0, configurable: true });
        vv.dispatchEvent(new Event("resize"));
        return afterBlur;
      })()`)) as {
        whileFocusedOpen: string | undefined;
        appHeight: string;
        appOffsetTop: string;
        keyboardOpen: string | undefined;
        rootHeight: number;
        bottomNavDisplay: string;
      };
      expect(staleRecoveryMetrics).toEqual({
        whileFocusedOpen: "true",
        appHeight: "",
        appOffsetTop: "",
        keyboardOpen: "false",
        rootHeight: 844,
        bottomNavDisplay: "block",
      });

      // Software keyboard open with a long multiline draft and @ mention listbox preserves message reading context above both.
      await page.goto(`${server.url}/${hashForTarget(channel)}`, { waitUntil: "networkidle" });
      await composer.waitFor();
      await composer.click();
      await composer.fill("L1\nL2\nL3\nL4\nL5\nL6\nL7\nL8\nL9\nL10");
      const keyboardContextMetrics = (await page.evaluate(`(async () => {
        const vv = window.visualViewport;
        Object.defineProperty(vv, "height", { value: 490, configurable: true });
        Object.defineProperty(vv, "offsetTop", { value: 0, configurable: true });
        Object.defineProperty(window, "innerHeight", { value: 490, configurable: true });
        vv.dispatchEvent(new Event("resize"));
        await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
        const ta = document.querySelector("[data-composer-box] textarea");
        const scroller = document.querySelector("main [data-message-scroller]");
        return {
          textareaHeight: Math.round(ta.getBoundingClientRect().height),
          textBelow: Math.round(ta.scrollHeight - ta.clientHeight - ta.scrollTop),
          scrollerHeight: Math.round(scroller.getBoundingClientRect().height),
        };
      })()`)) as { textareaHeight: number; textBelow: number; scrollerHeight: number };
      expect(keyboardContextMetrics.textareaHeight).toBeLessThanOrEqual(112);
      // The last line, where the text is being written, is in sight in the lower box.
      expect(keyboardContextMetrics.textBelow).toBeLessThanOrEqual(1);
      expect(keyboardContextMetrics.scrollerHeight).toBeGreaterThanOrEqual(240);

      // The keyboard comes up with the cursor inside a line of that draft: the line is in sight, and the start stays put for whoever writes there.
      const cursorInLine = (await page.evaluate(`(async () => {
        const vv = window.visualViewport;
        const ta = document.querySelector("[data-composer-box] textarea");
        const frames = () => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
        const keyboard = async (height) => {
          Object.defineProperty(vv, "height", { value: height, configurable: true });
          Object.defineProperty(window, "innerHeight", { value: height, configurable: true });
          vv.dispatchEvent(new Event("resize"));
          await frames();
        };
        const seen = [];
        for (const line of [1, 7, 10]) {
          await keyboard(844);
          const at = ta.value.indexOf("L" + line) + 1;
          ta.setSelectionRange(at, at);
          ta.scrollTop = 0;
          await keyboard(490);
          const style = getComputedStyle(ta);
          const top = parseFloat(style.paddingTop) + (line - 1) * parseFloat(style.lineHeight);
          seen.push({ line, inSight: ta.scrollTop <= top && top + parseFloat(style.lineHeight) <= ta.scrollTop + ta.clientHeight, cursor: ta.selectionStart === at, atStart: ta.scrollTop === 0 });
        }
        return seen;
      })()`)) as { line: number; inSight: boolean; cursor: boolean; atStart: boolean }[];
      expect(cursorInLine).toEqual([
        { line: 1, inSight: true, cursor: true, atStart: true },
        { line: 7, inSight: true, cursor: true, atStart: false },
        { line: 10, inSight: true, cursor: true, atStart: false },
      ]);

      await composer.fill("Line 1\nLine 2\nLine 3\nLine 4 @");
      await page.evaluate(`(() => {
        const ta = document.querySelector("[data-composer-box] textarea");
        ta.focus();
        ta.setSelectionRange(ta.value.length, ta.value.length);
        ta.dispatchEvent(new Event("select", { bubbles: true }));
      })()`);
      await page.locator('[role="listbox"][aria-label="Mention"]').waitFor({ state: "visible" });
      const mentionKeyboardMetrics = (await page.evaluate(`(async () => {
        await new Promise((resolve) => requestAnimationFrame(resolve));
        const header = document.querySelector("main header").getBoundingClientRect();
        const listbox = document.querySelector('[role="listbox"][aria-label="Mention"]').getBoundingClientRect();
        const result = {
          headerBottom: Math.round(header.bottom),
          listboxTop: Math.round(listbox.top),
          listboxHeight: Math.round(listbox.height),
        };
        const vv = window.visualViewport;
        Object.defineProperty(vv, "height", { value: 844, configurable: true });
        Object.defineProperty(vv, "offsetTop", { value: 0, configurable: true });
        Object.defineProperty(window, "innerHeight", { value: 844, configurable: true });
        vv.dispatchEvent(new Event("resize"));
        return result;
      })()`)) as { headerBottom: number; listboxTop: number; listboxHeight: number };
      expect(mentionKeyboardMetrics.listboxTop).toBeGreaterThanOrEqual(mentionKeyboardMetrics.headerBottom + 80);
      expect(mentionKeyboardMetrics.listboxHeight).toBeLessThanOrEqual(180);
      await composer.fill("");

      // At 375px width, a long channel with active channel + thread work and unread thread mention stays single-row with clickable controls.
      await apiCall("POST", "/api/channels", {
        name: "pier-dogfooding",
        private: false,
        members: [workspace.agent.handle, "bob"],
      });
      const channelsRes = await apiCall<{ channels: { id: string; target: string }[] }>("GET", "/api/channels");
      const longChannelId = channelsRes.channels.find((entry) => entry.target === "#pier-dogfooding")!.id;
      const rootMsg = await apiCall<{ message: { conv_seq: number } }>(
        "POST",
        `/api/conversations/${encodeURIComponent("#pier-dogfooding")}/messages`,
        { content: "Checking compact single-row channel header at 375px." },
        secondHuman.token,
      );
      const threadMsg = await apiCall<{ message: { conversation_id: string } }>(
        "POST",
        `/api/conversations/${encodeURIComponent(`#pier-dogfooding:${rootMsg.message.conv_seq}`)}/messages`,
        { content: `@${workspace.owner.handle} Unread thread reply for mobile header test.` },
        secondHuman.token,
      );
      const createdRunIds = await database.db.transaction(async (tx) => {
        const helper = await createActor(tx, "agent", {
          handle: "helper-thread",
          displayName: "helper-thread",
          defaultRunnerId: workspace.runnerId,
          runtime: "claude",
        });
        await tx.insert(schema.conversationMembers).values({ conversationId: longChannelId, actorId: helper.id });
        const channelRun = await startRun(tx, workspace, { targetConversationId: longChannelId, status: "running" });
        const threadRun = await startRun(tx, workspace, { agentId: helper.id, targetConversationId: threadMsg.message.conversation_id, status: "running" });
        return [channelRun.id, threadRun.id];
      });

      await page.setViewportSize({ width: 375, height: 812 });
      await page.goto(`${server.url}/#/c/pier-dogfooding`, { waitUntil: "networkidle" });
      await page.reload({ waitUntil: "networkidle" });
      await page.locator('textarea[aria-label="Message #pier-dogfooding"]').waitFor();
      await page.locator("[data-header-thread-work]").waitFor();
      await page.locator("[data-header-unread-threads]").waitFor();

      const compactHeaderMetrics = (await page.evaluate(`(() => {
        const header = document.querySelector("main header");
        const h1 = header?.querySelector("h1");
        const details = [...(header?.querySelectorAll("button") ?? [])].find((b) => b.textContent?.trim() === "Details");
        const workLink = header?.querySelector("[data-header-thread-work]");
        return {
          overflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
          headerHeight: header ? Math.round(header.getBoundingClientRect().height) : 999,
          wrapped: h1 && details ? details.getBoundingClientRect().top > h1.getBoundingClientRect().bottom - 4 : true,
          workLabel: workLink?.getAttribute("aria-label") ?? "",
        };
      })()`)) as { overflow: number; headerHeight: number; wrapped: boolean; workLabel: string };
      expect(compactHeaderMetrics.overflow).toBeLessThanOrEqual(0);
      expect(compactHeaderMetrics.headerHeight).toBeLessThanOrEqual(44);
      expect(compactHeaderMetrics.wrapped).toBe(false);
      expect(compactHeaderMetrics.workLabel).toContain(`@${workspace.agent.handle} is working`);
      expect(compactHeaderMetrics.workLabel).toContain(`@helper-thread is working in #pier-dogfooding:${rootMsg.message.conv_seq}`);

      // Verify the unread threads list, thread-work indicator, Details, and Back are all clickable at 375px.
      await page.locator("[data-header-unread-threads]").click();
      await page.locator(`[data-unread-thread-row="${rootMsg.message.conv_seq}"]`).click();
      await page.locator(`section[aria-label="Thread under message ${rootMsg.message.conv_seq} of #pier-dogfooding"]`).waitFor();
      await page.getByRole("button", { name: "Close the thread" }).click();
      await page.locator("[data-header-thread-work]").click();
      await page.locator(`section[aria-label="Thread under message ${rootMsg.message.conv_seq} of #pier-dogfooding"]`).waitFor();
      await page.getByRole("button", { name: "Close the thread" }).click();
      await page.getByRole("button", { name: "Details", exact: true }).click();
      await page.locator('section[aria-label="Details of #pier-dogfooding"]').waitFor();
      await page.getByRole("button", { name: "Close channel details" }).click();
      await page.getByRole("link", { name: "Back to all conversations" }).click();
      await page.locator('nav[aria-label="Conversations"]').waitFor({ state: "visible" });
      for (const runId of createdRunIds) {
        await apiCall("POST", `/api/runs/${runId}/stop`, {});
      }
    } finally {
      await context.close();
    }

    // Also verify initial autoFocus (e.g. narrow fine-pointer mobile viewport or hardware-keyboard mode
    // where Composer autoFocus fires on conversation mount and opens a panned visualViewport):
    // the auto-focused input still stays pinned at the bottom of the visible viewport above the keyboard.
    const autoFocusContext = await browser.newContext({
      viewport: { width: 390, height: 844 },
      deviceScaleFactor: 3,
      isMobile: false,
      hasTouch: false,
      userAgent: IPHONE_USER_AGENT,
    });
    try {
      const autoPage = await autoFocusContext.newPage();
      await autoPage.goto(server.url, { waitUntil: "networkidle" });
      await autoPage.locator("input#handle").waitFor();
      // `input#handle` uses `autoFocus` on initial Login mount.
      expect((await autoPage.evaluate('document.activeElement?.id ?? ""')) as string).toBe("handle");
      await autoPage.getByRole("button", { name: /API token/i }).click();
      await autoPage.fill("input#token", workspace.owner.token);
      await autoPage.getByRole("button", { name: /^Sign in$/i }).click();
      await autoPage.waitForSelector('main header:visible, nav[aria-label="Conversations"]:visible');

      await autoPage.goto(`${server.url}/${hashForTarget(channel)}`, { waitUntil: "networkidle" });
      const autoComposer = autoPage.locator(`textarea[aria-label="Message ${channel}"]`);
      await autoComposer.waitFor();
      expect((await autoPage.evaluate('document.activeElement?.tagName ?? "BODY"')) as string).toBe("TEXTAREA");

      const autoFocusKeyboardMetrics = (await autoPage.evaluate(`(() => {
        const vv = window.visualViewport;
        if (vv === null) throw new Error("visualViewport missing");
        Object.defineProperty(vv, "height", { value: 508, configurable: true });
        Object.defineProperty(window, "innerHeight", { value: 508, configurable: true });
        Object.defineProperty(vv, "offsetTop", { value: 336, configurable: true });
        vv.dispatchEvent(new Event("resize"));
        vv.dispatchEvent(new Event("scroll"));

        const scroller = document.querySelector("main [data-message-scroller]");
        const scrollerRect = scroller.getBoundingClientRect();
        const textarea = document.querySelector('main textarea');
        const composerBoxRect = textarea.parentElement.getBoundingClientRect();
        return {
          scrollerScreenTop: Math.round(scrollerRect.top - vv.offsetTop),
          scrollerHeight: Math.round(scrollerRect.height),
          composerScreenTop: Math.round(composerBoxRect.top - vv.offsetTop),
          composerScreenBottom: Math.round(composerBoxRect.bottom - vv.offsetTop),
        };
      })()`)) as {
        scrollerScreenTop: number;
        scrollerHeight: number;
        composerScreenTop: number;
        composerScreenBottom: number;
      };
      expect(autoFocusKeyboardMetrics.scrollerScreenTop).toBeGreaterThanOrEqual(40);
      expect(autoFocusKeyboardMetrics.scrollerHeight).toBeGreaterThanOrEqual(250);
      expect(autoFocusKeyboardMetrics.composerScreenTop).toBeGreaterThan(380);
      expect(autoFocusKeyboardMetrics.composerScreenBottom).toBeGreaterThanOrEqual(508 - 32);
      expect(autoFocusKeyboardMetrics.composerScreenBottom).toBeLessThanOrEqual(508);
    } finally {
      await autoFocusContext.close();
    }
  }, 45_000);

  it("persists drafts across kill, deduplicates lost-response retries via idempotency_key, blocks offline sends, and isolates account switches", async ({ web }) => {
    const { api: apiCall, browser, server, signIn, workspace } = web;
    const context = await browser.newContext({
      viewport: { width: 390, height: 844 },
      isMobile: true,
      hasTouch: true,
      userAgent: IPHONE_USER_AGENT,
    });

    try {
      const page1 = await context.newPage();
      await signIn(page1);

      await page1.goto(`${server.url}/${hashForTarget(channel)}`, { waitUntil: "networkidle" });
      const composer1 = page1.locator(`textarea[aria-label="Message ${channel}"]`);
      await composer1.waitFor();
      await composer1.fill("Survived process kill and lost response");

      // Intercept the first send right after the real server stores it (201) through the active Service Worker
      // and drop the response before `api.send` receives it, simulating cellular loss mid-response.
      // Only the send itself: the box also asks `…/messages/preview` whom the draft is for (T-1137).
      await page1.evaluate(`(() => {
        const originalFetch = window.fetch.bind(window);
        window.fetch = async (input, init) => {
          const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
          if (init?.method === "POST" && new URL(url, location.href).pathname.endsWith("/messages") && typeof init.body === "string") {
            const parsed = JSON.parse(init.body);
            window.__firstAttemptKey = parsed.idempotency_key;
            const response = await originalFetch(input, init);
            window.__firstUpstreamStatus = response.status;
            throw new TypeError("Network connection lost before response arrived");
          }
          return originalFetch(input, init);
        };
      })()`);

      await page1.getByRole("button", { name: "Send" }).click();
      await page1.waitForSelector('[role="alert"]');
      const firstSend = (await page1.evaluate(
        "({ key: window.__firstAttemptKey, status: window.__firstUpstreamStatus })",
      )) as { key: string | undefined; status: number | undefined };
      expect(firstSend.status).toBe(201);
      expect(firstSend.key).toBeDefined();
      const capturedFirstKey = firstSend.key;
      // Kill the page (simulating iOS background eviction).
      await page1.close();

      // Reopen in a brand-new page: the draft and its original idempotency_key must still be there.
      const page2 = await context.newPage();
      await page2.goto(`${server.url}/${hashForTarget(channel)}`, { waitUntil: "networkidle" });
      const composer2 = page2.locator(`textarea[aria-label="Message ${channel}"]`);
      await composer2.waitFor();
      expect(await composer2.inputValue()).toBe("Survived process kill and lost response");

      await page2.evaluate(`(() => {
        const originalFetch = window.fetch.bind(window);
        window.fetch = async (input, init) => {
          const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
          if (init?.method === "POST" && new URL(url, location.href).pathname.endsWith("/messages") && typeof init.body === "string") {
            window.__retriedKey = JSON.parse(init.body).idempotency_key;
            const response = await originalFetch(input, init);
            window.__retryStatus = response.status;
            return response;
          }
          return originalFetch(input, init);
        };
      })()`);

      await page2.getByRole("button", { name: "Send" }).click();
      await expect.poll(async () => composer2.inputValue()).toBe("");
      const retrySend = (await page2.evaluate(
        "({ key: window.__retriedKey, status: window.__retryStatus })",
      )) as { key: string | undefined; status: number | undefined };
      expect(retrySend.key).toBe(capturedFirstKey);
      expect(retrySend.status).toBe(200);

      const storedMessages = await apiCall<{ messages: readonly { content: string }[] }>(
        "GET",
        `/api/conversations/${encodeURIComponent(channel)}/messages?peek=true&limit=50`,
      );
      expect(storedMessages.messages.filter((m) => m.content === "Survived process kill and lost response")).toHaveLength(1);

      // Now type a private draft as owner, go offline, verify Send is disabled, then switch session to Bob before reconnecting.
      await composer2.fill("Owner private draft before session switch");
      await context.setOffline(true);
      await page2.evaluate('window.dispatchEvent(new Event("offline"))');

      const offlineButton = page2.getByRole("button", { name: "Offline" });
      await offlineButton.waitFor();
      expect(await offlineButton.isDisabled()).toBe(true);

      // Obtain a real sign-in cookie + session_key for Bob on the server while page2 is offline.
      const bobLoginRes = await fetch(`${server.url}/auth/login`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          origin: server.url,
        },
        body: JSON.stringify({ token: secondHuman.token }),
      });
      expect(bobLoginRes.status).toBe(200);
      const bobCookieHeader = bobLoginRes.headers.get("set-cookie") ?? "";
      const cookiePair = bobCookieHeader.split(";")[0] ?? "";
      const eqAt = cookiePair.indexOf("=");
      const cookieName = cookiePair.slice(0, eqAt);
      const cookieValue = cookiePair.slice(eqAt + 1);
      const bobLogin = (await bobLoginRes.json()) as { session_key: string };

      const serverUrl = new URL(server.url);
      await context.addCookies([
        {
          name: cookieName,
          value: cookieValue,
          domain: serverUrl.hostname,
          path: "/",
          httpOnly: true,
          sameSite: "Lax",
        },
      ]);
      await page2.evaluate(`localStorage.setItem("pier.sessionKey", ${JSON.stringify(bobLogin.session_key)})`);

      // Reconnect: `/api/me` runs before re-enabling sends, sees Bob's actor.id !== owner's, wipes owner's draft, and mounts Bob's workspace.
      await context.setOffline(false);
      await page2.evaluate('window.dispatchEvent(new Event("online"))');

      await expect
        .poll(async () => page2.evaluate(`localStorage.getItem(${JSON.stringify(`pier.drafts.${workspace.owner.id}`)})`))
        .toBeNull();
      await expect.poll(async () => composer2.inputValue()).toBe("");

      const afterSwitchMessages = await apiCall<{ messages: readonly { content: string }[] }>(
        "GET",
        `/api/conversations/${encodeURIComponent(channel)}/messages?peek=true&limit=50`,
      );
      expect(afterSwitchMessages.messages.some((m) => m.content === "Owner private draft before session switch")).toBe(false);

      // Re-sign in as Bob in a sibling tab (rotating `pier.sessionKey` without changing `actor.id`):
      // `page2` must recreate its session-bound stores, keep Bob's unsent draft intact, and remain editable & sendable.
      await composer2.fill("Bob draft surviving same-actor session rotation");
      // Start the sign-in tab while both halves still match. The real login response installs the new
      // HttpOnly cookie and the signing-in tab immediately publishes its matching page key.
      const siblingTab = await context.newPage();
      await siblingTab.goto(`${server.url}/healthz`);
      const rotated = await siblingTab.evaluate(async token => {
        const response = await fetch("/auth/login", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ token }),
        });
        if (!response.ok) throw new Error(`Browser sign-in failed with HTTP ${response.status}.`);
        const { session_key: key } = await response.json() as { session_key: string };
        localStorage.setItem("pier.sessionKey", key);
        return key;
      }, secondHuman.token);
      expect(rotated).not.toBe(bobLogin.session_key);
      await siblingTab.close();

      await page2.getByRole("button", { name: "Send" }).waitFor({ timeout: 15_000 });
      await expect.poll(async () => composer2.inputValue()).toBe("Bob draft surviving same-actor session rotation");
      await composer2.fill("Bob message after same-actor session rotation");
      await page2.getByRole("button", { name: "Send" }).click();
      await expect.poll(async () => composer2.inputValue()).toBe("");

      // The composer empties as the message is sent, before the server has it.
      await expect.poll(async () => {
        const afterReloginMessages = await apiCall<{ messages: readonly { content: string }[] }>(
          "GET",
          `/api/conversations/${encodeURIComponent(channel)}/messages?peek=true&limit=50`,
        );
        return afterReloginMessages.messages.some((m) => m.content === "Bob message after same-actor session rotation");
      }, { timeout: 15_000 }).toBe(true);
      await page2.close();
    } finally {
      await context.close();
    }
  }, 45_000);

  it("upgrades cleanly across two real builds (preserving lazy DocEditor chunks on an open old tab) and boots offline with unsent drafts intact", async ({ web }) => {
    const { newContextOnDisk, server, webRoot, workspace } = web;
    await replaceDirectoryContents(webRoot, inject("webBuild"));

    const context = await newContextOnDisk({
      viewport: { width: 390, height: 844 },
      isMobile: true,
      hasTouch: true,
      userAgent: IPHONE_USER_AGENT,
    });

    try {
      const page = await context.newPage();
      let precompressedRootSeen = false;
      let precompressedAssetSeen = false;
      page.on("response", (response) => {
        const encoding = response.headers()["content-encoding"];
        const vary = response.headers()["vary"] ?? "";
        if ((encoding === "br" || encoding === "gzip") && /accept-encoding/i.test(vary)) {
          const url = new URL(response.url());
          if (url.pathname === "/" || url.pathname === "/index.html") precompressedRootSeen = true;
          if (url.pathname.startsWith("/assets/") && url.pathname.endsWith(".js")) precompressedAssetSeen = true;
        }
      });
      await page.goto(server.url, { waitUntil: "networkidle" });
      expect(precompressedRootSeen).toBe(true);
      expect(precompressedAssetSeen).toBe(true);
      const initialCaches = await waitForServiceWorkerShellCaches(page);
      expect(initialCaches).toHaveLength(1);
      const [cacheOne] = initialCaches;

      await page.getByRole("button", { name: /API token/i }).click();
      await page.fill("input#token", workspace.owner.token);
      await page.getByRole("button", { name: /^Sign in$/i }).click();
      await page.waitForSelector('main header:visible, nav[aria-label="Conversations"]:visible');

      await page.goto(`${server.url}/${hashForTarget(channel)}`, { waitUntil: "networkidle" });
      const composer = page.locator(`textarea[aria-label="Message ${channel}"]`);
      await composer.waitFor();
      await composer.fill("Draft surviving build-1 to build-2 rollout and offline restart");

      // Deploy build 2 on the server (removing build 1's hashed JS/DocEditor chunks from disk).
      await replaceDirectoryContents(webRoot, inject("webUpgradeBuild"));

      // Trigger Service Worker update while build 1's page is still open (before DocEditor was ever loaded).
      const upgradedCaches = (await page.evaluate(UPDATE_SW_AND_GET_CACHES_SCRIPT)) as readonly string[];
      expect(upgradedCaches).toHaveLength(2);
      expect(upgradedCaches).toContain(cacheOne);
      const cacheTwo = upgradedCaches.find((key) => key !== cacheOne);
      expect(cacheTwo).toBeDefined();
      // All of build 2 is there: offline, build 1's copy of a missing file would stand in for it unseen.
      const kept = (await page.evaluate(
        `caches.open(${JSON.stringify(cacheTwo)}).then((cache) => cache.keys()).then((all) => all.map((request) => new URL(request.url).pathname))`,
      )) as readonly string[];
      const built = (await readdir(inject("webUpgradeBuild"), { recursive: true })).map((file) => `/${file}`).filter(shouldPrecacheShellPath);
      expect(built.filter((path) => !kept.includes(path))).toEqual([]);

      // On the still-open build-1 page, navigate to the Doc and open lazy-loaded CodeMirror DocEditor:
      // build-2's Service Worker serves build-1's DocEditor chunk from the retained prior shell cache without 404 or reload loop.
      let navigationCount = 0;
      page.on("framenavigated", (frame) => {
        if (frame === page.mainFrame() && !frame.url().includes("#")) navigationCount += 1;
      });
      await page.evaluate(`location.hash = ${JSON.stringify(`#/d/${docRef}`)}`);
      await page.getByRole("button", { name: "Edit", exact: true }).click();
      await page.waitForSelector('.cm-content[contenteditable="true"]');
      expect(navigationCount).toBe(0);

      // Close the app, go completely offline, and cold-start directly into the conversation.
      await page.close();
      await context.setOffline(true);

      let markReadRequests = 0;
      const offlinePage = await context.newPage();
      offlinePage.on("request", (req) => {
        if (req.url().includes("/read") && req.method() === "POST") markReadRequests += 1;
      });

      await offlinePage.goto(`${server.url}/${hashForTarget(channel)}`, { waitUntil: "domcontentloaded" });
      const offlineTextarea = offlinePage.locator(`textarea[aria-label="Message ${channel}"]`);
      await offlineTextarea.waitFor({ timeout: 15_000 });
      expect(await offlineTextarea.inputValue()).toBe("Draft surviving build-1 to build-2 rollout and offline restart");
      expect(await offlinePage.getByRole("button", { name: "Offline" }).isDisabled()).toBe(true);
      expect(markReadRequests).toBe(0);
      // The reader's portrait is drawn from the stylesheet the worker kept (T-1744).
      await expect.poll(() => offlinePage.evaluate('getComputedStyle(document.querySelector("[data-portrait]")).backgroundImage.startsWith("url(")')).toBe(true);

      // Come back online: `/api/me` verifies automatically and mounts the live build-2 workspace with the draft intact.
      await context.setOffline(false);
      await offlinePage.evaluate('window.dispatchEvent(new Event("online"))');
      await offlinePage.getByRole("button", { name: "Send" }).waitFor({ timeout: 15_000 });
      const liveComposer = offlinePage.locator(`textarea[aria-label="Message ${channel}"]`);
      expect(await liveComposer.inputValue()).toBe("Draft surviving build-1 to build-2 rollout and offline restart");
      await offlinePage.close();
    } finally {
      await context.close();
    }
  }, 45_000);

  it("opens from the worker's cached page, says when a deploy made it old, and its Reload gets the new build before the new worker is in (T-579)", async ({ web }) => {
    const { browser, server, signIn, webRoot } = web;
    await replaceDirectoryContents(webRoot, inject("webBuild"));
    await stampReleaseCommit(webRoot, COMMIT_A);
    const context = await browser.newContext({
      viewport: { width: 390, height: 844 },
      isMobile: true,
      hasTouch: true,
      userAgent: IPHONE_USER_AGENT,
    });

    try {
      const page = await context.newPage();
      await signIn(page);
      await waitForServiceWorkerShellCaches(page);
      await page.close();

      // Deploy build 2 and its server; the browser has not installed build 2's worker yet.
      await replaceDirectoryContents(webRoot, inject("webUpgradeBuild"));
      await stampReleaseCommit(webRoot, COMMIT_B);
      await keepWorkerOf(webRoot, inject("webBuild"));
      RELEASE.build = { version: "0.0.0-b", commit: COMMIT_B, built_at: "2026-12-13T11:00:00.000Z" };

      // Reopening shows the cached build-1 page at once, and it knows it is older than the server.
      const reopened = await context.newPage();
      const target = `${server.url}/${hashForTarget(channel)}`;
      await reopened.goto(target, { waitUntil: "networkidle" });
      expect(await builtFrom(reopened)).toBe(COMMIT_A);
      const banner = reopened.getByRole("status").filter({ hasText: "Server updated to Pier 0.0.0-b" });
      await banner.waitFor();

      // A plain reload would get the same cached page; the banner's Reload asks the network.
      await reopened.reload({ waitUntil: "networkidle" });
      expect(await builtFrom(reopened)).toBe(COMMIT_A);
      await banner.waitFor();
      // The entry's state (where Back returns to) survives the reload.
      await reopened.evaluate(`history.replaceState({ ...history.state, t579: "kept" }, "")`);
      // Reload first puts its marker on the entry with `history.replaceState`, which Playwright also counts as a
      // navigation, so wait for a new document instead: the first one after the click has to be build 2.
      const documents: Promise<unknown>[] = [];
      const onDocument = () => void documents.push(builtFrom(reopened));
      reopened.on("domcontentloaded", onDocument);
      await Promise.all([reopened.waitForEvent("load"), banner.getByRole("button", { name: "Reload" }).click()]);
      await reopened.waitForLoadState("networkidle");
      reopened.off("domcontentloaded", onDocument);
      expect(await Promise.all(documents)).toEqual([COMMIT_B]);
      expect(await builtFrom(reopened)).toBe(COMMIT_B);
      expect(await reopened.evaluate(`history.state?.t579 ?? null`)).toBe("kept");
      await reopened.locator(`textarea[aria-label="Message ${channel}"]`).waitFor();
      expect(reopened.url()).toBe(target);
      expect(await banner.count()).toBe(0);
    } finally {
      RELEASE.build = { version: `0.0.0-${COMMIT_A}`, commit: COMMIT_A, built_at: "2026-12-13T10:00:00.000Z" };
      await context.close();
    }
  }, 45_000);

  it("recovers from a silently dead WebSocket on foreground resume via 3s ping/pong probe and /api/me check without waiting 45s", async ({ web: { api: apiCall, browser, signIn } }) => {
    const context = await browser.newContext({
      viewport: { width: 390, height: 844 },
      isMobile: true,
      hasTouch: true,
      serviceWorkers: "block",
      userAgent: IPHONE_USER_AGENT,
    });
    const page = await context.newPage();

    let blackholeFirstSocket = false;
    let wsConnections = 0;
    let clientPingsSeen = 0;
    await page.routeWebSocket("**/ws/web", (ws) => {
      wsConnections += 1;
      const index = wsConnections;
      const upstream = ws.connectToServer();
      ws.onMessage((message) => {
        if (typeof message === "string") {
          try {
            if ((JSON.parse(message) as { type?: string }).type === "ping") clientPingsSeen += 1;
          } catch {
            // ignore
          }
        }
        if (index === 1 && blackholeFirstSocket) return;
        upstream.send(message);
      });
      upstream.onMessage((message) => {
        if (index === 1 && blackholeFirstSocket) return;
        ws.send(message);
      });
    });

    try {
      await signIn(page);
      await page.waitForURL(`**/${hashForTarget(channel)}`);
      await page.locator(`textarea[aria-label="Message ${channel}"]`).waitFor();
      await expect.poll(() => wsConnections).toBe(1);

      // Wait past the 1s post-ready coalesce window, then silently blackhole the first WebSocket (simulating iOS sleep NAT drop).
      await page.waitForTimeout(1_100);
      blackholeFirstSocket = true;

      // Another person sends a message while the phone's WebSocket is silently dead.
      const missedText = "Message sent while phone TCP socket silently died";
      await apiCall("POST", `/api/conversations/${encodeURIComponent(channel)}/messages`, { content: missedText }, secondHuman.token);

      // Returning to the foreground triggers a single ping probe, times out after 3s, reconnects, verifies /api/me, and catches up.
      await page.evaluate(`(() => {
        document.dispatchEvent(new Event("visibilitychange"));
        window.dispatchEvent(new Event("pageshow"));
        window.dispatchEvent(new Event("online"));
      })()`);

      // Exactly: the conversation list's preview ("@bob: Message sent while…") may hold the same words.
      // The 10 s this waits is the bound on recovery: the 3 s probe and a reconnect, far from the 45 s of silence.
      await page.getByText(missedText, { exact: true }).waitFor({ timeout: 10_000 });
      expect(clientPingsSeen).toBe(1);
      expect(wsConnections).toBe(2);
      expect(await page.getByRole("button", { name: "Send" }).isVisible()).toBe(true);

      // Healthy live connection: returning to foreground after the coalesce window sends 1 ping/pong and stays on socket #2.
      await page.waitForTimeout(1_100);
      await page.evaluate(`(() => {
        document.dispatchEvent(new Event("visibilitychange"));
        window.dispatchEvent(new Event("pageshow"));
      })()`);
      await expect.poll(() => clientPingsSeen).toBe(2);
      expect(wsConnections).toBe(2);
    } finally {
      await context.close();
    }
  }, 90_000);

  it("shows nothing when the sign-in notices fail to load, and shows them once the network comes back", async ({ web: { browser, database, server, signIn } }) => {
    const context = await browser.newContext({ serviceWorkers: "block" });
    const setEnds = (ms: number) => database.db.update(schema.webSessions).set({ expiresAt: new Date(Date.now() + ms) });
    try {
      const page = await context.newPage();
      let block = true;
      await page.route("**/assets/SignInNotices-*.js", async (route) => {
        await (block ? route.abort("failed") : route.continue());
      });
      await signIn(page);
      await setEnds(3 * 24 * 60 * 60 * 1_000 - 60_000);
      await page.goto(`${server.url}/${hashForTarget(channel)}`);
      await page.reload({ waitUntil: "networkidle" });
      await page.locator(`textarea[aria-label="Message ${channel}"]`).waitFor();
      expect(await page.getByText(/Could not load|Your sign-in on this device ends/).count()).toBe(0);

      block = false;
      await page.evaluate(`window.dispatchEvent(new Event("online"))`);
      await page.getByRole("status").filter({ hasText: "Your sign-in on this device ends in 3 days." }).waitFor({ timeout: 10_000 });
    } finally {
      await setEnds(30 * 24 * 60 * 60 * 1_000);
      await context.close();
    }
  }, 90_000);

  it("recovers from failed lazy route and secondary panel chunk loads with Retry without white-screening or blocking the channel", async ({ web: { browser, server, signIn } }) => {
    const context = await browser.newContext({
      viewport: { width: 1280, height: 800 },
      serviceWorkers: "block",
    });
    try {
      const page = await context.newPage();
      await signIn(page);
      await page.goto(`${server.url}/${hashForTarget(channel)}`, { waitUntil: "networkidle" });
      const composer = page.locator(`textarea[aria-label="Message ${channel}"]`);
      await composer.waitFor();

      // Track document reloads via both a JS window sentinel and Playwright's `load` event so any
      // accidental `window.location.reload()` from `vite:preloadError` fails the test immediately.
      let pageReloads = 0;
      page.on("load", () => {
        pageReloads += 1;
      });
      await page.evaluate("window.__pierNoReloadSentinel = 'alive'");

      // 1. Secondary panel chunk failure while ONLINE (weak network): must NOT trigger an automatic
      //    page reload; the error renders inside the Details side panel while the channel stream and
      //    composer keep unsent text and stay editable. Clicking Try again recovers with 0 reloads.
      await composer.fill("Unsent draft before panel failure");
      let blockChannelDetails = true;
      await page.route("**/assets/ChannelDetailsPane-*.js", async (route) => {
        if (blockChannelDetails) {
          await route.abort("failed");
          return;
        }
        await route.continue();
      });

      await page.getByRole("button", { name: "Details", exact: true }).click();

      const detailsPane = page.locator(`section[aria-label="Details of ${channel}"]`);
      await detailsPane
        .getByRole("alert")
        .filter({ hasText: /Could not load channel details\./i })
        .waitFor({ timeout: 10_000 });
      expect(pageReloads).toBe(0);
      expect(await page.evaluate("window.__pierNoReloadSentinel")).toBe("alive");
      // Channel composer keeps the draft and stays editable beside the failed side panel.
      expect(await composer.inputValue()).toBe("Unsent draft before panel failure");
      await composer.fill("Still editable while panel chunk failed");
      expect(await composer.inputValue()).toBe("Still editable while panel chunk failed");

      // Restore the chunk and retry inside the panel without reloading the document.
      blockChannelDetails = false;
      await detailsPane.getByRole("button", { name: "Try again" }).click();
      await page.locator("#channel-details").waitFor({ timeout: 10_000 });
      expect(pageReloads).toBe(0);
      expect(await page.evaluate("window.__pierNoReloadSentinel")).toBe("alive");

      // Close Details and clear the draft before testing a lazy top-level route failure.
      await detailsPane.getByRole("button", { name: "Close channel details" }).click();
      await composer.fill("");

      // 2. Top-level lazy route chunk failure while OFFLINE (Board): shows offline recovery prompt
      //    (no white screen), keeps the sidebar interactive, and recovers via Try again on reconnect.
      let blockBoard = true;
      await page.route("**/assets/Board-*.js", async (route) => {
        if (blockBoard) {
          await route.abort("failed");
          return;
        }
        await route.continue();
      });

      await context.setOffline(true);
      await page.evaluate('window.dispatchEvent(new Event("offline"))');
      await page.locator('nav[aria-label="Conversations"]').getByRole("link", { name: /^Board\b/ }).click();

      const routeAlert = page.locator("main").getByRole("alert").filter({ hasText: /Could not load this page/i });
      await routeAlert.waitFor({ timeout: 10_000 });
      expect(await routeAlert.textContent()).toMatch(/while offline/i);
      expect(await page.locator("main").getByRole("button", { name: "Reload page" }).isVisible()).toBe(true);

      // Sidebar remains interactive: user can navigate back to the channel while offline (clearing the route error).
      await page.locator('nav[aria-label="Conversations"]').getByRole("link", { name: new RegExp(`^${channel.slice(1)}\\b`) }).click();
      await page.locator("main header").getByRole("heading", { name: channel.slice(1) }).waitFor({ timeout: 10_000 });
      expect(await routeAlert.count()).toBe(0);

      // Return to Board while still blocked, then restore network and click Try again.
      await page.locator('nav[aria-label="Conversations"]').getByRole("link", { name: /^Board\b/ }).click();
      await routeAlert.waitFor({ timeout: 10_000 });

      blockBoard = false;
      await context.setOffline(false);
      await page.evaluate('window.dispatchEvent(new Event("online"))');
      await page.locator("main").getByRole("button", { name: "Try again" }).click();
      await page.getByRole("heading", { name: "Board", exact: true }).waitFor({ timeout: 10_000 });
      expect(pageReloads).toBe(0);

      // 3. Navigating from a failed DocPage directly to another Doc while ONLINE (resetKey change
      //    without clicking Try again) must neither auto-reload nor reuse the cached rejection.
      let blockDocPage = true;
      await page.route("**/assets/DocPage-*.js", async (route) => {
        if (blockDocPage) {
          await route.abort("failed");
          return;
        }
        await route.continue();
      });

      await page.evaluate(`location.hash = "#/d/D-999999"`);
      await routeAlert.waitFor({ timeout: 10_000 });
      expect(pageReloads).toBe(0);
      expect(await page.evaluate("window.__pierNoReloadSentinel")).toBe("alive");

      blockDocPage = false;
      await page.evaluate(`location.hash = ${JSON.stringify(`#/d/${docRef}`)}`);
      await page.getByText("PWA Shell Upgrade Doc", { exact: true }).first().waitFor({ timeout: 10_000 });
      expect(pageReloads).toBe(0);
      expect(await page.evaluate("window.__pierNoReloadSentinel")).toBe("alive");
    } finally {
      await context.close();
    }
  }, 45_000);

  it("shows a channel created and a channel guide bound elsewhere after a healthy foreground resume (T-1743)", async ({
    web: { api, browser, server, signIn, workspace },
  }) => {
    const context = await browser.newContext({ viewport: { width: 1440, height: 990 }, serviceWorkers: "block" });
    try {
      const page = await context.newPage();
      await signIn(page);
      await page.goto(`${server.url}/#/c/${workspace.channelName}`, { waitUntil: "domcontentloaded" });
      const sidebar = page.locator('nav[aria-label="Conversations"]');
      await sidebar.getByText(workspace.channelName, { exact: true }).first().waitFor({ timeout: 5_000 });

      await page.evaluate(`(() => {
        Object.defineProperty(document, "visibilityState", { configurable: true, value: "hidden" });
        document.dispatchEvent(new Event("visibilitychange"));
      })()`);
      // The one read of a hidden tab, and only once something changed (T-2122).
      const inboxRefresh = page.waitForResponse((res) => res.url().endsWith("/api/inbox?needs_me=true"), { timeout: 5_000 });
      await api("POST", "/api/channels", { name: "review-channel", private: false, members: [] });
      await inboxRefresh;
      const { doc } = await api<{ doc: { ref: string } }>("POST", "/api/docs", { title: "Channel guide", content: "Guide body." });
      await api("POST", `/api/channels/${encodeURIComponent(workspace.channelName)}/guide`, { doc: doc.ref });

      await page.waitForTimeout(1_100);
      const channelsResume = page.waitForResponse(
        (res) => res.url().endsWith("/api/channels") && res.request().headers()["x-pier-cause"] === "resume",
        { timeout: 5_000 },
      );
      await page.evaluate(`(() => {
        Object.defineProperty(document, "visibilityState", { configurable: true, value: "visible" });
        document.dispatchEvent(new Event("visibilitychange"));
      })()`);
      await channelsResume;
      await sidebar.getByText("review-channel", { exact: true }).first().waitFor({ timeout: 5_000 });
      await page.locator("main header").getByRole("link", { name: new RegExp(doc.ref) }).waitFor({ timeout: 5_000 });
    } finally {
      await context.close();
    }
  }, 45_000);
});
