/**
 * End-to-end WebKit verification for runtime product icons across the Web UI (T-168):
 * - Brand icons for Claude Code, Codex (theme-aware light/dark assets), and Antigravity
 * - Neutral fallback mark with original label for unknown runtimes (`scripted`), while keeping
 *   "No runtime" / "None set" / "no runtime" visually distinct with no icon
 * - Consistent rendering across Manage (limit badges, slot cards, Account limits / RuntimeUsage,
 *   agent rows, runtime filter and create-agent pickers), Runs, Channel Roster, Agent Details
 *   (overview, limit notice, shared slot pool, usage rows), and Workspace Token Usage
 * - Picker icon alignment, accessible plain-text labels, and zero overflow at 375px phone width
 */

import type { Locator, Page } from "playwright";
import { expect } from "vitest";

import * as schema from "../packages/server/src/db/schema.ts";
import { createActor, type TestActor } from "../packages/server/src/db/testing.ts";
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

interface BrowserImg {
  readonly complete: boolean;
  readonly naturalWidth: number;
  readonly src: string;
}

async function assertCodexThemeVariant(scope: Locator, scheme: "light" | "dark", label: string): Promise<void> {
  const codexIcon = scope.locator('[data-runtime-icon="codex"][data-runtime-icon-kind="brand"]').first();
  await codexIcon.waitFor();
  const state = await codexIcon.evaluate((el) => {
    const win = globalThis as unknown as { getComputedStyle(node: unknown): { display: string } };
    const root = el as unknown as { querySelector(selector: string): BrowserImg | null };
    const inspect = (img: BrowserImg | null) =>
      img === null
        ? null
        : {
            display: win.getComputedStyle(img).display,
            complete: img.complete,
            naturalWidth: img.naturalWidth,
            srcPrefix: img.src.slice(0, 24),
          };
    return {
      light: inspect(root.querySelector('img[data-runtime-icon-variant="light"]')),
      dark: inspect(root.querySelector('img[data-runtime-icon-variant="dark"]')),
    };
  });
  expect(state.light, `${label}: light variant img`).not.toBeNull();
  expect(state.dark, `${label}: dark variant img`).not.toBeNull();
  expect(state.light!.srcPrefix, `${label}: light data URI`).toBe("data:image/svg+xml,%3Csv");
  expect(state.dark!.srcPrefix, `${label}: dark data URI`).toBe("data:image/svg+xml,%3Csv");
  if (scheme === "light") {
    expect(state.light!.display, `${label}: light visible in light mode`).not.toBe("none");
    expect(state.light!.complete && state.light!.naturalWidth > 0, `${label}: light loaded`).toBe(true);
    expect(state.dark!.display, `${label}: dark hidden in light mode`).toBe("none");
  } else {
    expect(state.dark!.display, `${label}: dark visible in dark mode`).not.toBe("none");
    expect(state.dark!.complete && state.dark!.naturalWidth > 0, `${label}: dark loaded`).toBe(true);
    expect(state.light!.display, `${label}: light hidden in dark mode`).toBe("none");
  }
}

async function assertSingleBrandLoaded(scope: Locator, runtime: "claude" | "antigravity", label: string): Promise<void> {
  const img = scope.locator(`img[data-runtime-icon="${runtime}"][data-runtime-icon-kind="brand"]`).first();
  await img.waitFor();
  const info = await img.evaluate((node) => {
    const el = node as unknown as BrowserImg;
    return {
      complete: el.complete,
      naturalWidth: el.naturalWidth,
      srcPrefix: el.src.slice(0, 24),
    };
  });
  expect(info.srcPrefix, `${label}: ${runtime} data URI`).toBe("data:image/svg+xml,%3Csv");
  expect(info.complete && info.naturalWidth > 0, `${label}: ${runtime} loaded`).toBe(true);
}

