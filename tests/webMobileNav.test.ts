/**
 * Mobile default smart landing (`1A`) and compact 40px single-handed bottom navigation bar (`2`)
 * verified in WebKit at `375x812` (iPhone) and `1280x800` (desktop) (T-149).
 */

import { expect } from "vitest";

import * as schema from "../packages/server/src/db/schema.ts";
import { createActor, startRun, type TestActor } from "../packages/server/src/db/testing.ts";
import { hashForTarget } from "../packages/web/src/routeHash.ts";
import { describeWeb, webTest as it } from "./web/harness.ts";

const IPHONE_USER_AGENT =
  "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1";

const INSPECT_MOBILE_FIT_SCRIPT = `(() => {
  const docEl = document.documentElement;
  const clientWidth = docEl.clientWidth;
  const overflowing = [];
  for (const element of document.querySelectorAll("*")) {
    const style = getComputedStyle(element);
    if (style.display === "none" || style.visibility === "hidden") continue;
    if (style.textOverflow === "ellipsis" && style.overflowX === "hidden") continue;
    if (
      (style.overflowX === "auto" || style.overflowX === "scroll" || element.tagName === "MAIN") &&
      element.clientWidth > 0 &&
      element.scrollWidth > element.clientWidth + 1
    ) {
      overflowing.push(element.tagName.toLowerCase() + "." + element.className);
    }
  }
  const undersized = [];
  const zoomed = [];
  for (const control of document.querySelectorAll(
    'input:not([type="hidden"]):not([type="file"]):not([type="checkbox"]):not([type="radio"]), textarea, select, [contenteditable="true"]'
  )) {
    const rect = control.getBoundingClientRect();
    if (rect.width === 0 || rect.height === 0) continue;
    const fontSize = Number.parseFloat(getComputedStyle(control).fontSize);
    if (fontSize < 16) undersized.push(control.tagName.toLowerCase() + ":" + fontSize);
    control.focus();
    const scale = window.visualViewport?.scale ?? 1;
    if (scale !== 1) zoomed.push(control.tagName.toLowerCase() + ":" + scale);
  }
  return {
    clientWidth,
    docScrollWidth: docEl.scrollWidth,
    bodyScrollWidth: document.body.scrollWidth,
    visualScale: window.visualViewport?.scale ?? 1,
    overflowing,
    undersized,
    zoomed,
  };
})()`;

