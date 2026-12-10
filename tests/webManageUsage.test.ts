/**
 * End-to-end WebKit verification for the workspace daily Token usage page (`#/manage/usage`)
 * entered from `#/manage` (T-135), across desktop (`1280x800`) and mobile (`375x812`, `pointer: coarse`).
 */

import { expect } from "vitest";

import { generateToken, hashToken } from "../packages/server/src/auth/tokens.ts";
import * as schema from "../packages/server/src/db/schema.ts";
import {
  createActor,
  firstRow,
  type TestActor,
} from "../packages/server/src/db/testing.ts";
import { CURRENT_PRICE_VERSION } from "../packages/server/src/usage/prices.ts";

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

describeWeb("Manage -> Token usage daily bar chart & breakdowns in WebKit", () => {
  let codexAgent: TestActor;
  let agyAgent: TestActor;
  let memberHuman: TestActor;

  it.beforeAll(async ({ web }) => {
    const { database, workspace } = web;

    const seeded = await database.db.transaction(async (tx) => {
      const secondRunner = firstRow(
        await tx
          .insert(schema.runners)
          .values({
            name: "workstation-local",
            kind: "local_daemon",
            tokenHash: hashToken(generateToken("pier_rnr")),
            ownerActorId: workspace.ownerId,
          })
          .returning({ id: schema.runners.id }),
      );
      const codex = await createActor(tx, "agent", {
        displayName: "Tibo Reviewer",
        defaultRunnerId: workspace.runnerId,
        runtime: "codex",
        model: "gpt-6.2-astra",
      });
      const agy = await createActor(tx, "agent", {
        displayName: "Max UI Builder",
        defaultRunnerId: secondRunner.id,
        runtime: "antigravity",
        model: "gemini-4-carbon-high-preview-20261201",
      });
      const member = await createActor(tx, "human", { role: "member", displayName: "Viewer" });

      const now = Date.now();
      const dayMs = 24 * 3_600_000;

      // Today: Codex high-volume Run + Claude Opus priced Run with sub-agent share.
      await tx.insert(schema.runs).values([
        {
          agentId: codex.id,
          targetConversationId: workspace.channelId,
          runnerId: workspace.runnerId,
          status: "stopped",
          runtime: "codex",
          model: "gpt-6.2-astra",
          priceVersion: CURRENT_PRICE_VERSION,
          startedAt: new Date(now - 3_600_000),
          endedAt: new Date(now - 3_000_000),
          inputTokens: 1_800_000,
          inputNewTokens: 300_000,
          cacheReadTokens: 1_500_000,
          cacheWriteTokens: null,
          outputTokens: 65_000,
          usageByModel: [
            {
              model: "gpt-6.2-astra",
              input: 1_800_000,
              cache_read: 1_500_000,
              cache_write: null,
              output: 65_000,
            },
          ],
        },
        {
          agentId: workspace.agentId,
          targetConversationId: workspace.channelId,
          runnerId: workspace.runnerId,
          status: "stopped",
          runtime: "claude",
          model: "claude-opus-5-5",
          priceVersion: CURRENT_PRICE_VERSION,
          startedAt: new Date(now - 2 * 3_600_000),
          endedAt: new Date(now - 5_400_000),
          inputTokens: 950_000,
          inputNewTokens: 100_000,
          cacheReadTokens: 700_000,
          cacheWriteTokens: 150_000,
          outputTokens: 42_000,
          usageByModel: [
            {
              model: "claude-opus-5-5",
              input: 900_000,
              cache_read: 680_000,
              cache_write: 150_000,
              output: 40_000,
            },
          ],
        },
        // 2 days ago: Antigravity Run on second computer with long model name.
        {
          agentId: agy.id,
          targetConversationId: workspace.channelId,
          runnerId: secondRunner.id,
          status: "stopped",
          runtime: "antigravity",
          model: "gemini-4-carbon-high-extremely-long-unbroken-model-identifier",
          priceVersion: CURRENT_PRICE_VERSION,
          startedAt: new Date(now - 2 * dayMs),
          endedAt: new Date(now - 2 * dayMs + 600_000),
          inputTokens: 640_000,
          inputNewTokens: 140_000,
          cacheReadTokens: 500_000,
          cacheWriteTokens: null,
          outputTokens: 28_000,
          usageByModel: [
            {
              model: "gemini-4-carbon-high-extremely-long-unbroken-model-identifier",
              input: 640_000,
              cache_read: 500_000,
              cache_write: null,
              output: 28_000,
            },
          ],
        },
      ]);

      return { codex, agy, member };
    });

    codexAgent = seeded.codex;
    agyAgent = seeded.agy;
    memberHuman = seeded.member;
  }, 60_000);

  it("navigates from Manage to Token usage on desktop (1280x800), switches dimensions/metrics/days/series, and returns cleanly", async ({ web }) => {
    const { browser, server, signIn, workspace } = web;
    const context = await browser.newContext({
      viewport: { width: 1280, height: 800 },
      serviceWorkers: "block",
    });
    const page = await context.newPage();

    try {
      await signIn(page);
      await page.goto(`${server.url}/#/manage`, { waitUntil: "networkidle" });
      await page.waitForSelector('h1:has-text("Manage")');

      const openUsageLink = page.getByRole("link", { name: /^Token usage/ });
      await openUsageLink.waitFor();
      await openUsageLink.click();

      await page.waitForSelector('h1:has-text("Token usage")');
      expect(new URL(page.url()).hash).toBe("#/manage/usage");

      // Sidebar account trigger reflects "Manage" while on its child Token usage page.
      const sidebarText = (await page.locator('nav[aria-label="Conversations"]').textContent()) ?? "";
      expect(sidebarText).toContain("Manage");

      // Default 14-day view renders 14 daily bar buttons and ranked models.
      await expect.poll(async () => page.locator("button[data-usage-day]").count(), { timeout: 5_000 }).toBe(14);
      const modelsSection = page.locator('section[aria-label="Models breakdown"]');
      await modelsSection.waitFor();
      const modelsText = (await modelsSection.textContent()) ?? "";
      expect(modelsText).toContain("gpt-6.2-astra");
      expect(modelsText).toContain("claude-opus-5-5");
      expect(modelsText).toContain("gemini-4-carbon-high-extremely-long-unbroken-model-identifier");
      expect(modelsText).toContain("No model reported");

      // Switch dimension to Agent, Runtime, Computer, and Token kind.
      const breakdownGroup = page.getByRole("group", { name: "Group daily bars by" });
      await breakdownGroup.getByRole("button", { name: "Agent" }).click();
      expect(new URL(page.url()).hash).toBe("#/manage/usage?by=agent");
      const agentsSection = page.locator('section[aria-label="Agents breakdown"]');
      await agentsSection.waitFor();
      const agentsText = (await agentsSection.textContent()) ?? "";
      expect(agentsText).toContain(`@${codexAgent.handle}`);
      expect(agentsText).toContain(`@${workspace.agent.handle}`);
      expect(agentsText).toContain(`@${agyAgent.handle}`);

      // Isolate a single agent series by clicking its row, then clear via active filter chip.
      await page.locator(`button[data-usage-series="agent:${codexAgent.handle}"]`).click();
      await page.getByRole("button", { name: "Clear agent filter" }).waitFor();
      await page.getByRole("button", { name: "Clear agent filter" }).click();

      await breakdownGroup.getByRole("button", { name: "Runtime" }).click();
      const runtimesSection = page.locator('section[aria-label="Runtimes breakdown"]');
      await runtimesSection.waitFor();
      const runtimesText = (await runtimesSection.textContent()) ?? "";
      expect(runtimesText).toContain("Codex");
      expect(runtimesText).toContain("Claude Code");
      expect(runtimesText).toContain("Antigravity");

      await breakdownGroup.getByRole("button", { name: "Computer" }).click();
      const computersSection = page.locator('section[aria-label="Computers breakdown"]');
      await computersSection.waitFor();
      expect((await computersSection.textContent()) ?? "").toContain("workstation-local");

      await breakdownGroup.getByRole("button", { name: "Token kind" }).click();
      await page.locator('section[aria-label="Token kind breakdown"]').waitFor();

      // Switch back to Model, switch metric to Excl. cache read, and pin today's bar.
      await breakdownGroup.getByRole("button", { name: "Model" }).click();
      await page.getByRole("group", { name: "Token metric" }).getByRole("button", { name: "Excl. cache read" }).click();
      expect(new URL(page.url()).hash).toBe("#/manage/usage?metric=uncached");

      const lastDayBar = page.locator("button[data-usage-day]").last();
      await lastDayBar.click();
      await page.getByRole("button", { name: "Show all days in period" }).waitFor();

      const overflow = (await page.evaluate(INSPECT_HORIZONTAL_OVERFLOW)) as {
        clientWidth: number;
        docScrollWidth: number;
        overflowing: string[];
      };
      expect(overflow.docScrollWidth).toBeLessThanOrEqual(overflow.clientWidth);
      expect(overflow.overflowing).toEqual([]);

      // Back to Manage returns cleanly in one click.
      await page.getByRole("link", { name: "Back to Manage" }).click();
      await page.waitForSelector('h1:has-text("Manage")');
      expect(new URL(page.url()).hash).toBe("#/manage");
    } finally {
      await context.close();
    }

    // Non-owner human sees owner-only message on #/manage/usage.
    const memberCtx = await browser.newContext({ viewport: { width: 1280, height: 800 }, serviceWorkers: "block" });
    const memberPage = await memberCtx.newPage();
    try {
      await signIn(memberPage, memberHuman.token);
      await memberPage.goto(`${server.url}/#/manage/usage`, { waitUntil: "networkidle" });
      await memberPage.waitForSelector('text="Only an owner can view workspace token usage."');
    } finally {
      await memberCtx.close();
    }
  }, 45_000);

  it("fits 375x812 mobile WebKit with zero horizontal overflow across 7d/14d/30d/90d, compact controls, and >= 44px series rows", async ({ web }) => {
    const { browser, server, signIn } = web;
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
      await signIn(page);
      await page.goto(`${server.url}/#/manage`, { waitUntil: "networkidle" });
      const openUsage = page.getByRole("link", { name: /^Token usage/ });
      await openUsage.waitFor();
      const openUsageBox = await openUsage.boundingBox();
      expect(openUsageBox?.height).toBeGreaterThanOrEqual(44);
      await assertMobileFit("Manage with Token usage entry");

      await openUsage.click();
      await page.waitForSelector('h1:has-text("Token usage")');
      await expect.poll(async () => page.locator("button[data-usage-day]").count(), { timeout: 5_000 }).toBe(14);

      // Verify compact header/segmented controls alongside >= 44px full-row series items.
      const backBox = await page.getByRole("link", { name: "Back to Manage" }).boundingBox();
      expect(backBox?.width).toBeGreaterThanOrEqual(24);
      expect(backBox?.width).toBeLessThanOrEqual(32);
      expect(backBox?.height).toBeGreaterThanOrEqual(24);
      expect(backBox?.height).toBeLessThanOrEqual(32);

      const periodGroup = page.getByRole("group", { name: "Usage time range" });
      expect((await periodGroup.boundingBox())?.height).toBeLessThanOrEqual(28);
      expect((await periodGroup.getByRole("button", { name: "14 days" }).boundingBox())?.height).toBeLessThanOrEqual(24);

      const breakdownGroup = page.getByRole("group", { name: "Group daily bars by" });
      expect((await breakdownGroup.boundingBox())?.height).toBeLessThanOrEqual(28);
      expect((await breakdownGroup.getByRole("button", { name: "Agent" }).boundingBox())?.height).toBeLessThanOrEqual(24);

      const firstSeriesRow = page.locator("button[data-usage-series]").first();
      expect((await firstSeriesRow.boundingBox())?.height).toBeGreaterThanOrEqual(44);

      for (const [label, count] of [
        ["7 days", 7],
        ["14 days", 14],
        ["30 days", 30],
        ["90 days", 90],
      ] as const) {
        await periodGroup.getByRole("button", { name: label }).click();
        await expect.poll(async () => page.locator("button[data-usage-day]").count(), { timeout: 5_000 }).toBe(count);
        await assertMobileFit(`Token usage (${label})`);
      }

      // Tapping a day bar on mobile pins that day without horizontal overflow.
      await page.locator("button[data-usage-day]").last().click();
      await page.getByRole("button", { name: "Show all days in period" }).waitFor();
      await assertMobileFit("Token usage (90d with pinned day)");
    } finally {
      await context.close();
    }
  }, 45_000);
});