/**
 * Opens a `Select` and returns its own popup, found through the trigger's `aria-controls`. A page-wide
 * `getByRole("listbox")` is not unique here: a popup that has just closed stays visible while it fades out, so
 * for a moment the page holds that one and the next one opened (T-858).
 */
async function openSelect(page: Page, trigger: Locator): Promise<Locator> {
  await trigger.click();
  let popupId: string | null = null;
  await expect
    .poll(async () => (popupId = await trigger.getAttribute("aria-controls")), { message: "the trigger names its open popup" })
    .not.toBeNull();
  const popup = page.locator(`[role="listbox"][id="${popupId}"]`);
  await popup.waitFor();
  return popup;
}

async function installRuntimeUsageMocks(page: Page): Promise<void> {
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
          runtimes: {
            claude: { status: "ok", models: [] },
            codex: { status: "ok", models: [] },
            antigravity: { status: "ok", models: [] },
          },
        })),
      },
    });
  });

  await page.route("**/api/runners/*/runtime-usage/*", async (route) => {
    const url = new URL(route.request().url());
    const parts = url.pathname.split("/");
    const runnerId = parts[3] ?? "";
    const runtime = parts[5] ?? "";
    const nowIso = new Date().toISOString();
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      json: {
        runner_id: runnerId,
        runtime,
        read_at: nowIso,
        can_redeem: false,
        usage: {
          status: "available",
          plan: runtime === "codex" ? "Pro" : "Max",
          account: `${runtime}@example.com`,
          rate_limited: runtime === "codex",
          windows: [
            {
              label: "5-hour window",
              used_ratio: runtime === "codex" ? 1 : 0.42,
              resets_at: new Date(Date.now() + 90 * 60_000).toISOString(),
            },
          ],
        },
      },
    });
  });
}

