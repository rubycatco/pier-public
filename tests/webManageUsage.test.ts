/**
 * End-to-end WebKit verification for the workspace daily Token usage page (`#/usage`)
 * entered from the sidebar or More (T-135), across desktop (`1280x800`) and mobile (`375x812`, `pointer: coarse`).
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

describeWeb("Token usage daily bar chart & breakdowns in WebKit", () => {
  let codexAgent: TestActor;
  let agyAgent: TestActor;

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
        effort: "high",
      });
      const agy = await createActor(tx, "agent", {
        displayName: "Max UI Builder",
        defaultRunnerId: secondRunner.id,
        runtime: "antigravity",
        model: "gemini-4-carbon-high-preview-20261201",
      });
      await createActor(tx, "agent", { handle: "retired", archivedAt: new Date() });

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
        // This older Run reported no cache reads. It makes the full period partial, but not the last week.
        {
          agentId: codex.id,
          targetConversationId: workspace.channelId,
          runnerId: secondRunner.id,
          status: "stopped",
          runtime: "codex",
          model: "previous-model",
          startedAt: new Date(now - 10 * dayMs),
          endedAt: new Date(now - 10 * dayMs + 600_000),
          inputTokens: 100_000,
          cacheReadTokens: null,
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

      return { codex, agy };
    });

    codexAgent = seeded.codex;
    agyAgent = seeded.agy;
  }, 60_000);

  it("opens Token usage from the sidebar on desktop (1280x800), switches dimensions/metrics/days/series, and returns cleanly", async ({ web }) => {
    const { browser, server, signIn, workspace } = web;
    const context = await browser.newContext({
      timezoneId: "UTC",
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
      expect(new URL(page.url()).hash).toBe("#/usage");

      expect(await openUsageLink.getAttribute("aria-current")).toBe("page");
      expect(await page.getByRole("navigation", { name: "Breadcrumb" }).count()).toBe(0);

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
      expect(new URL(page.url()).hash).toBe("#/usage?by=agent");
      const agentsSection = page.locator('section[aria-label="Agents breakdown"]');
      await agentsSection.waitFor();
      const agentsText = (await agentsSection.textContent()) ?? "";
      expect(agentsText).toContain(`@${codexAgent.handle}`);
      expect(agentsText).toContain(`@${workspace.agent.handle}`);
      expect(agentsText).toContain(`@${agyAgent.handle}`);
      const codexRow = agentsSection.locator(`button[data-usage-series="agent:${codexAgent.handle}"]`);
      const agyRow = agentsSection.locator(`button[data-usage-series="agent:${agyAgent.handle}"]`);
      await expect.poll(() => codexRow.textContent()).toContain("high effort");
      expect(await codexRow.textContent()).toContain("Cache hit Partial");
      expect(await codexRow.textContent()).toContain("gpt-6.2-astra");
      expect(await codexRow.textContent()).toContain("Codex");
      expect(await codexRow.textContent()).not.toContain("workstation-local");
      expect(await agyRow.textContent()).toContain("workstation-local");
      expect(await agyRow.textContent()).toContain("gemini-4-carbon-high-preview-20261201");
      expect(await agyRow.textContent()).toContain("78.1%");
      const retired = agentsSection.locator("button").filter({ hasText: "@retired" });
      expect(await retired.isDisabled()).toBe(true);
      expect(await retired.textContent()).toContain("Archived · No Runs");

      // The ratio uses total input even when writes are missing or the chart counts output only.
      const periods = page.getByRole("group", { name: "Usage time range" });
      await periods.getByRole("button", { name: "7 days" }).click();
      await expect.poll(() => codexRow.textContent()).toContain("83.3%");
      expect(await codexRow.textContent()).toContain("Est. cost $");
      const tokenMetric = page.getByRole("group", { name: "Token metric" });
      await tokenMetric.getByRole("button", { name: "Output" }).click();
      expect(await codexRow.textContent()).toContain("83.3%");
      await tokenMetric.getByRole("button", { name: "All tokens" }).click();
      await periods.getByRole("button", { name: "14 days" }).click();
      await expect.poll(() => codexRow.textContent()).toContain("Cache hit Partial");
      await page.locator("button[data-usage-day]").nth(3).click();
      expect(await codexRow.textContent()).toContain("Unreported");
      expect(await agentsSection.locator("li").filter({ hasText: `@${agyAgent.handle}` }).textContent()).toContain("No Runs");
      await page.getByRole("button", { name: "Show all days in period" }).click();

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
      const kinds = page.locator('section[aria-label="Token kind breakdown"]');
      await kinds.waitFor();
      const metrics = page.getByRole("group", { name: "Token metric" });
      await metrics.getByRole("button", { name: "Output" }).click();
      await expect.poll(() => kinds.locator("li").count()).toBe(1);
      expect(await kinds.textContent()).toContain("100%");
      await metrics.getByRole("button", { name: "All tokens" }).click();

      // Switch back to Model, switch metric to Excl. cache read, and pin today's bar.
      await breakdownGroup.getByRole("button", { name: "Model" }).click();
      await page.getByRole("group", { name: "Token metric" }).getByRole("button", { name: "Excl. cache read" }).click();
      expect(new URL(page.url()).hash).toBe("#/usage?metric=uncached");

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

      // Filter changes replace the current entry so Back returns to the preceding page.
      await page.goBack();
      await page.waitForSelector('h1:has-text("Manage")');
      expect(new URL(page.url()).hash).toBe("#/manage");
    } finally {
      await context.close();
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
      await page.locator("[data-mobile-nav=more]").click();
      const openUsage = page.getByRole("menuitem", { name: "Token usage" });
      // Measure the touch target in layout pixels, independent of the popup's scale transition.
      expect(await openUsage.evaluate((item) => item.clientHeight)).toBeGreaterThanOrEqual(44);
      await assertMobileFit("More with Token usage entry");

      await openUsage.click();
      await page.waitForSelector('h1:has-text("Token usage")');
      await expect.poll(async () => page.locator("button[data-usage-day]").count(), { timeout: 5_000 }).toBe(14);

      // Verify compact header/segmented controls alongside >= 44px full-row series items.
      expect(await page.locator("[data-mobile-nav=more]").getAttribute("aria-label")).toContain("Token usage");
      const backBox = await page.getByRole("link", { name: "Back to all conversations" }).boundingBox();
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
      const days = page.locator("button[data-usage-day]");
      await page.getByRole("button", { name: "Previous day" }).click();
      await expect.poll(() => days.nth(88).getAttribute("aria-pressed")).toBe("true");
      await page.getByRole("button", { name: "Next day" }).click();
      await expect.poll(() => days.last().getAttribute("aria-pressed")).toBe("true");
      expect(await page.getByRole("button", { name: "Next day" }).isDisabled()).toBe(true);
      await page.getByRole("button", { name: "Reset all" }).click();
      await breakdownGroup.getByRole("button", { name: "Agent" }).click();
      const agents = page.locator('section[aria-label="Agents breakdown"]');
      await agents.getByText("gemini-4-carbon-high-preview-20261201").waitFor();
      expect(await agents.textContent()).toContain("Cache hit Partial");
      await assertMobileFit("Agent usage with a long model and partial cache counts");
      await breakdownGroup.getByRole("button", { name: "Model" }).click();
      await page.locator('button[data-usage-series*="extremely-long"]').click();
      await page.getByRole("button", { name: "Clear model filter" }).waitFor();
      await assertMobileFit("Token usage with a long model filter");
    } finally {
      await context.close();
    }
  }, 45_000);
});
