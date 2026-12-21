/**
 * End-to-end WebKit verification for Computers and Manage:
 * - Independent pages, section links and computer deep links
 * - Computer comparison rows with a details panel (version, Pause, task slots, per-runtime slot breakdown),
 *   direct Resume banner when paused, and clickable agent-count filter shortcut into Agents
 * - Compact first-screen Agent rows with visible search and folded filters, clickable header active/attention shortcuts, and
 *   expandable row details (distinct display name, description, joined #channel links)
 * - Collapsed-by-default Channels bar with direct `N archived` and `New channel` actions, no redundant `public` chip,
 *   immutable-id accordion stability across Rename, and direct `Open #channel` navigation
 * - Zero horizontal overflow and mobile acceptance on 375x812 coarse-pointer WebKit
 */

import { expect } from "vitest";

import { generateToken, hashToken } from "../packages/server/src/auth/tokens.ts";
import * as schema from "../packages/server/src/db/schema.ts";
import {
  createActor,
  createConversation,
  firstRow,
  type TestActor,
} from "../packages/server/src/db/testing.ts";
import { CURRENT_PRICE_VERSION } from "../packages/server/src/usage/prices.ts";

import type { RunnersResponse } from "../packages/shared/src/protocol/index.ts";
import { describeWeb, webTest as it } from "./web/harness.ts";

const INSPECT_HORIZONTAL_OVERFLOW = `(() => {
  const docEl = document.documentElement;
  const clientWidth = docEl.clientWidth;
  const overflowing = [];
  for (const el of document.querySelectorAll("*")) {
    const style = getComputedStyle(el);
    if (style.display === "none" || style.visibility === "hidden") continue;
    if (style.textOverflow === "ellipsis" && style.overflowX === "hidden") continue;
    if (
      (style.overflowX === "auto" || style.overflowX === "scroll" || el.tagName === "MAIN") &&
      el.clientWidth > 0 &&
      el.scrollWidth > el.clientWidth + 1
    ) {
      overflowing.push(el.tagName.toLowerCase() + "." + el.className + " (" + el.scrollWidth + " > " + el.clientWidth + ")");
    }
  }
  return {
    clientWidth,
    docScrollWidth: docEl.scrollWidth,
    bodyScrollWidth: document.body.scrollWidth,
    overflowing,
  };
})()`;