describeWeb("Runtime product icons across Web UI surfaces (T-168)", () => {
  let claudeAgent: TestActor;
  let codexAgent: TestActor;
  let agyAgent: TestActor;
  let customAgent: TestActor;
  let unsetAgent: TestActor;

  it.beforeAll(async ({ web: { api, database, workspace } }) => {
    const seeded = await database.db.transaction(async (tx) => {
      const claude = await createActor(tx, "agent", {
        displayName: "Claude Builder",
        defaultRunnerId: workspace.runnerId,
        runtime: "claude",
        model: "claude-opus-5-5",
      });
      const codex = await createActor(tx, "agent", {
        displayName: "Codex Reviewer",
        defaultRunnerId: workspace.runnerId,
        runtime: "codex",
        model: "gpt-6.2-astra",
      });
      const agy = await createActor(tx, "agent", {
        displayName: "Antigravity Designer",
        defaultRunnerId: workspace.runnerId,
        runtime: "antigravity",
        model: "gemini-4-carbon-high",
      });
      const custom = await createActor(tx, "agent", {
        displayName: "Scripted Runner",
        defaultRunnerId: workspace.runnerId,
        runtime: "scripted",
        model: "custom-model-1",
      });
      const unset = await createActor(tx, "agent", {
        displayName: "Unassigned Agent",
        defaultRunnerId: null,
        runtime: null,
      });

      const now = Date.now();
      await tx.insert(schema.runs).values([
        // Live runs across Claude, Codex, Antigravity, and unknown runtime
        {
          agentId: claude.id,
          targetConversationId: workspace.channelId,
          runnerId: workspace.runnerId,
          status: "running",
          runtime: "claude",
          model: "claude-opus-5-5",
          priceVersion: CURRENT_PRICE_VERSION,
          startedAt: new Date(now - 60_000),
          leaseExpiresAt: new Date(now + 300_000),
          inputTokens: 480_000,
          inputNewTokens: 120_000,
          cacheReadTokens: 360_000,
          outputTokens: 21_000,
        },
        {
          agentId: codex.id,
          targetConversationId: workspace.channelId,
          runnerId: workspace.runnerId,
          status: "running",
          runtime: "codex",
          model: "gpt-6.2-astra",
          priceVersion: CURRENT_PRICE_VERSION,
          startedAt: new Date(now - 50_000),
          leaseExpiresAt: new Date(now + 300_000),
          inputTokens: 920_000,
          inputNewTokens: 200_000,
          cacheReadTokens: 720_000,
          outputTokens: 34_000,
        },
        {
          agentId: agy.id,
          targetConversationId: workspace.channelId,
          runnerId: workspace.runnerId,
          status: "running",
          runtime: "antigravity",
          model: "gemini-4-carbon-high",
          priceVersion: CURRENT_PRICE_VERSION,
          startedAt: new Date(now - 40_000),
          leaseExpiresAt: new Date(now + 300_000),
          inputTokens: 310_000,
          inputNewTokens: 90_000,
          cacheReadTokens: 220_000,
          outputTokens: 16_000,
        },
        {
          agentId: custom.id,
          targetConversationId: workspace.channelId,
          runnerId: workspace.runnerId,
          status: "running",
          runtime: "scripted",
          model: null,
          priceVersion: CURRENT_PRICE_VERSION,
          startedAt: new Date(now - 30_000),
          leaseExpiresAt: new Date(now + 300_000),
          inputTokens: 140_000,
          inputNewTokens: 140_000,
          cacheReadTokens: 0,
          outputTokens: 8_000,
        },
        // Stopped runs so AgentUsage rows (with and without model) and ManageUsage "No runtime" are exercised
        {
          agentId: codex.id,
          targetConversationId: workspace.channelId,
          runnerId: workspace.runnerId,
          status: "stopped",
          runtime: "codex",
          model: null,
          priceVersion: CURRENT_PRICE_VERSION,
          startedAt: new Date(now - 3_600_000),
          endedAt: new Date(now - 3_500_000),
          inputTokens: 120_000,
          inputNewTokens: 120_000,
          cacheReadTokens: 0,
          outputTokens: 6_000,
        },
        {
          agentId: unset.id,
          targetConversationId: workspace.channelId,
          runnerId: workspace.runnerId,
          status: "stopped",
          runtime: null,
          model: null,
          priceVersion: CURRENT_PRICE_VERSION,
          startedAt: new Date(now - 7_200_000),
          endedAt: new Date(now - 7_000_000),
          inputTokens: 95_000,
          inputNewTokens: 95_000,
          cacheReadTokens: 0,
          outputTokens: 4_000,
        },
      ]);

      await tx.insert(schema.credentialLimits).values({
        credentialKey: `${workspace.runnerId}/codex`,
        runnerId: workspace.runnerId,
        runtime: "codex",
        failure: "rate_limited",
        reason: "Codex account rate limited",
        resetReported: false,
        since: new Date(now - 20_000),
        limitedUntil: new Date(now + 20 * 60_000),
        strikes: 1,
      });

      return { claude, codex, agy, custom, unset };
    });

    claudeAgent = seeded.claude;
    codexAgent = seeded.codex;
    agyAgent = seeded.agy;
    customAgent = seeded.custom;
    unsetAgent = seeded.unset;

    await api("POST", "/api/channels", {
      name: "team",
      private: false,
      members: [claudeAgent.handle, codexAgent.handle, agyAgent.handle, customAgent.handle, unsetAgent.handle],
    });
  }, 60_000);

  it("updates the same agent's avatar badge in messages, the sidebar and details when the runtime changes", async ({
    web: { api, browser, signIn, workspace, server },
    onTestFinished,
  }) => {
    const { agent, owner } = workspace;
    await api("POST", `/api/conversations/%40${owner.handle}/messages`, { content: "Ready.", force: true }, agent.token);
    await api("POST", `/api/conversations/%40${agent.handle}/messages`, { content: "Thanks.", force: true });
    const context = await browser.newContext({ viewport: { width: 1280, height: 800 }, serviceWorkers: "block" });
    onTestFinished(() => context.close());
    const page = await context.newPage();
    await signIn(page);
    await page.goto(`${server.url}/#/dm/${agent.handle}?details=1`, { waitUntil: "networkidle" });
    const faces = [
      page.locator(`[data-finger-avatar-trigger="${agent.handle}"]`),
      page.locator(`nav [data-sidebar-row][href="#/dm/${agent.handle}"]`),
      page.locator("#agent-details"),
    ];
    const expectBadge = async (runtime: string, name: string) => {
      for (const face of faces) {
        await face.locator(`[data-portrait] [title="${name}"] [data-runtime-icon="${runtime}"]`).waitFor();
      }
    };
    await expectBadge("claude", "Claude Code");
    const person = page.locator(`[data-finger-avatar-trigger="${owner.handle}"] [data-portrait]`);
    await person.waitFor();
    expect(await person.locator("[data-runtime-icon]").count()).toBe(0);

    await api("PATCH", `/api/agents/${agent.handle}`, { runtime: "codex" });
    await expectBadge("codex", "Codex");
    await page.setViewportSize({ width: 390, height: 812 });
    await page.goto(`${server.url}/#/`);
    await page.locator('[data-sidebar-section="dms"]').click();
    await page.locator(`[data-mobile-dm-tile="${agent.handle}"] [data-portrait] [data-runtime-icon="codex"]`).waitFor();
  }, 45_000);

  for (const scheme of ["light", "dark"] as const) {
    it(`renders brand and fallback runtime icons across all desktop surfaces in ${scheme} theme`, async ({
      web: { browser, server, signIn },
    }) => {
      const context = await browser.newContext({
        viewport: { width: 1280, height: 800 },
        colorScheme: scheme,
        serviceWorkers: "block",
      });
      const page = await context.newPage();

      try {
        await installRuntimeUsageMocks(page);
        await signIn(page);

        // 1. Computers and Manage: limit badge, Account limits (RuntimeUsage), slot cards, agent rows, and both runtime pickers
        await page.goto(`${server.url}/#/computers`, { waitUntil: "networkidle" });
        // This wait timed out once in CI and the cause is not known (T-224): say where the page was, should it again.
        await page.waitForSelector('h1:has-text("Computers")').catch((error: unknown) => {
          if (error instanceof Error) error.message = `${error.message}\nThe page was at ${page.url()}.`;
          throw error;
        });

        const computersSection = page.locator("section#manage-computers");
        await assertCodexThemeVariant(computersSection, scheme, `Computer limit badge (${scheme})`);

        // Account limits (RuntimeUsage cards)
        await computersSection.locator('button[aria-label^="Account limits on "]').first().click();
        const panel = page.locator("[data-side-pane]");
        const codexUsageHeading = panel.locator('h3:has-text("Codex")').first();
        await codexUsageHeading.waitFor();
        await assertSingleBrandLoaded(panel.locator('h3:has-text("Claude Code")').first(), "claude", `RuntimeUsage (${scheme})`);
        await assertCodexThemeVariant(codexUsageHeading, scheme, `RuntimeUsage Codex (${scheme})`);
        await assertSingleBrandLoaded(panel.locator('h3:has-text("Antigravity")').first(), "antigravity", `RuntimeUsage (${scheme})`);

        // The computer panel shows a slot card for each runtime.
        await computersSection.locator('button[aria-label^="Details of "]').first().click();
        await panel.locator('input[aria-label^="Task slots per runtime on "]').waitFor();
        await assertSingleBrandLoaded(panel, "claude", `Slot cards (${scheme})`);
        await assertCodexThemeVariant(panel, scheme, `Slot cards (${scheme})`);
        await assertSingleBrandLoaded(panel, "antigravity", `Slot cards (${scheme})`);
        await panel.locator('[data-runtime-icon="scripted"][data-runtime-icon-kind="fallback"]').first().waitFor();
        // Escape uses history.back(). Let it finish before leaving Computers.
        await page.keyboard.press("Escape");
        await panel.waitFor({ state: "detached" });
        await page.waitForURL("**/#/computers");
        await page.getByRole("navigation", { name: "Workspace tools" }).getByRole("link", { name: "Manage" }).click();
        await page.waitForURL("**/#/manage");

        // Agent rows: known brands, unknown fallback with original label, and No runtime without icon
        const agentsSection = page.locator("section#manage-agents");
        const claudeRow = agentsSection.locator("ul > li", { hasText: `@${claudeAgent.handle}` });
        const codexRow = agentsSection.locator("ul > li", { hasText: `@${codexAgent.handle}` });
        const agyRow = agentsSection.locator("ul > li", { hasText: `@${agyAgent.handle}` });
        const customRow = agentsSection.locator("ul > li", { hasText: `@${customAgent.handle}` });
        const unsetRow = agentsSection.locator("ul > li", { hasText: `@${unsetAgent.handle}` });

        await assertSingleBrandLoaded(claudeRow, "claude", `Manage AgentRow (${scheme})`);
        await assertCodexThemeVariant(codexRow, scheme, `Manage AgentRow (${scheme})`);
        await assertSingleBrandLoaded(agyRow, "antigravity", `Manage AgentRow (${scheme})`);
        await customRow.locator('[data-runtime-icon="scripted"][data-runtime-icon-kind="fallback"]').waitFor();
        expect((await customRow.textContent()) ?? "").toContain("scripted");
        expect((await unsetRow.textContent()) ?? "").toContain("No runtime");
        expect(await unsetRow.locator("[data-runtime-icon]").count()).toBe(0);

        // Agents runtime filter picker: icons in options & trigger, plain-text labels preserved, All/No runtime icon-free
        await agentsSection.getByRole("button", { name: "Filter agents" }).click();
        const runtimeFilterTrigger = agentsSection.locator('button[aria-label="Filter agents by runtime"]');
        await runtimeFilterTrigger.waitFor();
        expect(await runtimeFilterTrigger.locator("[data-runtime-icon]").count()).toBe(0);
        const popup = await openSelect(page, runtimeFilterTrigger);
        await assertSingleBrandLoaded(popup.getByRole("option", { name: /^Claude Code/ }), "claude", `Filter option (${scheme})`);
        await assertCodexThemeVariant(popup.getByRole("option", { name: /^Codex/ }), scheme, `Filter option (${scheme})`);
        await assertSingleBrandLoaded(popup.getByRole("option", { name: /^Antigravity/ }), "antigravity", `Filter option (${scheme})`);
        await popup
          .getByRole("option", { name: /^scripted/ })
          .locator('[data-runtime-icon="scripted"][data-runtime-icon-kind="fallback"]')
          .waitFor();
        expect(await popup.getByRole("option", { name: /^All runtimes/ }).locator("[data-runtime-icon]").count()).toBe(0);
        expect(await popup.getByRole("option", { name: /^No runtime/ }).locator("[data-runtime-icon]").count()).toBe(0);

        await popup.getByRole("option", { name: /^Codex/ }).click();
        await popup.waitFor({ state: "hidden" });
        await assertCodexThemeVariant(runtimeFilterTrigger, scheme, `Filter trigger Codex (${scheme})`);
        expect((await runtimeFilterTrigger.textContent()) ?? "").toContain("Codex");

        // Create-agent runtime picker: icon in trigger & options, keyboard/accessible labels preserved
        await page.getByRole("button", { name: "Add an agent" }).click();
        const addAgentForm = page.getByRole("form", { name: "Add an agent" });
        const createRuntimeTrigger = addAgentForm.locator('button[aria-label="Runtime"]');
        await assertSingleBrandLoaded(createRuntimeTrigger, "claude", `Create-agent trigger default (${scheme})`);
        const createPopup = await openSelect(page, createRuntimeTrigger);
        await assertSingleBrandLoaded(createPopup.getByRole("option", { name: "Claude Code", exact: true }), "claude", `Create option (${scheme})`);
        await assertCodexThemeVariant(createPopup.getByRole("option", { name: "Codex", exact: true }), scheme, `Create option (${scheme})`);
        const antigravity = createPopup.getByRole("option", { name: "Antigravity", exact: true });
        await assertSingleBrandLoaded(antigravity, "antigravity", `Create option (${scheme})`);
        // Typeahead can move focus on the next frame. Enter selects the option that has focus.
        await page.keyboard.type("ant");
        await expect.poll(() => antigravity.evaluate((option) => option.matches(":focus"))).toBe(true);
        await page.keyboard.press("Enter");
        await createPopup.waitFor({ state: "hidden" });
        await assertSingleBrandLoaded(createRuntimeTrigger, "antigravity", `Create-agent keyboard typeahead (${scheme})`);
        expect((await createRuntimeTrigger.textContent()) ?? "").toBe("Antigravity");
        const reopenedCreatePopup = await openSelect(page, createRuntimeTrigger);
        await reopenedCreatePopup.getByRole("option", { name: "Codex", exact: true }).click();
        await reopenedCreatePopup.waitFor({ state: "hidden" });
        await assertCodexThemeVariant(createRuntimeTrigger, scheme, `Create-agent trigger Codex (${scheme})`);
        expect((await createRuntimeTrigger.textContent()) ?? "").toBe("Codex");

        // 2. Workspace Token Usage (#/manage/usage?by=runtime): breakdown rows, legend, active filter chip
        await page.goto(`${server.url}/#/manage/usage?by=runtime`, { waitUntil: "networkidle" });
        const runtimesSection = page.locator('section[aria-label="Runtimes breakdown"]');
        await runtimesSection.waitFor();
        await assertCodexThemeVariant(page.locator('button[data-usage-series="runtime:codex"]'), scheme, `Usage row Codex (${scheme})`);
        await assertSingleBrandLoaded(page.locator('button[data-usage-series="runtime:claude"]'), "claude", `Usage row Claude (${scheme})`);
        await assertSingleBrandLoaded(page.locator('button[data-usage-series="runtime:antigravity"]'), "antigravity", `Usage row Antigravity (${scheme})`);
        const unknownUsageRow = page.locator('button[data-usage-series="runtime:scripted"]');
        await unknownUsageRow.locator('[data-runtime-icon="scripted"][data-runtime-icon-kind="fallback"]').waitFor();
        expect(await unknownUsageRow.locator("code").count()).toBe(0);
        const noRuntimeUsageRow = page.locator('button[data-usage-series="no_runtime"]');
        expect((await noRuntimeUsageRow.textContent()) ?? "").toContain("No runtime");
        expect(await noRuntimeUsageRow.locator("[data-runtime-icon]").count()).toBe(0);

        // Chart legend shows icons for concrete runtimes and none for No runtime
        const legendCodex = page.locator("section").getByRole("button", { name: "Codex" }).first();
        await assertCodexThemeVariant(legendCodex, scheme, `Usage legend Codex (${scheme})`);
        const legendNoRuntime = page.locator("section").getByRole("button", { name: "No runtime" }).first();
        expect(await legendNoRuntime.locator("[data-runtime-icon]").count()).toBe(0);

        // Isolating Codex shows Codex icon in the active filter chip
        await page.locator('button[data-usage-series="runtime:codex"]').click();
        const clearFilterBtn = page.getByRole("button", { name: "Clear runtime filter" });
        await clearFilterBtn.waitFor();
        await assertCodexThemeVariant(clearFilterBtn.locator(".."), scheme, `Usage active filter chip (${scheme})`);

        // 3. Runs (#/runs): LimitNotice and live RunRows
        await page.goto(`${server.url}/#/runs`, { waitUntil: "networkidle" });
        await page.waitForSelector('h1:has-text("Runs")');
        const runsMain = page.locator("main");
        await assertCodexThemeVariant(runsMain, scheme, `Runs LimitNotice/RunRow (${scheme})`);
        await assertSingleBrandLoaded(runsMain, "claude", `Runs RunRow (${scheme})`);
        await assertSingleBrandLoaded(runsMain, "antigravity", `Runs RunRow (${scheme})`);
        await runsMain.locator('[data-runtime-icon="scripted"][data-runtime-icon-kind="fallback"]').first().waitFor();

        // 4. Channel Roster (#/c/team?details=1)
        await page.goto(`${server.url}/#/c/team?details=1`, { waitUntil: "networkidle" });
        const channelAside = page.locator("#channel-details");
        await channelAside.getByRole("region", { name: "Members" }).locator("summary").click();
        await assertSingleBrandLoaded(channelAside, "claude", `ChannelRoster (${scheme})`);
        await assertCodexThemeVariant(channelAside, scheme, `ChannelRoster (${scheme})`);
        await assertSingleBrandLoaded(channelAside, "antigravity", `ChannelRoster (${scheme})`);
        await channelAside.locator('[data-runtime-icon="scripted"][data-runtime-icon-kind="fallback"]').waitFor();
        const unsetRosterRow = channelAside.locator("li", { hasText: `@${unsetAgent.handle}` });
        expect((await unsetRosterRow.textContent()) ?? "").toContain("no runtime");
        expect(await unsetRosterRow.locator("[data-runtime-icon]").count()).toBe(0);

        // 5. Agent Details: Codex (Config + LimitNotice + shared pool + Usage rows), unknown runtime, and None set
        await page.goto(`${server.url}/#/dm/${codexAgent.handle}?details=1`, { waitUntil: "networkidle" });
        const agentAside = page.locator("#agent-details");
        await agentAside.waitFor();
        await assertCodexThemeVariant(agentAside.locator("dt", { hasText: "Runtime" }).locator("+ dd"), scheme, `AgentDetails Codex Overview (${scheme})`);

        // Switch to Runs tab inside AgentDetails and verify usage rows (with and without model) carry Codex icon
        await page.locator("#agent-tab-runs").click();
        await expect
          .poll(async () => agentAside.locator('[data-runtime-icon="codex"]').count(), { timeout: 5_000 })
          .toBeGreaterThanOrEqual(2);
        await assertCodexThemeVariant(agentAside, scheme, `AgentDetails UsageRow (${scheme})`);

        // Unknown runtime in AgentDetails: fallback mark + original label, no redundant code pill
        await page.goto(`${server.url}/#/dm/${customAgent.handle}?details=1`, { waitUntil: "networkidle" });
        await agentAside.locator('[data-portrait] [title="scripted"] [data-runtime-icon-kind="fallback"]').waitFor();
        const runtimeDd = agentAside.locator("dt", { hasText: "Runtime" }).locator("+ dd");
        await runtimeDd.locator('[data-runtime-icon="scripted"][data-runtime-icon-kind="fallback"]').waitFor();
        expect((await runtimeDd.textContent()) ?? "").toContain("scripted");
        expect(await runtimeDd.locator("code").count()).toBe(0);

        // Unset agent in AgentDetails: "None set" with zero runtime icons
        await page.goto(`${server.url}/#/dm/${unsetAgent.handle}?details=1`, { waitUntil: "networkidle" });
        const unsetRuntimeDd = agentAside.locator("dt", { hasText: "Runtime" }).locator("+ dd");
        expect((await unsetRuntimeDd.textContent()) ?? "").toContain("None set");
        expect(await unsetRuntimeDd.locator("[data-runtime-icon]").count()).toBe(0);
        expect(await agentAside.locator("[data-portrait] [data-runtime-icon]").count()).toBe(0);
      } finally {
        // A poll may still be inside a `route.fetch()` handler: closing the context under it is an unhandled error (T-372).
        await page.unrouteAll({ behavior: "ignoreErrors" });
        await context.close();
      }
    }, 60_000);
  }

  it("renders runtime pickers and usage icons cleanly at 375x812 phone width with zero overflow", async ({
    web: { browser, server, signIn },
  }) => {
    const context = await browser.newContext({
      viewport: { width: 375, height: 812 },
      deviceScaleFactor: 3,
      isMobile: true,
      hasTouch: true,
      colorScheme: "dark",
      serviceWorkers: "block",
      userAgent:
        "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1",
    });
    const page = await context.newPage();

    const assertPhoneFit = async (label: string) => {
      const check = (await page.evaluate(INSPECT_HORIZONTAL_OVERFLOW)) as {
        clientWidth: number;
        docScrollWidth: number;
        bodyScrollWidth: number;
        overflowing: string[];
      };
      expect(check.clientWidth, label).toBe(375);
      expect(check.docScrollWidth, `${label}: docScrollWidth`).toBeLessThanOrEqual(375);
      expect(check.bodyScrollWidth, `${label}: bodyScrollWidth`).toBeLessThanOrEqual(375);
      expect(check.overflowing, `${label}: overflowing`).toEqual([]);
    };

    try {
      await signIn(page);
      await page.goto(`${server.url}/#/manage`, { waitUntil: "networkidle" });
      await page.waitForSelector('h1:has-text("Manage")');

      // Open Add an agent and open its Runtime picker on 375px phone width
      await page.getByRole("button", { name: "Add an agent" }).click();
      const addAgentForm = page.getByRole("form", { name: "Add an agent" });
      const runtimeTrigger = addAgentForm.locator('button[aria-label="Runtime"]');
      const popup = await openSelect(page, runtimeTrigger);
      await assertCodexThemeVariant(popup.getByRole("option", { name: "Codex", exact: true }), "dark", "Phone Add-agent picker");
      const popupBox = await popup.boundingBox();
      expect(popupBox).not.toBeNull();
      expect(popupBox!.x).toBeGreaterThanOrEqual(0);
      expect(popupBox!.x + popupBox!.width).toBeLessThanOrEqual(375);
      await assertPhoneFit("Phone Add-agent runtime picker open");

      await popup.getByRole("option", { name: "Codex", exact: true }).click();
      await popup.waitFor({ state: "hidden" });
      await assertCodexThemeVariant(runtimeTrigger, "dark", "Phone Add-agent trigger after selecting Codex");
      await assertPhoneFit("Phone Add-agent with Codex selected");
      await addAgentForm.getByRole("button", { name: "Cancel" }).click();

      // Open Agents Filter runtime picker on 375px phone width
      const agentsSection = page.locator("section#manage-agents");
      await agentsSection.getByRole("button", { name: "Filter agents" }).click();
      const filterTrigger = agentsSection.locator('button[aria-label="Filter agents by runtime"]');
      const filterPopup = await openSelect(page, filterTrigger);
      const filterPopupBox = await filterPopup.boundingBox();
      expect(filterPopupBox).not.toBeNull();
      expect(filterPopupBox!.x).toBeGreaterThanOrEqual(0);
      expect(filterPopupBox!.x + filterPopupBox!.width).toBeLessThanOrEqual(375);
      await filterPopup.getByRole("option", { name: /^Codex \(/ }).click();
      await filterPopup.waitFor({ state: "hidden" });
      await assertCodexThemeVariant(filterTrigger, "dark", "Phone Filter trigger Codex");
      await assertPhoneFit("Phone Manage runtime filter applied");

      // Workspace Token Usage on phone
      await page.goto(`${server.url}/#/manage/usage?by=runtime`, { waitUntil: "networkidle" });
      await assertCodexThemeVariant(page.locator('button[data-usage-series="runtime:codex"]'), "dark", "Phone Usage Codex");
      await assertPhoneFit("Phone Token usage by runtime");
    } finally {
      // A poll may still be inside a `route.fetch()` handler: closing the context under it is an unhandled error (T-372).
      await page.unrouteAll({ behavior: "ignoreErrors" });
      await context.close();
    }
  }, 60_000);
});