describeWeb("mobile smart default landing and compact bottom single-handed nav in WebKit (T-149)", () => {
  let member: TestActor;
  let generalChannel = "";

  it.beforeAll(async ({ web: { api, database, workspace } }) => {
    member = await database.db.transaction(async (tx) => {
      const actor = await createActor(tx, "human", { displayName: "Mobile Member", role: "member" });
      await tx.insert(schema.conversationMembers).values({
        conversationId: workspace.channelId,
        actorId: actor.id,
      });
      await startRun(tx, workspace, {
        status: "running",
        runtime: "claude",
        leaseExpiresAt: new Date(Date.now() + 600_000),
      });
      return actor;
    });

    generalChannel = `#${workspace.channelName}`;
    // Create an alphabetically earlier unjoined channel (`#aardvark`) and a second joined channel (`#zeta-focus`).
    await api("POST", "/api/channels", { name: "aardvark", private: false });
    await api("POST", "/api/channels", {
      name: "zeta-focus",
      private: false,
      members: [member.handle],
    });
  }, 60_000);

  it("keeps a two- or three-digit Threads count off the tab's icon from 320 to 420 px, open or not (T-1207)", async ({ web: { browser, signIn, workspace } }) => {
    // 99 and 100 threads with unread replies, one mentioning the reader: `@99` and `@99+` drop the `@` where it would reach
    // the icon, stay red, and the tab says the exact number.
    const threads = (total: number) => Array.from({ length: total }, (_, n) => ({
      conversation: { id: `00000000-0000-4000-8000-${String(n + 1).padStart(12, "0")}`, kind: "thread", name: null, target: `#${workspace.channelName}:${n + 1}` },
      unread: 1,
      unread_capped: false,
      mentioned: n === 0,
      last_chat_at: new Date(Date.now() - n * 60_000).toISOString(),
    }));
    for (const total of [99, 100]) {
      const entries = threads(total);
      for (const width of [320, 375, 390, 420]) {
        const context = await browser.newContext({
          viewport: { width, height: 740 },
          deviceScaleFactor: 2,
          isMobile: true,
          hasTouch: true,
          serviceWorkers: "block",
          userAgent: IPHONE_USER_AGENT,
        });
        try {
          const page = await context.newPage();
          await page.route(/\/api\/inbox\?kind=thread$/, (route) =>
            route.fulfill({ json: { entries, threads: { unread: total, unread_capped: false, mentioned: true } } }));
          await signIn(page);
          const tab = page.locator('[data-mobile-bottom-nav] a[data-mobile-nav="threads"]');
          for (const hash of ["#/", "#/threads"]) {
            const at = `${total} threads, ${width}px, ${hash}`;
            await page.evaluate(`location.hash = "${hash}"`);
            await expect.poll(() => tab.getAttribute("aria-label")).toBe(`Threads, ${total} threads have new replies, one mentions you`);
            expect(await tab.getAttribute("aria-current"), at).toBe(hash === "#/threads" ? "page" : null);
            const badge = tab.locator(".tabular-nums");
            const icon = (await tab.locator("svg").first().boundingBox())!;
            const count = (await badge.boundingBox())!;
            const cell = (await tab.boundingBox())!;
            expect(count.x, `${at}: the count starts after the icon`).toBeGreaterThanOrEqual(icon.x + icon.width);
            expect(count.x + count.width, `${at}: the count stays in its tab`).toBeLessThanOrEqual(cell.x + cell.width);
            expect((await badge.innerText()).replace(/\s+/g, ""), at).toMatch(total === 100 ? /^@?99\+$/ : /^@?99$/);
            expect(await badge.getAttribute("class"), at).toContain("bg-you");
          }
        } finally {
          await context.close();
        }
      }
    }
  }, 180_000);

  it("lands mobile / on joined #general or first pinned channel when caught up, on Decisions for a decision, on Threads for unread replies, and preserves desktop layout", async ({ web: { api, browser, server, signIn, workspace } }) => {
    const mobileContext = await browser.newContext({
      viewport: { width: 375, height: 812 },
      deviceScaleFactor: 3,
      isMobile: true,
      hasTouch: true,
      serviceWorkers: "block",
      userAgent: IPHONE_USER_AGENT,
    });
    const page = await mobileContext.newPage();

    const assertMobileFit = async (screen: string) => {
      const fit = (await page.evaluate(INSPECT_MOBILE_FIT_SCRIPT)) as {
        clientWidth: number;
        docScrollWidth: number;
        bodyScrollWidth: number;
        visualScale: number;
        overflowing: string[];
        undersized: string[];
        zoomed: string[];
      };
      expect(fit.clientWidth, screen).toBe(375);
      expect(fit.docScrollWidth, `${screen}: docScrollWidth`).toBeLessThanOrEqual(375);
      expect(fit.bodyScrollWidth, `${screen}: bodyScrollWidth`).toBeLessThanOrEqual(375);
      expect(fit.overflowing, `${screen}: overflowing`).toEqual([]);
      expect(fit.undersized, `${screen}: undersized`).toEqual([]);
      expect(fit.zoomed, `${screen}: zoomed`).toEqual([]);
      expect(fit.visualScale, `${screen}: scale`).toBe(1);
    };

    try {
      // 1. Caught-up member opening `/` skips unjoined `#aardvark` and lands directly on joined `#general`.
      await signIn(page, member.token);
      await page.waitForURL(`**/${hashForTarget(generalChannel)}`);

      const bottomNav = page.locator('nav[aria-label="Workspace"]');
      await bottomNav.waitFor();
      expect((await bottomNav.locator("> div").boundingBox())?.height).toBe(40);
      await assertMobileFit("Caught-up landing on #general");

      // 2. Pin `#zeta-focus`, then reopen `/` (no hash): lands directly on `#/c/zeta-focus`.
      await api("POST", "/api/conversations/%23zeta-focus/pin", { pinned: true }, member.token);
      await page.goto(server.url, { waitUntil: "networkidle" });
      await page.waitForURL("**/#/c/zeta-focus");
      await assertMobileFit("Caught-up landing on pinned #zeta-focus");

      // 3. Explicit `#/` via bottom-bar Channels or BackLink stays on the conversation list without bouncing away.
      await bottomNav.locator('a[data-mobile-nav="channels"]').click();
      await page.waitForURL("**/#/");
      const sidebar = page.locator('nav[aria-label="Conversations"]');
      await sidebar.waitFor();
      expect(await sidebar.locator('a[href="#/activity"]').isVisible()).toBe(false);
      expect(await sidebar.locator('a[href^="#/board"]').isVisible()).toBe(false);
      expect(await sidebar.locator('a[href="#/docs"]').isVisible()).toBe(false);
      await assertMobileFit("Explicit #/ conversation list");

      // 4. More lists all six workspace tools, including the live Runs count.
      await bottomNav.getByRole("button", { name: /^More\b/ }).click();
      await page.getByRole("menu").waitFor();
      await page.getByRole("menuitem", { name: /^Runs\b/ }).waitFor();
      expect(await page.getByRole("menuitem", { name: "Debug", exact: true }).count()).toBe(0);
      expect(await page.getByRole("menuitem", { name: "Keyboard shortcuts" }).count()).toBe(0);
      for (const name of ["Scheduled", "Computers", "Token usage", "Day recap", "Manage", "Settings"]) {
        await page.getByRole("menuitem", { name, exact: true }).waitFor();
      }
      await page.keyboard.press("Escape");

      // 5. Owner mentions member in `#general` (Channels badge turns red `@1`) AND blocks a Task on member (`/` now lands on the
      // Board's Decisions, the decision queue: T-1186).
      const rootMsg = await api<{ message: { conv_seq: number } }>(
        "POST",
        `/api/conversations/${encodeURIComponent(generalChannel)}/messages`,
        { content: `Hey @${member.handle}, please review this!` },
      );
      const createdTask = await api<{ task: { ref: string } }>("POST", "/api/tasks", {
        title: "Need member confirmation on mobile nav",
        home: generalChannel,
        assignee: workspace.agent.handle,
        from_message: { target: generalChannel, seq: rootMsg.message.conv_seq },
      });
      await api("PATCH", `/api/tasks/${createdTask.task.ref}`, { status: "in_progress" });
      await api("PATCH", `/api/tasks/${createdTask.task.ref}`, {
        status: "waiting",
        waiting_on: "answer",
        waiting_for: member.handle,
        waiting_note: "Does the 40px bar feel comfortable one-handed?",
      });

      await page.goto(server.url, { waitUntil: "networkidle" });
      await page.waitForURL("**/#/board?view=decisions");
      await expect.poll(() => page.getByRole("group", { name: "Board view" }).getByRole("button", { name: /^Decisions/ }).getAttribute("aria-pressed")).toBe("true");
      await expect
        .poll(async () => bottomNav.locator('a[data-mobile-nav="channels"]').getAttribute("aria-label"))
        .toContain("you are mentioned");
      await expect
        .poll(async () => bottomNav.locator('a[data-mobile-nav="board"]').getAttribute("aria-label"))
        .toContain("Decisions, 1");
      // A badge must not move the icon away from its label, even when several tabs have counts.
      const tabs = bottomNav.locator("[data-mobile-nav]");
      expect(await tabs.count()).toBe(5);
      const offsets = await tabs.evaluateAll((buttons) => buttons.map((button) => {
        const icon = button.querySelector("svg")!.getBoundingClientRect();
        const label = button.lastElementChild!.getBoundingClientRect();
        return Math.abs(icon.x + icon.width / 2 - (label.x + label.width / 2));
      }));
      for (const offset of offsets) expect(offset).toBeLessThan(0.5);
      const more = bottomNav.getByRole("button", { name: "More, 1 Run at work" });
      expect(await more.innerText()).toBe("More");
      await more.tap();
      const runs = page.getByRole("menuitem", { name: /^Runs\b/ });
      await runs.waitFor();
      expect(await runs.innerText()).toContain("1 at work");
      await page.keyboard.press("Escape");
      await assertMobileFit("Decisions landing with live badges");

      // 5b. Decided, with only an unread reply in a thread the member follows: `/` lands on Threads, whose tab took
      // Activity's place (T-1207).
      await api("PATCH", `/api/tasks/${createdTask.task.ref}`, { status: "in_progress" });
      const thread = `${generalChannel}:${rootMsg.message.conv_seq}`;
      await api("POST", `/api/conversations/${encodeURIComponent(thread)}/messages`, { content: "Looks fine to me." }, member.token);
      await api("POST", `/api/conversations/${encodeURIComponent(thread)}/messages`, { content: "Thanks, merging." });
      await page.goto(server.url, { waitUntil: "networkidle" });
      await page.waitForURL("**/#/threads");
      const threadsTab = bottomNav.locator('a[data-mobile-nav="threads"]');
      expect(await threadsTab.getAttribute("aria-current")).toBe("page");
      await expect.poll(() => threadsTab.getAttribute("aria-label")).toBe("Threads, 1 thread has new replies");
      expect(await bottomNav.locator('a[href="#/activity"]').count()).toBe(0);
      await assertMobileFit("Threads landing");

      // 6. Keyboard open (`data-keyboard-open="true"`) hides the bottom bar immediately.
      await page.goto(`${server.url}/#/c/zeta-focus`, { waitUntil: "networkidle" });
      await page.locator('textarea[aria-label="Message #zeta-focus"]').waitFor();
      const hiddenOnKeyboard = (await page.evaluate(`(() => {
        document.documentElement.dataset.keyboardOpen = "true";
        const displayWhileOpen = getComputedStyle(document.querySelector("[data-mobile-bottom-nav]")).display;
        document.documentElement.dataset.keyboardOpen = "false";
        const displayWhileClosed = getComputedStyle(document.querySelector("[data-mobile-bottom-nav]")).display;
        return { displayWhileOpen, displayWhileClosed };
      })()`)) as { displayWhileOpen: string; displayWhileClosed: string };
      expect(hiddenOnKeyboard).toEqual({ displayWhileOpen: "none", displayWhileClosed: "block" });
    } finally {
      await mobileContext.close();
    }

    // 7. Desktop (`1280x800`) keeps original behavior: bottom nav hidden, sidebar top links & account footer visible, `/` opens first channel.
    const desktopContext = await browser.newContext({
      viewport: { width: 1280, height: 800 },
      isMobile: false,
      hasTouch: false,
      serviceWorkers: "block",
    });
    const dPage = await desktopContext.newPage();
    try {
      await signIn(dPage);
      await dPage.waitForURL("**/#/c/aardvark");
      expect(await dPage.locator('nav[aria-label="Workspace"]').isVisible()).toBe(false);
      const dSidebar = dPage.locator('nav[aria-label="Conversations"]');
      expect(await dSidebar.locator('a[href="#/activity"]').count()).toBe(0);
      expect(await dSidebar.locator('a[href="#/threads"]').isVisible()).toBe(true);
      expect(await dSidebar.locator('a[href^="#/board"]').isVisible()).toBe(true);
      expect(await dSidebar.locator('a[href="#/docs"]').isVisible()).toBe(true);
      expect(await dSidebar.getByRole("button", { name: `@${workspace.owner.handle}` }).isVisible()).toBe(true);
    } finally {
      await desktopContext.close();
    }
  }, 60_000);
});