describeWeb("Manage layered first screen, folded details, and filters in WebKit (T-159)", () => {
  let adminAgent: TestActor;
  let uiAgent: TestActor;

  it.beforeAll(async ({ web: { api, database, workspace } }) => {

    const seeded = await database.db.transaction(async (tx) => {
      const localRunner = firstRow(
        await tx
          .insert(schema.runners)
          .values({
            name: "workstation-local",
            kind: "local_daemon",
            tokenHash: hashToken(generateToken("pier_rnr")),
            ownerActorId: workspace.ownerId,
            version: "0.2.0",
            buildSha: "ec4c050b581234567890",
            lastSeenAt: new Date(Date.now() - 120_000),
          })
          .returning({ id: schema.runners.id }),
      );

      const pick = await createActor(tx, "agent", {
        displayName: "Pick Coordinator",
        description: "Watches channels and compiles daily morning digests.",
        role: "admin",
        defaultRunnerId: workspace.runnerId,
        runtime: "claude",
        model: "claude-opus-5-5",
      });
      const max = await createActor(tx, "agent", {
        displayName: "Max UI Specialist",
        description: "Designs and polishes responsive Web UI workflows.",
        defaultRunnerId: localRunner.id,
        runtime: "antigravity",
        model: "gemini-4-carbon-high",
        effort: "high",
      });

      const now = Date.now();
      await tx.insert(schema.runs).values([
        {
          agentId: pick.id,
          targetConversationId: workspace.channelId,
          runnerId: workspace.runnerId,
          status: "running",
          runtime: "claude",
          model: "claude-opus-5-5",
          priceVersion: CURRENT_PRICE_VERSION,
          startedAt: new Date(now - 45_000),
          leaseExpiresAt: new Date(now + 300_000),
          inputTokens: 420_000,
          inputNewTokens: 120_000,
          cacheReadTokens: 300_000,
          cacheWriteTokens: null,
          outputTokens: 18_000,
          usageByModel: [
            {
              model: "claude-opus-5-5",
              input: 420_000,
              cache_read: 300_000,
              cache_write: null,
              output: 18_000,
            },
          ],
        },
      ]);

      await tx.insert(schema.credentialLimits).values({
        credentialKey: `${localRunner.id}/antigravity`,
        runnerId: localRunner.id,
        runtime: "antigravity",
        failure: "rate_limited",
        reason: "429 Too Many Requests",
        resetReported: false,
        since: new Date(now - 30_000),
        limitedUntil: new Date(now + 15 * 60_000),
        strikes: 1,
      });

      return { pick, max };
    });

    adminAgent = seeded.pick;
    uiAgent = seeded.max;

    // Seed channels, former_names via real rename, an archived channel, and a bound Guide Doc through the HTTP API.
    await api("POST", "/api/channels", {
      name: "engineering",
      private: false,
      members: [adminAgent.handle, uiAgent.handle],
    });
    await api("PATCH", "/api/channels/engineering", { name: "dev" });
    await api("POST", "/api/channels", {
      name: "ops-private",
      private: true,
      members: [adminAgent.handle],
    });
    await api("POST", "/api/channels", {
      name: "legacy-ops",
      private: true,
      members: [adminAgent.handle],
    });
    const allChannels = await api<{ channels: { id: string; name: string | null }[] }>("GET", "/api/channels");
    const legacyChannel = allChannels.channels.find((channel) => channel.name === "legacy-ops");
    if (legacyChannel === undefined) throw new Error("Expected legacy-ops channel");
    await api("POST", `/api/channels/${legacyChannel.id}/archive`);
    const createdDoc = await api<{ doc: { ref: string } }>("POST", "/api/docs", {
      title: "Engineering Workflow Guide",
      home: "#dev",
      content: "# Guide\nAlways test in an isolated worktree.",
    });
    await api("POST", "/api/channels/dev/guide", { doc: createdDoc.doc.ref });
  }, 60_000);

  it("opens legacy computer links on Computers and closes a pasted pane to that list", async ({ web: { browser, server, signIn, workspace } }) => {
    const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
    const page = await context.newPage();
    try {
      await signIn(page);
      await page.goto(`${server.url}/#/manage?section=computers`);
      await page.getByRole("heading", { name: "Computers", level: 1 }).waitFor();
      const link = page.getByRole("navigation", { name: "Workspace tools" }).getByRole("link", { name: "Computers" });
      expect(await link.getAttribute("aria-current")).toBe("page");
      await page.goto(`${server.url}/#/manage?pane=computer%3A${workspace.runnerId}`);
      await page.locator('[data-side-pane] input[aria-label^="Task slots per runtime on "]').waitFor();
      expect(await link.getAttribute("aria-current")).toBe("page");
      await page.getByRole("button", { name: "Close computer panel" }).click();
      await expect.poll(() => new URL(page.url()).hash).toBe("#/computers");
      expect(await page.locator("[data-side-pane]").count()).toBe(0);
    } finally {
      await context.close();
    }
  }, 45_000);

  it("confirms affected agents on a computer, remembers the switch and explains it in both agent forms", async ({ web: { browser, server, signIn, workspace, api } }) => {
    const context = await browser.newContext({ viewport: { width: 375, height: 812 }, isMobile: true, hasTouch: true, serviceWorkers: "block" });
    const page = await context.newPage();
    try {
      await signIn(page);
      await page.goto(`${server.url}/#/computers`, { waitUntil: "networkidle" });
      const card = page.locator("li.computer-card").filter({ has: page.getByRole("button", { name: `Details of @${adminAgent.handle}, 1 at work` }) });
      const turnOff = card.getByRole("button", { name: /^Turn off Claude Code on / });
      const turnOn = card.getByRole("button", { name: /^Turn on Claude Code on / });
      await turnOff.click();
      const dialog = page.getByRole("dialog", { name: /^Turn off Claude Code on / });
      const text = await dialog.textContent();
      expect(text).toContain(`@${workspace.agent.handle}`);
      expect(text).toContain(`@${adminAgent.handle}`);
      expect(text).not.toContain(`@${uiAgent.handle}`);
      await dialog.getByRole("button", { name: "Cancel" }).click();
      await dialog.waitFor({ state: "hidden" });
      await turnOff.click();
      await dialog.getByRole("button", { name: "Turn off", exact: true }).click();
      await turnOn.waitFor();
      await page.reload({ waitUntil: "networkidle" });
      await turnOn.waitFor();
      expect(await card.getByText("Off", { exact: true }).count()).toBe(1);
      await card.getByRole("button", { name: /more runtimes/ }).click();
      await card.getByRole("button", { name: /^Turn off Antigravity on / }).waitFor();
      expect((await page.evaluate(INSPECT_HORIZONTAL_OVERFLOW) as { overflowing: string[] }).overflowing).toEqual([]);

      await page.goto(`${server.url}/#/manage`);
      await page.getByRole("button", { name: `Edit @${adminAgent.handle}` }).click();
      const settings = page.getByRole("form", { name: `Settings of @${adminAgent.handle}` });
      await settings.getByText(/This runtime is off/).waitFor();
      await settings.getByRole("button", { name: "Cancel" }).click();
      await page.getByRole("button", { name: "Add an agent" }).click();
      await page.getByRole("form", { name: "Add an agent" }).getByText(/This runtime is off/).waitFor();

      await page.goto(`${server.url}/#/computers`);
      await turnOn.click();
      await turnOff.waitFor();
    } finally {
      await context.close();
      await api("PATCH", `/api/runners/${workspace.runnerId}`, { runtime_change: { runtime: "claude", enabled: true } });
    }
  }, 45_000);

  it("keeps the computer and the active agent in the shared panel history", async ({ web: { browser, server, signIn } }) => {
    const context = await browser.newContext({ viewport: { width: 1366, height: 830 }, serviceWorkers: "block" });
    const page = await context.newPage();
    try {
      await signIn(page);
      await page.goto(`${server.url}/#/computers`, { waitUntil: "networkidle" });
      const list = page.locator("#manage-computers .computer-cards");
      const panel = page.locator("[data-side-pane]");
      const active = list.getByRole("button", { name: `Details of @${adminAgent.handle}, 1 at work` });
      await active.click();
      await panel.getByRole("button", { name: `Close details of @${adminAgent.handle}` }).click();
      await panel.waitFor({ state: "detached" });
      await expect.poll(() => page.evaluate("document.activeElement?.getAttribute('aria-label')"))
        .toBe(`Details of @${adminAgent.handle}, 1 at work`);

      const computer = list.locator("li.computer-card").filter({ has: page.getByRole("button", { name: /, 1 at work$/ }) });
      await computer.getByRole("button", { name: /^Details of [^@]/ }).click();
      const slots = panel.locator('input[aria-label^="Task slots per runtime on "]');
      await slots.waitFor();
      const computerUrl = page.url();
      expect(await panel.getAttribute("data-side-pane")).toBe("docked");
      await panel.getByRole("link", { name: `@${adminAgent.handle}`, exact: true }).first().click();
      await panel.getByRole("button", { name: `Close details of @${adminAgent.handle}` }).waitFor();
      await page.goBack();
      await slots.waitFor();
      expect(page.url()).toBe(computerUrl);
      expect(await panel.getAttribute("data-side-pane")).toBe("docked");

      await page.setViewportSize({ width: 390, height: 844 });
      await panel.getByRole("button", { name: /^Rename / }).click();
      const input = panel.locator('input[aria-label^="New name for "]');
      await input.press("Escape");
      await input.waitFor({ state: "detached" });
      await panel.getByRole("link", { name: "Back to Computers" }).click();
      await list.waitFor();
      expect(page.url()).toBe(`${server.url}/#/computers`);
    } finally {
      await context.close();
    }
  }, 45_000);

  it("gives each computer one card with its runtimes and agents, and opens either from it (T-708, T-744)", async ({ web: { browser, server, signIn } }) => {
    const context = await browser.newContext({ viewport: { width: 1280, height: 800 }, serviceWorkers: "block" });
    const page = await context.newPage();
    try {
      await signIn(page);
      await page.goto(`${server.url}/#/computers`, { waitUntil: "networkidle" });
      const section = page.locator("section#manage-computers");
      const panel = page.locator("[data-side-pane]");
      const atWork = section.getByRole("button", { name: `Details of @${adminAgent.handle}, 1 at work` });
      await atWork.waitFor();
      // Said once: the map above the list is gone, and each computer has one card and one details button.
      expect(await atWork.count()).toBe(1);
      expect(await section.locator(".computer-map, .comparison").count()).toBe(0);
      const cards = section.locator("li.computer-card");
      expect(await section.locator('button[aria-label^="Details of "]:not([aria-label^="Details of @"])').count()).toBe(await cards.count());
      // WebKit gives lists without bullets no list roles, so the cards are found by their classes.
      const computer = cards.filter({ has: page.getByRole("button", { name: `Details of @${adminAgent.handle}, 1 at work` }) });
      expect(await computer.locator('ul[aria-label^="Agents on "]').count()).toBeGreaterThan(0);
      await atWork.click();
      await panel.getByRole("button", { name: `Close details of @${adminAgent.handle}` }).click();
      await panel.waitFor({ state: "detached" });
      await computer.getByRole("button", { name: /^Details of [^@]/ }).click();
      await panel.locator('input[aria-label^="Task slots per runtime on "]').waitFor();
    } finally {
      await context.close();
    }
  }, 45_000);

  it("fits two computer cards across a wide list and keeps their devices and readings together on phones", async ({ web: { browser, server, signIn } }) => {
    const context = await browser.newContext({ viewport: { width: 1280, height: 800 }, serviceWorkers: "block" });
    const page = await context.newPage();
    try {
      await signIn(page);
      const disk = { path: "~/.pier", total: 100e9, used: 95e9, free: 5e9, read_at: new Date().toISOString() };
      await page.route((url) => url.pathname === "/api/runners", async (route) => {
        const { runners } = (await (await route.fetch()).json()) as RunnersResponse;
        const base = { ...runners[0], online: true, accepts_work: true, speaks: true };
        await route.fulfill({ json: { runners: [
          { ...base, name: "renamed-workstation", machine: { device: "mac_mini", memory: null, disk } },
          { ...base, id: runners[1]!.id, name: "mac-mini", machine: { device: "linux", memory: null, disk: { ...disk, read_at: "2025-01-01T00:00:00Z" } } },
          { ...base, id: "33333333-3333-4333-8333-333333333333", name: "linux-cloud", machine: { memory: null, disk: null } },
        ] } });
      });
      await page.goto(`${server.url}/#/computers`, { waitUntil: "networkidle" });
      const cards = page.locator("li.computer-card");
      const mini = cards.nth(0);
      const linux = cards.nth(1);
      const legacy = cards.nth(2);
      await mini.getByText("Mac mini", { exact: true }).waitFor();
      await linux.getByText("Linux", { exact: true }).waitFor();
      await legacy.getByText("No memory or disk readings").waitFor();
      expect(await legacy.getByText("Linux cloud").count()).toBe(0);
      const icons = await cards.locator(".card-device img").evaluateAll((nodes) => nodes.map((image) => image.getAttribute("src")));
      expect(new Set(icons).size).toBe(3);
      expect((await mini.boundingBox())!.y).toBe((await linux.boundingBox())!.y);
      expect((await legacy.boundingBox())!.y).toBeGreaterThan((await mini.boundingBox())!.y);
      await page.setViewportSize({ width: 320, height: 720 });
      expect((await linux.boundingBox())!.y).toBeGreaterThan((await mini.boundingBox())!.y);
      await mini.locator(".card-line.warning").getByText("Disk 95%").waitFor();
      expect(await linux.locator(".card-line.warning").count()).toBe(0);
      await linux.getByText(/^Updated /).waitFor();
      expect(await cards.evaluateAll((items) => items.every((item) => item.scrollWidth <= item.clientWidth))).toBe(true);
    } finally {
      await context.close();
    }
  }, 45_000);

  it("jumps over a long list, keeps a draft, and links an agent back to its computer on a narrow phone", async ({ web: { browser, server, signIn } }) => {
    const context = await browser.newContext({
      viewport: { width: 320, height: 700 }, isMobile: true, hasTouch: true, colorScheme: "dark", serviceWorkers: "block",
    });
    const page = await context.newPage();
    const travel = "11111111-1111-4111-8111-111111111111";
    const studio = "22222222-2222-4222-8222-222222222222";
    const name = "a-very-long-computer-name";
    const handle = "a-very-long-agent-handle";
    const others = Array.from({ length: 40 }, (_, i) => `agent-${i}`);
    await page.route((url) => url.pathname === "/api/runners", async (route) => {
      const { runners } = (await (await route.fetch()).json()) as RunnersResponse;
      const machine = { ...runners[0], online: true, accepts_work: true, speaks: true };
      await route.fulfill({ json: { runners: [
        { ...machine, name: "studio", id: studio, agents: others },
        { ...machine, name, id: travel, agents: [handle], online: false, accepts_work: false, connected_at: "2026-12-08T17:00:00Z" },
      ] } });
    });
    await page.route((url) => url.pathname === "/api/agents", (route) => route.fulfill({ json: { agents:
      [...others, handle].map((who) => ({
        handle: who, runner_name: who === handle ? name : "studio", runner_id: who === handle ? travel : studio,
        runtime: "codex", model: null, effort: null, channels: [],
      })),
    } }));
    const nav = page.getByRole("navigation", { name: "Manage sections" });
    const jump = async (label: string, section: string) => {
      const link = nav.getByRole("link", { name: label });
      await link.click();
      await expect.poll(() => page.evaluate("document.activeElement.id")).toBe(`manage-${section}`);
      await expect.poll(() => link.getAttribute("aria-current")).toBe("location");
      expect((await page.locator(`#manage-${section}`).boundingBox())!.y).toBeLessThan(130);
    };
    try {
      await signIn(page);
      await page.goto(`${server.url}/#/computers`, { waitUntil: "networkidle" });
      const first = page.locator("li.computer-card").first();
      expect(await first.textContent()).toContain(name);
      expect(await first.textContent()).toContain("Offline");
      expect(await first.textContent()).toContain(handle);
      await page.locator("[data-mobile-nav=more]").click();
      await page.getByRole("menuitem", { name: "Manage" }).click();
      // Opening a pane adds the default Agents section to the URL. It must not jump to the top.
      const lowerRow = page.getByRole("button", { name: "Open studio for @agent-30", exact: true });
      await lowerRow.scrollIntoViewIfNeeded();
      const rowTop = (await lowerRow.boundingBox())!.y;
      await lowerRow.click();
      await page.getByRole("link", { name: "Back to Manage" }).click();
      await expect.poll(async () => (await lowerRow.boundingBox())?.y).toBeCloseTo(rowTop, 0);
      await jump("Agents", "agents");
      const search = page.getByRole("searchbox", { name: "Filter agents" });
      await search.fill(handle);
      const list = page.locator("#manage-agents");
      expect(await list.locator("ul > li").count()).toBe(1);
      await list.getByRole("button", { name: `Edit @${handle}` }).click();
      const draft = list.getByRole("textbox", { name: `Description of @${handle}` });
      await draft.fill("Unfinished");
      await jump("Channels", "channels");
      await page.locator("#manage-channels-body").waitFor();
      await jump("Wakes", "repeating-wakes");
      await jump("GitHub", "github");
      await page.goBack();
      await expect.poll(() => page.evaluate("document.activeElement.id")).toBe("manage-repeating-wakes");
      await jump("Agents", "agents");
      expect(await draft.inputValue()).toBe("Unfinished");
      await search.fill("nobody-here");
      await list.getByText("No agents match this filter.").waitFor();
      expect(await draft.isVisible()).toBe(false);
      await list.getByRole("button", { name: "Reset filters" }).click();
      expect(await draft.inputValue()).toBe("Unfinished");
      await list.getByRole("button", { name: `Edit @${handle}` }).click();
      await list.getByRole("button", { name: `Open ${name} for @${handle}` }).click();
      const panel = page.locator("[data-side-pane]");
      await panel.getByRole("button", { name: "Filter in Agents" }).click();
      await panel.waitFor({ state: "hidden" });
      await expect.poll(() => list.locator("ul > li").count()).toBe(1);
      expect(await list.textContent()).toContain(handle);
      await list.getByText("1 of 41").waitFor();
      expect((await list.boundingBox())!.y).toBeLessThan(130);
      expect((await page.evaluate(INSPECT_HORIZONTAL_OVERFLOW) as { overflowing: string[] }).overflowing).toEqual([]);
      await page.goBack();
      await panel.getByRole("button", { name: "Filter in Agents" }).waitFor();
      await page.goBack();
      await search.waitFor();
      expect((await list.boundingBox())!.y).toBeLessThan(130);
      await page.locator("[data-mobile-nav=more]").click();
      await page.getByRole("menuitem", { name: "Computers" }).click();
      await first.waitFor();
      expect(await page.locator("[data-mobile-nav=more]").getAttribute("aria-label")).toContain("Computers");
    } finally {
      await page.unrouteAll({ behavior: "ignoreErrors" });
      await context.close();
    }
  }, 45_000);

  it("keeps pairing available without live status and distinguishes an empty workspace", async ({ web: { browser, server, signIn } }) => {
    const context = await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, serviceWorkers: "block" });
    const page = await context.newPage();
    try {
      await signIn(await context.newPage());
      await page.route((url) => url.pathname === "/api/runs", (route) => route.fulfill({ status: 403, json: { error: "unavailable" } }));
      await page.route("**/api/pairings/ABCD-EFGH", (route) => route.fulfill({ json: { machine: "sample.local" } }));
      await page.goto(`${server.url}/#/computers`, { waitUntil: "networkidle" });
      const computers = page.locator("#manage-computers");
      const top = (await computers.boundingBox())!.y;
      await computers.getByRole("button", { name: "Details of workstation-local" }).click();
      await page.getByRole("link", { name: "Back to Computers" }).waitFor();

      // A pairing link in this tab should reveal the form instead of restoring the scroll behind the panel.
      await page.goto(`${server.url}/#/pair/abcd-efgh`);
      const pair = page.getByRole("form", { name: "Add a computer" });
      expect(await pair.getByLabel("Pairing code").inputValue()).toBe("ABCD-EFGH");
      await pair.getByText("sample.local").waitFor();
      await expect.poll(async () => (await computers.boundingBox())!.y).toBeCloseTo(top);
      expect(await page.evaluate("document.activeElement?.value")).toBe("ABCD-EFGH");
      await page.getByText("Live activity is unavailable.").waitFor();
      expect(await page.locator(".card-activity").allTextContents()).not.toContain("Idle");
      await pair.getByRole("button", { name: "Cancel" }).click();
      await page.getByRole("button", { name: "Add a computer" }).click();
      await page.route("**/api/pairings/ABCD-EFGH/approve", (route) =>
        route.fulfill({ json: { machine: "sample.local", runner: "sample" } }));
      await pair.getByRole("button", { name: "Approve" }).click();
      await page.waitForURL("**/#/computers");
      await pair.waitFor({ state: "hidden" });

      await page.route((url) => url.pathname === "/api/runners", (route) => route.fulfill({ json: { runners: [] } }));
      await page.route((url) => url.pathname === "/api/agents", (route) => route.fulfill({ json: { agents: [] } }));
      await page.reload({ waitUntil: "networkidle" });
      await page.getByText(/No computers are paired/).waitFor();
      await page.goto(`${server.url}/#/manage`, { waitUntil: "networkidle" });
      expect(await page.getByRole("button", { name: "Add an agent" }).isDisabled()).toBe(true);
    } finally {
      await context.close();
    }
  }, 45_000);

  it("renders a concise first screen, folds rare details, and preserves all Manage workflows on desktop (1280x800)", async ({ web: { browser, server, signIn } }) => {
    const context = await browser.newContext({
      viewport: { width: 1280, height: 800 },
      serviceWorkers: "block",
    });
    const page = await context.newPage();

    try {
      await signIn(page);
      await page.goto(`${server.url}/#/computers`, { waitUntil: "networkidle" });
      await page.getByRole("heading", { name: "Computers", level: 1 }).waitFor();
      expect(await page.locator("#manage-agents").count()).toBe(0);

      // 2. Computers: compact cards with Details folded by default; Add form opens above list
      const computersSection = page.locator("section#manage-computers");
      expect(await computersSection.locator('input[aria-label^="Task slots per runtime on "]').count()).toBe(0);
      expect(await computersSection.getByRole("button", { name: /^Pause / }).count()).toBe(0);
      // The limit sits on its own runtime's line of the card.
      expect((await computersSection.getByRole("group", { name: "Antigravity" }).textContent()) ?? "").toContain("Rate limited until");

      await page.getByRole("button", { name: "Add a computer" }).click();
      const addComputerForm = page.getByRole("form", { name: "Add a computer" });
      await addComputerForm.waitFor();
      const addComputerBox = await addComputerForm.boundingBox();
      const firstComputerCardBox = await computersSection.locator("ul > li").first().boundingBox();
      expect(addComputerBox).not.toBeNull();
      expect(firstComputerCardBox).not.toBeNull();
      expect(addComputerBox!.y).toBeLessThan(firstComputerCardBox!.y);
      await addComputerForm.press("Escape");
      expect(await addComputerForm.count()).toBe(0);

      // The computer can be resumed directly from the list after the panel closes.
      const firstDetailsToggle = computersSection.locator('button[aria-label^="Details of "]').first();
      await firstDetailsToggle.click();
      const panel = page.locator("[data-side-pane]");
      await panel.locator('input[aria-label^="Task slots per runtime on "]').waitFor();
      await panel.getByRole("button", { name: /^Pause / }).first().click();
      const pauseReasonInput = panel.locator('input[aria-label^="Reason for pausing "]').first();
      await pauseReasonInput.fill("Scheduled maintenance check");
      await panel.getByRole("button", { name: "Pause computer" }).click();
      await panel.getByRole("button", { name: "Close computer panel" }).click();
      await expect
        .poll(async () => (await computersSection.textContent()) ?? "", { timeout: 5_000 })
        .toContain("Scheduled maintenance check");
      await computersSection.getByRole("button", { name: "Resume" }).click();
      await expect
        .poll(async () => computersSection.getByRole("button", { name: "Resume" }).count(), { timeout: 5_000 })
        .toBe(0);

      // Clicking "1 agent" on workstation-local jumps straight into the Agents computer filter
      const agentsSection = page.locator("section#manage-agents");
      await computersSection.getByRole("button", { name: /Filter agents on workstation-local/ }).click();
      await page.getByRole("heading", { name: "Manage", level: 1 }).waitFor();
      expect(await page.getByRole("navigation", { name: "Manage sections" }).getByRole("link").allTextContents())
        .toEqual(["Agents", "Channels", "Wakes", "GitHub"]);
      expect(await computersSection.count()).toBe(0);
      expect(await page.locator("main").getByRole("link", { name: /^Token usage/ }).count()).toBe(0);
      await expect.poll(() => agentsSection.locator("ul > li").count()).toBe(1);
      expect((await agentsSection.locator("ul > li").first().textContent()) ?? "").toContain(`@${uiAgent.handle}`);
      await agentsSection.getByRole("button", { name: "Reset filters" }).click();
      expect(await agentsSection.locator("ul > li").count()).toBe(3);
      // Closing the extra filters leaves search ready to use.
      await agentsSection.getByRole("button", { name: "Filter agents" }).click();
      expect(await agentsSection.getByRole("searchbox", { name: "Filter agents" }).isVisible()).toBe(true);
      expect(await agentsSection.getByRole("group", { name: "Filter agents by status" }).count()).toBe(0);

      // 3. Agents: each row says who the agent is and what it does; its one Edit control opens its channels and
      // settings in a single panel (T-717). The alert stays on the first screen.
      const collapsedAgentsText = (await agentsSection.textContent()) ?? "";
      expect(collapsedAgentsText).toContain("Pick Coordinator");
      expect(collapsedAgentsText).toContain("Watches channels and compiles daily morning digests.");
      expect(collapsedAgentsText).toContain("Rate limited");
      expect(await agentsSection.getByRole("link", { name: "Open details" }).count()).toBe(0);
      expect(await agentsSection.locator('button[aria-label^="Details of @"]').count()).toBe(0);

      await agentsSection.getByRole("button", { name: `Edit @${adminAgent.handle}` }).click();
      const settings = agentsSection.getByRole("form", { name: `Settings of @${adminAgent.handle}` });
      expect((await settings.textContent()) ?? "").toContain("#dev");
      expect(await settings.getByRole("link", { name: "Open details" }).count()).toBe(1);
      expect(await settings.locator('[aria-label^="Computer of @"]').count()).toBe(1);
      await settings.locator(`[aria-label^="Computer of @"]`).press("Escape");
      expect(await settings.count()).toBe(0);

      // What it is for, saved with its settings, shows in its row at once (T-746).
      await agentsSection.getByRole("button", { name: `Edit @${adminAgent.handle}` }).click();
      await settings.getByRole("textbox", { name: `Description of @${adminAgent.handle}` }).fill("  Keeps the release log.\nAnd checks it.  ");
      await settings.getByRole("button", { name: "Save" }).click();
      await expect.poll(async () => settings.count(), { timeout: 5_000 }).toBe(0);
      await expect
        .poll(async () => (await agentsSection.textContent()) ?? "", { timeout: 5_000 })
        .toContain("Keeps the release log.");

      await page.getByRole("button", { name: "Add an agent" }).click();
      const addAgentForm = page.getByRole("form", { name: "Add an agent" });
      await addAgentForm.waitFor();
      const addAgentBox = await addAgentForm.boundingBox();
      const firstAgentRowBox = await agentsSection.locator("ul > li").first().boundingBox();
      expect(addAgentBox!.y).toBeLessThan(firstAgentRowBox!.y);

      // Create an agent selecting #dev in addition to pre-selected #general
      await addAgentForm.getByLabel("Handle").fill("harbour-bot");
      await addAgentForm.getByRole("button", { name: "#dev" }).click();
      await addAgentForm.getByRole("button", { name: "Add agent" }).click();
      await expect
        .poll(async () => (await agentsSection.textContent()) ?? "", { timeout: 5_000 })
        .toContain("@harbour-bot");

      // Open folded Filter toolbar and search across description + channel
      await agentsSection.getByRole("button", { name: "Filter agents" }).click();
      const agentSearch = agentsSection.getByRole("searchbox", { name: "Filter agents" });
      await agentSearch.fill("polishes #dev");
      expect(await agentsSection.locator("ul > li").count()).toBe(1);
      expect((await agentsSection.locator("ul > li").first().textContent()) ?? "").toContain(`@${uiAgent.handle}`);

      await agentsSection.getByRole("button", { name: "Reset filters" }).click();
      expect(await agentsSection.locator("ul > li").count()).toBe(4);

      const statusGroup = agentsSection.getByRole("group", { name: "Filter agents by status" });
      await statusGroup.getByRole("button", { name: /Admins/ }).click();
      expect(await agentsSection.locator("ul > li").count()).toBe(1);
      expect((await agentsSection.locator("ul > li").first().textContent()) ?? "").toContain(`@${adminAgent.handle}`);
      await agentsSection.getByRole("button", { name: "Reset filters" }).click();

      // 4. Channels: collapsed by default; direct `1 archived` and `New channel` actions work in 1 click
      const channelsSection = page.locator("section#manage-channels");
      expect(await channelsSection.locator("#manage-channels-body").count()).toBe(0);

      // Direct `1 archived` button expands Channels straight into the Archived filter
      await channelsSection.getByRole("button", { name: "1 archived" }).click();
      await channelsSection.locator("#manage-channels-body").waitFor();
      expect(await channelsSection.locator("ul > li").count()).toBe(1);
      expect((await channelsSection.locator("ul > li").first().textContent()) ?? "").toContain("legacy-ops");

      // Switch back to All open channels and confirm redundant `public` chip is gone
      await channelsSection.getByRole("button", { name: "Reset filters" }).click();
      expect((await channelsSection.locator("ul > li").first().textContent()) ?? "").not.toContain("public");

      // New channel opens above list
      await page.getByRole("button", { name: "New channel" }).click();
      const newChannelForm = page.getByRole("form", { name: "New channel" });
      await newChannelForm.waitFor();
      const newChannelBox = await newChannelForm.boundingBox();
      const firstChannelRowBox = await channelsSection.locator("ul > li").first().boundingBox();
      expect(newChannelBox!.y).toBeLessThan(firstChannelRowBox!.y);
      await newChannelForm.getByRole("button", { name: "Cancel" }).click();

      // Filter channels by former name `#engineering`
      const channelSearch = channelsSection.getByRole("searchbox", { name: "Filter channels" });
      await channelSearch.fill("#engineering");
      expect(await channelsSection.locator("ul > li").count()).toBe(1);
      expect((await channelsSection.locator("ul > li").first().textContent()) ?? "").toContain("dev");

      // Expand #dev, rename it to #product-dev, and verify the accordion remains expanded via immutable channel.id
      await channelSearch.fill("");
      const channelVisibility = channelsSection.getByRole("group", { name: "Filter channels by visibility" });
      await channelVisibility.getByRole("button", { name: /With guide/ }).click();
      expect(await channelsSection.locator("ul > li").count()).toBe(1);

      const expandDevButton = channelsSection.locator("ul > li button[aria-expanded]").first();
      await expandDevButton.click();
      expect(await expandDevButton.getAttribute("aria-expanded")).toBe("true");
      expect((await channelsSection.textContent()) ?? "").toContain("Formerly #engineering");

      await channelsSection.getByRole("button", { name: "Rename" }).click();
      await channelsSection.locator("input#channel-rename").fill("product-dev");
      await channelsSection.getByRole("button", { name: "Rename", exact: true }).click();
      await expect
        .poll(async () => (await channelsSection.textContent()) ?? "", { timeout: 5_000 })
        .toContain("Open #product-dev");
      expect(await channelsSection.locator("ul > li button[aria-expanded]").first().getAttribute("aria-expanded")).toBe(
        "true",
      );

      // Direct jump via "Open" link
      await channelsSection.getByRole("link", { name: "Open #product-dev" }).first().click();
      await expect.poll(() => new URL(page.url()).hash, { timeout: 5_000 }).toBe("#/c/product-dev");
    } finally {
      await context.close();
    }
  }, 45_000);

  it("fits 375x812 coarse-pointer mobile WebKit, surfaces attention filter shortcuts, and expands cleanly with zero overflow", async ({ web: { browser, server, signIn } }) => {
    const context = await browser.newContext({
      viewport: { width: 375, height: 812 },
      deviceScaleFactor: 3,
      isMobile: true,
      hasTouch: true,
      serviceWorkers: "block",
      userAgent:
        "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1",
    });
    const page = await context.newPage();

    const assertMobileFit = async (label: string) => {
      const check = (await page.evaluate(INSPECT_HORIZONTAL_OVERFLOW)) as {
        clientWidth: number;
        docScrollWidth: number;
        bodyScrollWidth: number;
        overflowing: string[];
      };
      expect(check.clientWidth, label).toBe(375);
      expect(check.docScrollWidth, `${label}: docScrollWidth`).toBeLessThanOrEqual(375);
      expect(check.bodyScrollWidth, `${label}: bodyScrollWidth`).toBeLessThanOrEqual(375);
      expect(check.overflowing, `${label}: overflowing containers`).toEqual([]);
    };

    try {
      // Simulate online runners so only the rate-limited agent triggers "1 limited" (matching real workspace state).
      await page.route((url) => url.pathname === "/api/runners", async (route) => {
        const resp = await route.fetch();
        const json = (await resp.json()) as { runners: Record<string, unknown>[] };
        await route.fulfill({
          response: resp,
          json: {
            runners: json.runners.map((runner) => ({
              ...runner,
              online: true,
              accepts_work: true,
              speaks: true,
              runtimes: { claude: { status: "ok", models: [] }, antigravity: { status: "ok", models: [] } },
            })),
          },
        });
      });

      await signIn(page);
      await page.goto(`${server.url}/#/computers`, { waitUntil: "networkidle" });
      await page.getByRole("heading", { name: "Computers", level: 1 }).waitFor();
      await assertMobileFit("Computers first screen");
      await page.getByRole("button", { name: "Add a computer" }).click();
      await assertMobileFit("Add a computer on 375px");
      await page.locator('section#manage-computers button[aria-label^="Details of "]').first().click();
      await page.locator("[data-side-pane]").waitFor();
      await assertMobileFit("Computer details on 375px");
      await page.keyboard.press("Escape");

      // Computer row shows "Account limits" (distinct from Token usage).
      await page.locator('section#manage-computers button[aria-label^="Account limits on "]').first().waitFor();

      // Tapping "1 limited" after scoping to another computer resets prior filters and isolates the limited agent.
      await page.locator("section#manage-computers").getByRole("button", { name: /Filter agents on laptop-/ }).click();
      const agentsSection = page.locator("section#manage-agents");
      const channelsHeaderToggle = page.locator('section#manage-channels button[aria-controls="manage-channels-body"]');
      expect((await channelsHeaderToggle.boundingBox())?.height).toBeGreaterThanOrEqual(44);
      await assertMobileFit("Manage first screen");
      await agentsSection.getByRole("button", { name: "1 limited" }).click();
      expect(await agentsSection.locator("ul > li").count()).toBe(1);
      expect((await agentsSection.locator("ul > li").first().textContent()) ?? "").toContain(`@${uiAgent.handle}`);
      await agentsSection.getByRole("button", { name: "Reset filters" }).click();

      // Tapping "1 working" isolates the active agent.
      await agentsSection.getByRole("button", { name: "1 working" }).click();
      expect(await agentsSection.locator("ul > li").count()).toBe(1);
      expect((await agentsSection.locator("ul > li").first().textContent()) ?? "").toContain(`@${adminAgent.handle}`);
      await agentsSection.getByRole("button", { name: "Reset filters" }).click();

      // Expand Channels and verify >= 44px channel rows and compact Open link.
      await channelsHeaderToggle.click();
      const openChannelLinkBox = await page.getByRole("link", { name: /^Open #/ }).first().boundingBox();
      expect(openChannelLinkBox?.height).toBeGreaterThanOrEqual(22);
      expect(openChannelLinkBox?.height).toBeLessThanOrEqual(30);

      const channelRowToggle = page.locator("section#manage-channels ul > li button[aria-expanded]").first();
      expect((await channelRowToggle.boundingBox())?.height).toBeGreaterThanOrEqual(44);

      // Expand the forms on Manage.
      await page.getByRole("button", { name: "Add an agent" }).click();
      await page.locator('section#manage-agents button[aria-label^="Edit @"]').first().click();
      await page.getByRole("button", { name: "New channel" }).click();
      await channelRowToggle.click();
      await assertMobileFit("Manage with all forms & folded details expanded on 375px");

      // Time zone section fits mobile width cleanly with >= 44px trigger and searchable popover.
      await page.goto(`${server.url}/#/settings`);
      const tzTrigger = page.locator("section#settings-time-zone").getByRole("button", { name: "Time zone" });
      await tzTrigger.scrollIntoViewIfNeeded();
      expect((await tzTrigger.boundingBox())?.height).toBeGreaterThanOrEqual(44);
      await tzTrigger.click();
      await page.getByRole("searchbox", { name: "Search time zones" }).waitFor();
      await assertMobileFit("Settings with Time zone picker open on 375px");
      await page.keyboard.press("Escape");
    } finally {
      // A poll may still be inside a `route.fetch()` handler: closing the context under it is an unhandled error (T-372).
      await page.unrouteAll({ behavior: "ignoreErrors" });
      await context.close();
    }
  }, 45_000);

  it("changes displayed times, day dividers, receipt tooltips, and usage tz live across tabs via Settings", async ({
    web: { browser, database, server, signIn, workspace },
  }) => {
    // Seed two messages 1h45m apart that share a day in America/Los_Angeles (Jun 15 08:30 & 10:15 PDT)
    // but cross midnight in Asia/Shanghai (Jun 15 23:30 & Jun 16 01:15 CST).
    const firstAt = new Date("2026-06-15T15:30:00.000Z");
    const secondAt = new Date("2026-06-15T17:15:00.000Z");

    const tzChannel = await database.db.transaction(async (tx) => {
      const conv = await createConversation(
        tx,
        { kind: "channel", name: "tz-check", lastSeq: 2, lastChatSeq: 2 },
        [workspace.ownerId, adminAgent.id],
      );
      await tx.insert(schema.messages).values({
        conversationId: conv.id,
        convSeq: 1,
        senderId: workspace.ownerId,
        kind: "chat",
        content: "TZ-CHECK-FIRST message before Shanghai midnight",
        mentions: [],
        createdAt: firstAt,
      });
      const [msg2] = await tx
        .insert(schema.messages)
        .values({
          conversationId: conv.id,
          convSeq: 2,
          senderId: workspace.ownerId,
          kind: "chat",
          content: "TZ-CHECK-SECOND message after Shanghai midnight",
          mentions: [adminAgent.id],
          createdAt: secondAt,
        })
        .returning({ id: schema.messages.id });
      await tx.insert(schema.messageReceipts).values({
        messageId: msg2!.id,
        actorId: adminAgent.id,
        receivedAt: secondAt,
        readAt: secondAt,
      });
      return conv;
    });

    const context = await browser.newContext({
      viewport: { width: 1280, height: 800 },
      timezoneId: "America/Los_Angeles",
      locale: "en-US",
    });

    const chatPage = await context.newPage();
    const settingsPage = await context.newPage();
    const requestedUsageTzs: string[] = [];

    try {
      settingsPage.on("request", (request) => {
        const url = new URL(request.url());
        if (url.pathname === "/api/usage") {
          const tz = url.searchParams.get("tz");
          if (tz !== null) requestedUsageTzs.push(tz);
        }
      });

      await signIn(chatPage);
      await chatPage.goto(`${server.url}/#/c/${encodeURIComponent(tzChannel.name!)}`, { waitUntil: "networkidle" });
      await chatPage.getByText("TZ-CHECK-SECOND message after Shanghai midnight").waitFor();

      await settingsPage.goto(`${server.url}/#/settings`, { waitUntil: "networkidle" });
      await settingsPage.waitForSelector('h1:has-text("Settings")');

      const tzSection = settingsPage.locator("section#settings-time-zone");
      expect(await tzSection.textContent()).toContain("Applies to this browser.");
      const tzTrigger = tzSection.getByRole("button", { name: "Time zone" });
      expect(await tzTrigger.textContent()).toContain("Browser default (America/Los_Angeles)");

      // In America/Los_Angeles both messages fall on Jun 15, so no day divider appears before the second message.
      const secondRow = chatPage.locator("li", { hasText: "TZ-CHECK-SECOND message after Shanghai midnight" });
      const firstRowEl = chatPage.locator("li", { hasText: "TZ-CHECK-FIRST message before Shanghai midnight" });
      const secondTimeLa = (await secondRow.locator("time").first().textContent())?.trim() ?? "";
      const firstTimeLa = (await firstRowEl.locator("time").first().textContent())?.trim() ?? "";
      const receiptTitleLa =
        (await secondRow.locator('[data-message-receipts="inline"]').getAttribute("title")) ?? "";
      expect(firstTimeLa).toContain("Jun 15");
      expect(secondTimeLa).toContain("Jun 15");
      expect(receiptTitleLa).toContain("Jun 15");
      expect(await chatPage.locator("[data-day-divider]").count()).toBe(0);

      // Pick Asia/Shanghai in Settings (Tab B); Tab A updates live via StorageEvent without reload.
      await tzTrigger.click();
      const search = settingsPage.getByRole("searchbox", { name: "Search time zones" });
      await search.fill("shanghai");
      await settingsPage.getByRole("option", { name: "Asia/Shanghai" }).click();

      expect(await tzTrigger.textContent()).toContain("Asia/Shanghai");
      expect(await settingsPage.evaluate(() => localStorage.getItem("pier.displayTimeZone"))).toBe("Asia/Shanghai");

      // Tab A now splits Jun 15 and Jun 16 with a day divider, updates times and inline receipt hover title.
      await chatPage.locator("[data-day-divider]").first().waitFor();
      const secondTimeSh = (await secondRow.locator("time").first().textContent())?.trim() ?? "";
      const receiptTitleSh =
        (await secondRow.locator('[data-message-receipts="inline"]').getAttribute("title")) ?? "";
      expect(secondTimeSh).toContain("Jun 16");
      expect(secondTimeSh).not.toBe(secondTimeLa);
      expect(receiptTitleSh).toContain("Jun 16");
      expect(receiptTitleSh).not.toBe(receiptTitleLa);

      // Workspace usage page requests and renders the selected time zone.
      await settingsPage.goto(`${server.url}/#/manage/usage`, { waitUntil: "networkidle" });
      await settingsPage.getByText("Runs count on the day they started in").waitFor();
      expect(requestedUsageTzs).toContain("Asia/Shanghai");
      expect(await settingsPage.locator("code", { hasText: "Asia/Shanghai" }).first().isVisible()).toBe(true);

      // Selecting Browser default clears localStorage and reverts Tab A back to Los Angeles.
      await settingsPage.goto(`${server.url}/#/settings`, { waitUntil: "networkidle" });
      await tzTrigger.click();
      await settingsPage.getByRole("option", { name: /^Browser default/ }).click();
      expect(await settingsPage.evaluate(() => localStorage.getItem("pier.displayTimeZone"))).toBeNull();
      await expect.poll(() => chatPage.locator("[data-day-divider]").count()).toBe(0);
    } finally {
      await context.close();
    }
  }, 45_000);

  it("keeps Account limits' Refresh and Token usage's Reload still while Runs change (T-424)", async ({ web: { browser, server, signIn } }) => {
    const context = await browser.newContext({ viewport: { width: 1280, height: 800 }, serviceWorkers: "block" });
    const page = await context.newPage();
    // The page's event sockets, so the test can say "a Run changed" as the server does, many times over.
    await page.addInitScript(`(() => {
      const NativeWebSocket = window.WebSocket;
      const sockets = [];
      window.__pierManageTestSockets = sockets;
      window.WebSocket = class extends NativeWebSocket {
        constructor(url, protocols) {
          super(url, protocols);
          sockets.push(this);
        }
      };
    })()`);
    const runsChange = (): Promise<unknown> =>
      page.evaluate(`(() => {
        for (const ws of window.__pierManageTestSockets ?? []) {
          if (ws.readyState === WebSocket.OPEN) ws.dispatchEvent(new MessageEvent("message", { data: JSON.stringify({ type: "run:status" }) }));
        }
      })()`);
    // Records every change to the buttons labelled so: a flash is one, and there should be none.
    const watchButtons = (label: string): Promise<unknown> =>
      page.evaluate(`(() => {
        const changes = [];
        window.__pierButtonChanges = changes;
        let watched = 0;
        for (const button of document.querySelectorAll("button")) {
          if (button.textContent !== ${JSON.stringify(label)}) continue;
          watched += 1;
          new MutationObserver(() => changes.push(button.disabled + " " + button.textContent)).observe(button, { attributes: true, childList: true, characterData: true, subtree: true });
        }
        return watched;
      })()`);
    const buttonChanges = (): Promise<unknown> => page.evaluate("window.__pierButtonChanges");

    let used = 0.96;
    await page.route((url) => url.pathname === "/api/runners", async (route) => {
      const response = await route.fetch();
      const json = (await response.json()) as { runners: Record<string, unknown>[] };
      await route.fulfill({
        response,
        json: {
          usage: new URL(route.request().url()).searchParams.get("usage") === "cached"
            ? json.runners.filter((runner) => runner.name === "workstation-local").map((runner) => ({
                runner_id: runner.id,
                runtime: "codex",
                read_at: new Date().toISOString(),
                windows: [{ label: "Weekly", used_ratio: used }],
              }))
            : undefined,
          runners: json.runners.map((runner) => ({
            ...runner,
            online: true,
            accepts_work: true,
            runtimes: { codex: { status: "ok", models: [] }, antigravity: { status: "ok", models: [] } },
          })),
        },
      });
    });
    // Slow answers, so that any read asked again would show on the page while it is under way.
    const usageReads: string[] = [];
    await page.route(
      (url) => url.pathname.includes("/runtime-usage/"),
      async (route) => {
        const url = new URL(route.request().url());
        usageReads.push(url.pathname + url.search);
        if (url.searchParams.get("refresh") === "true") used = 0.98;
        await new Promise((resolve) => setTimeout(resolve, 400));
        const parts = url.pathname.split("/");
        await route.fulfill({
          status: 200,
          contentType: "application/json",
          // No `limit` here: the card shows the account's wait for a limit from the Runs.
          json: {
            runner_id: parts[3],
            runtime: parts[5],
            read_at: new Date().toISOString(),
            can_redeem: false,
            usage: { status: "available", windows: [{ label: "5-hour window", used_ratio: 0.42 }] },
          },
        });
      },
    );
    let workspaceReads = 0;
    await page.route(
      (url) => url.pathname === "/api/usage",
      async (route) => {
        workspaceReads += 1;
        await new Promise((resolve) => setTimeout(resolve, 400));
        await route.fulfill({ response: await route.fetch() });
      },
    );

    try {
      await signIn(page);
      await page.goto(`${server.url}/#/computers`, { waitUntil: "networkidle" });
      await expect.poll(() => page.evaluate("(window.__pierManageTestSockets ?? []).some((ws) => ws.readyState === WebSocket.OPEN)")).toBe(true);

      const computersSection = page.locator("section#manage-computers");
      // The quota column, not the chip at the top of the card that repeats a low quota.
      await computersSection.getByText("Weekly quota 4% left").waitFor();
      expect(usageReads).toEqual([]);
      await computersSection.getByRole("button", { name: "Account limits on workstation-local" }).click();
      const pane = page.locator("[data-side-pane]");
      const codexCard = pane.getByRole("article", { name: "Codex usage" });
      const antigravityCard = pane.getByRole("article", { name: "Antigravity usage" });
      await codexCard.getByText("5-hour window").waitFor();
      await antigravityCard.getByText("5-hour window").waitFor();
      expect((await antigravityCard.getByRole("status").first().textContent()) ?? "").toContain("Antigravity on workstation-local is rate limited for now.");
      expect(usageReads).toHaveLength(2);

      expect(await watchButtons("Refresh")).toBe(2);
      for (let change = 0; change < 6; change += 1) {
        await runsChange();
        await page.waitForTimeout(150);
      }
      await page.waitForTimeout(600);
      expect(await buttonChanges()).toEqual([]);
      expect(usageReads).toHaveLength(2);
      // The limit still shows: it came with the Runs read again.
      expect((await antigravityCard.textContent()) ?? "").toContain("is rate limited for now");

      // Refresh still reads the runtime again, and says so while it does.
      await codexCard.getByRole("button", { name: "Refresh" }).click();
      await codexCard.getByRole("button", { name: "Reading…" }).waitFor();
      await codexCard.getByRole("button", { name: "Refresh" }).waitFor();
      expect(usageReads.at(-1)).toMatch(/\/runtime-usage\/codex\?refresh=true$/);

      await expect.poll(() => computersSection.textContent()).toContain("2% left");

      // Token usage is read again with the Runs, unseen: Reload neither greys out nor says "Reading…".
      await page.goto(`${server.url}/#/manage/usage`, { waitUntil: "networkidle" });
      const reload = page.getByRole("button", { name: "Reload" });
      await reload.waitFor();
      await expect.poll(() => reload.isEnabled()).toBe(true);
      const before = workspaceReads;
      expect(await watchButtons("Reload")).toBe(1);
      for (let change = 0; change < 4; change += 1) {
        await runsChange();
        await page.waitForTimeout(150);
      }
      await expect.poll(() => workspaceReads).toBeGreaterThan(before);
      await page.waitForTimeout(600);
      expect(await buttonChanges()).toEqual([]);

      // Asked for, it says so.
      await reload.click();
      await page.getByRole("button", { name: "Reading…" }).waitFor();
      await page.getByRole("button", { name: "Reload" }).waitFor();
    } finally {
      await context.close();
    }
  }, 60_000);

  it("lets the owner switch a computer's Claude account from its card, and reads the new account after (T-649)", async ({ web: { browser, server, signIn } }) => {
    const context = await browser.newContext({ viewport: { width: 1280, height: 800 }, serviceWorkers: "block" });
    const page = await context.newPage();
    const accounts = [
      { id: "ada@example.com", email: "ada@example.com", plan: "ultra", active: true },
      { id: "ada@keel.example · Keel", email: "ada@keel.example", organization: "Keel", plan: "team", active: false },
      { id: "bob@keel.example · Keel", email: "bob@keel.example", organization: "Keel", active: false, lapsed: true },
    ];
    const asked: string[] = [];
    let switched = false;
    await page.route((url) => url.pathname === "/api/runners", async (route) => {
      const response = await route.fetch();
      const json = (await response.json()) as { runners: Record<string, unknown>[] };
      await route.fulfill({
        response,
        json: { ...json, runners: json.runners.map((runner) => ({ ...runner, online: true, accepts_work: true, runtimes: { claude: { status: "ok", models: [] } } })) },
      });
    });
    await page.route((url) => url.pathname.includes("/runtime-usage/"), async (route) => {
      const parts = new URL(route.request().url()).pathname.split("/");
      await route.fulfill({
        json: {
          runner_id: parts[3],
          runtime: "claude",
          read_at: new Date().toISOString(),
          can_redeem: false,
          usage: { status: "available", account: switched ? "ada@keel.example" : "ada@example.com", rate_limited: false, windows: [{ label: "Current week", used_ratio: switched ? 0.17 : 0.27 }] },
        },
      });
    });
    await page.route((url) => url.pathname.includes("/runtime-accounts/"), async (route) => {
      const request = route.request();
      asked.push(`${request.method()} ${new URL(request.url()).pathname.split("/").slice(4).join("/")} ${request.postData() ?? ""}`.trim());
      const parts = new URL(request.url()).pathname.split("/");
      if (request.method() === "POST") switched = true;
      await route.fulfill({
        json: switched
          ? { runner_id: parts[3], runtime: "claude", outcome: "switched", accounts: accounts.map((each) => ({ ...each, active: each.email === "ada@keel.example" })), message: "Claude Code is signed in to this account now." }
          : { runner_id: parts[3], runtime: "claude", outcome: "listed", accounts },
      });
    });

    try {
      await signIn(page);
      await page.goto(`${server.url}/#/computers`, { waitUntil: "networkidle" });
      await page.locator("section#manage-computers").getByRole("button", { name: "Account limits on workstation-local" }).click();
      const card = page.locator("[data-side-pane]").getByRole("article", { name: "Claude Code usage" });
      await card.getByText("27%").waitFor();
      // Nothing is asked of the computer until the owner asks.
      expect(asked).toEqual([]);
      // What it depends on and does is folded away, and shown when asked for without asking the computer (T-709).
      const howItWorks = card.getByRole("button", { name: "How this works" });
      expect(await howItWorks.getAttribute("aria-expanded")).toBe("false");
      await howItWorks.click();
      expect(await card.getByRole("link", { name: "magpie" }).getAttribute("href")).toBe("https://github.com/yetone/magpie");
      expect(await card.getByRole("link", { name: "Setup guide" }).getAttribute("href")).toMatch(/docs\/running-agents\.md#switching-accounts-with-magpie$/);
      await card.getByText("magpie accounts switch claude <account>").waitFor();
      await howItWorks.click();
      await expect.poll(() => card.getByRole("link", { name: "Setup guide" }).count()).toBe(0);
      expect(asked).toEqual([]);

      await card.getByRole("button", { name: "Switch account" }).click();
      const list = card.getByRole("region", { name: "Claude Code accounts" });
      await list.getByText("ada@keel.example · Keel").waitFor();
      expect(asked).toEqual(["GET runtime-accounts/claude"]);
      // The account in use and one whose sign-in lapsed offer no switch.
      await expect.poll(() => list.getByRole("button", { name: "Use" }).count()).toBe(1);
      await list.getByText("Sign-in lapsed").waitFor();

      await list.getByRole("button", { name: "Use" }).click();
      await list.getByText(/Every Claude Code agent on this computer starts its next session on it/).waitFor();
      await list.getByRole("button", { name: "Switch", exact: true }).click();
      await list.getByText("Claude Code is signed in to this account now.").waitFor();
      expect(asked.at(-1)).toBe('POST runtime-accounts/claude/switch {"account":"ada@keel.example · Keel"}');
      // What was read of the old account is not shown again: the card reads the new one.
      await card.getByText("17%").waitFor();
      await card.getByText("ada@keel.example", { exact: true }).waitFor();
    } finally {
      // A list the page asked for as the test ended may still be in the handlers above.
      await page.unrouteAll({ behavior: "ignoreErrors" });
      await context.close();
    }
  }, 60_000);

  it("offers the same switch on a computer's Codex card, in Codex's words, and drops an attempt to spend the old account's reset (T-749)", async ({
    web: { browser, server, signIn },
  }) => {
    const context = await browser.newContext({ viewport: { width: 1280, height: 800 }, serviceWorkers: "block" });
    const page = await context.newPage();
    const accounts = [
      { id: "ada@example.com", email: "ada@example.com", plan: "pro", active: true },
      { id: "bob@example.com", email: "bob@example.com", plan: "plus", active: false },
    ];
    const asked: string[] = [];
    let runnerId = "";
    let switched = false;
    await page.route((url) => url.pathname === "/api/runners", async (route) => {
      const response = await route.fetch();
      const json = (await response.json()) as { runners: Record<string, unknown>[] };
      await route.fulfill({
        response,
        json: { ...json, runners: json.runners.map((runner) => ({ ...runner, online: true, accepts_work: true, runtimes: { codex: { status: "ok", models: [] } } })) },
      });
    });
    await page.route((url) => url.pathname.includes("/runtime-usage/"), async (route) => {
      runnerId = new URL(route.request().url()).pathname.split("/")[3] ?? "";
      await route.fulfill({
        json: {
          runner_id: runnerId,
          runtime: "codex",
          read_at: new Date().toISOString(),
          can_redeem: false,
          usage: { status: "available", account: switched ? "bob@example.com" : "ada@example.com", rate_limited: false, windows: [{ label: "Codex · 1 week", used_ratio: switched ? 0.04 : 1 }] },
        },
      });
    });
    await page.route((url) => url.pathname.includes("/runtime-accounts/"), async (route) => {
      const request = route.request();
      asked.push(`${request.method()} ${new URL(request.url()).pathname.split("/").slice(4).join("/")} ${request.postData() ?? ""}`.trim());
      if (request.method() === "POST") switched = true;
      await route.fulfill({
        json: switched
          ? { runner_id: runnerId, runtime: "codex", outcome: "switched", accounts: accounts.map((each) => ({ ...each, active: each.email === "bob@example.com" })), message: "Codex is signed in to this account now." }
          : { runner_id: runnerId, runtime: "codex", outcome: "listed", accounts },
      });
    });

    try {
      await signIn(page);
      await page.goto(`${server.url}/#/computers`, { waitUntil: "networkidle" });
      await page.locator("section#manage-computers").getByRole("button", { name: "Account limits on workstation-local" }).click();
      const card = page.locator("[data-side-pane]").getByRole("article", { name: "Codex usage" });
      await card.getByText("100%").waitFor();
      // An attempt to spend a reset of the account in use, whose outcome this tab did not see.
      const pendingKey = `pier.limitReset.${runnerId}.codex`;
      await page.evaluate((key) => sessionStorage.setItem(key, "11111111-1111-4111-8111-111111111111"), pendingKey);

      await card.getByRole("button", { name: "How this works" }).click();
      await card.getByText("magpie accounts codex --json").waitFor();
      await card.getByText("magpie accounts switch codex <account>").waitFor();
      await card.getByText("codex app-server").waitFor();
      await card.getByText("magpie accounts add codex").waitFor();
      expect(asked).toEqual([]);

      await card.getByRole("button", { name: "Switch account" }).click();
      const list = card.getByRole("region", { name: "Codex accounts" });
      await list.getByText("bob@example.com").waitFor();
      expect(asked).toEqual(["GET runtime-accounts/codex"]);
      await list.getByRole("button", { name: "Use" }).click();
      await list.getByText(/Every Codex agent on this computer starts its next session on it/).waitFor();
      await list.getByRole("button", { name: "Switch", exact: true }).click();
      await list.getByText("Codex is signed in to this account now.").waitFor();
      expect(asked.at(-1)).toBe('POST runtime-accounts/codex/switch {"account":"bob@example.com"}');
      await card.getByText("4%").waitFor();
      // It is not tried again on the new account.
      expect(await page.evaluate((key) => sessionStorage.getItem(key), pendingKey)).toBeNull();
    } finally {
      await context.close();
    }
  }, 60_000);
});
