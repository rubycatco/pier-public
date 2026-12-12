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
import { cp, readdir, rm } from "node:fs/promises";
import { join } from "node:path";

import type { Page } from "playwright";
import { expect, inject } from "vitest";

import * as schema from "../packages/server/src/db/schema.ts";
import { createActor, startRun, type TestActor } from "../packages/server/src/db/testing.ts";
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

async function waitForServiceWorkerShellCaches(page: Page): Promise<readonly string[]> {
  return (await page.evaluate(WAIT_FOR_SW_CONTROLLER_SCRIPT)) as readonly string[];
}

const it = webTests({ writableWebRoot: true });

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
    // WebKit automation cannot authorize an OS push service. Only the browser's permission and subscription are substituted.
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
    try {
      const page = await context.newPage();
      await page.goto(server.url);
      await page.getByRole("button", { name: /API token/i }).click();
      await page.locator("input#token").fill(workspace.owner.token);
      await page.getByRole("button", { name: /^Sign in$/i }).click();
      const accountButton = page
        .locator('nav[aria-label="Conversations"]')
        .getByRole("button", { name: `@${workspace.owner.handle}` });
      await accountButton.click();
      await page.getByRole("menuitem", { name: /^Device notifications/ }).click();
      const notificationsDialog = page.getByRole("dialog", { name: "Device notifications" });
      await notificationsDialog.waitFor();
      await waitForServiceWorkerShellCaches(page);
      const preview = notificationsDialog.getByLabel("Notification preview");
      expect(await preview.inputValue()).toBe("hide");
      await preview.selectOption("show");
      await notificationsDialog.getByRole("button", { name: "Enable notifications" }).click();
      await notificationsDialog.getByRole("button", { name: "Turn off notifications" }).waitFor();
      expect(await database.db.select({ preview: schema.pushSubscriptions.preview }).from(schema.pushSubscriptions)).toEqual([{ preview: true }]);
      await notificationsDialog.getByRole("button", { name: "Close" }).click();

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
      const enabledMenuItem = page.getByRole("menuitem", { name: /^Device notifications/ });
      expect((await enabledMenuItem.textContent()) ?? "").toContain("On");
      await enabledMenuItem.click();
      await notificationsDialog.waitFor();
      await notificationsDialog.getByRole("button", { name: "Turn off notifications" }).click();
      await notificationsDialog.getByRole("button", { name: "Enable notifications" }).waitFor();
      expect(await database.db.select({ id: schema.pushSubscriptions.id }).from(schema.pushSubscriptions)).toEqual([]);
    } finally {
      await context.close();
    }
  }, 30_000);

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
          await page
            .locator('nav[aria-label="Conversations"]')
            .getByRole("button", { name: `@${workspace.owner.handle}` })
            .click();
          await page.getByRole("menuitem", { name: /^Runs\b/ }).waitFor();
          await page.getByRole("menuitem", { name: "Debug", exact: true }).waitFor();
          await page.getByRole("menuitem", { name: "Manage", exact: true }).waitFor();
          await page.keyboard.press("Escape");
        } else {
          await page.getByRole("heading", { name: "Activity" }).waitFor();
          expect(new URL(page.url()).hash).toBe("#/inbox");
        }
      } finally {
        await context.close();
      }
    }
  }, 30_000);

  it("serves manifest, apple-touch-icon, safe-area insets, >=44px list/menu rows with compact controls, no autoFocus, newline Return, and visualViewport keyboard layout", async ({ web }) => {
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

      // Tapping Channels in the bottom bar opens `#/` and stays there; conversation rows keep >= 44px touch targets.
      await mobileBottomNav.locator('a[data-mobile-nav="channels"]').click();
      await page.waitForURL("**/#/");
      const sidebarNav = page.locator('nav[aria-label="Conversations"]');
      await sidebarNav.waitFor();
      expect(await sidebarNav.locator('a[href="#/activity"]').isVisible()).toBe(false);
      const firstSidebarItem = await sidebarNav.locator("a:visible").first().boundingBox();
      expect(firstSidebarItem?.height).toBeGreaterThanOrEqual(44);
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
      await replyBox.click();
      expect((await page.evaluate('document.activeElement?.tagName ?? "BODY"')) as string).toBe("TEXTAREA");
      const openKeyboardMetrics = (await page.evaluate(`(async () => {
        const vv = window.visualViewport;
        if (vv === null) throw new Error("visualViewport missing");
        Object.defineProperty(vv, "height", { value: 520, configurable: true });
        Object.defineProperty(vv, "offsetTop", { value: 0, configurable: true });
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
        vv.dispatchEvent(new Event("resize"));
        await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
        const ta = document.querySelector("[data-composer-box] textarea");
        const scroller = document.querySelector("main [data-message-scroller]");
        return {
          textareaHeight: Math.round(ta.getBoundingClientRect().height),
          scrollerHeight: Math.round(scroller.getBoundingClientRect().height),
        };
      })()`)) as { textareaHeight: number; scrollerHeight: number };
      expect(keyboardContextMetrics.textareaHeight).toBeLessThanOrEqual(112);
      expect(keyboardContextMetrics.scrollerHeight).toBeGreaterThanOrEqual(240);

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

      // Verify unread-thread chip, thread-work indicator, Details, and Back are all clickable at 375px.
      await page.locator("[data-header-unread-threads]").click();
      await page.locator(`section[aria-label="Thread under message ${rootMsg.message.conv_seq} of #pier-dogfooding"]`).waitFor();
      await page.getByRole("button", { name: "Close the thread" }).click();
      await page.locator("[data-header-thread-work]").click();
      await page.locator(`section[aria-label="Thread under message ${rootMsg.message.conv_seq} of #pier-dogfooding"]`).waitFor();
      await page.getByRole("button", { name: "Close the thread" }).click();
      await page.getByRole("button", { name: "Details" }).click();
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
      await page1.evaluate(`(() => {
        const originalFetch = window.fetch.bind(window);
        window.fetch = async (input, init) => {
          const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
          if (init?.method === "POST" && url.includes("/messages") && typeof init.body === "string") {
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
          if (init?.method === "POST" && url.includes("/messages") && typeof init.body === "string") {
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

      const afterReloginMessages = await apiCall<{ messages: readonly { content: string }[] }>(
        "GET",
        `/api/conversations/${encodeURIComponent(channel)}/messages?peek=true&limit=50`,
      );
      expect(afterReloginMessages.messages.some((m) => m.content === "Bob message after same-actor session rotation")).toBe(true);
      await page2.close();
    } finally {
      await context.close();
    }
  }, 45_000);

  it("upgrades cleanly across two real builds (preserving lazy DocEditor chunks on an open old tab) and boots offline with unsent drafts intact", async ({ web }) => {
    const { browser, server, webRoot, workspace } = web;
    await replaceDirectoryContents(webRoot, inject("webBuild"));

    const context = await browser.newContext({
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
  }, 30_000);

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
});
