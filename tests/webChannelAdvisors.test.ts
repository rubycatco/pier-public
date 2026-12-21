import { expect } from "vitest";

import { createActor } from "../packages/server/src/db/testing.ts";
import type { ChannelsResponse } from "../packages/shared/src/protocol/index.ts";
import { describeWeb, webTest as it } from "./web/harness.ts";

describeWeb("Advisors in Channel Details (T-1390)", () => {
  it("adds, edits, promotes and deletes advisors on a phone, retaining settings and ids after a retry", { timeout: 45_000 }, async ({
    web: { api, browser, server, signIn, workspace },
  }) => {
    const { channelName, channelId } = workspace;
    const saved = async () => (await api<ChannelsResponse>("GET", "/api/channels")).channels.find((channel) => channel.id === channelId)!.advisors!;
    const context = await browser.newContext({ viewport: { width: 375, height: 812 }, isMobile: true, hasTouch: true, serviceWorkers: "block" });
    try {
      const page = await context.newPage();
      const runtimes = {
        claude: { status: "ok", isolated_panel: false, models: [{ id: "opus", default: true }] },
        codex: {
          status: "ok", isolated_panel: true, models: [
            { id: "small", default: true, effort_levels: ["low"] },
            { id: "gpt-astra", display_name: "Astra", effort_levels: ["medium", "high"] },
          ],
        },
      };
      await page.route("**/api/runners", (route) => route.fulfill({ json: { runners: [{ accepts_work: true, runtimes }] } }));
      await signIn(page);
      await page.goto(`${server.url}/#/c/${channelName}?details=1`);
      const section = page.getByRole("region", { name: "Advisors" });
      await section.locator("summary").click();
      const add = section.getByRole("button", { name: "Add advisor" });
      const dialog = page.getByRole("dialog");
      const name = dialog.getByRole("textbox");
      const model = dialog.getByLabel("Model of advisor");
      const effort = dialog.getByLabel("Effort of advisor");
      const runtime = dialog.getByLabel("Advisor runtime");
      const submit = dialog.getByRole("button", { name: "Add advisor" });
      const option = (label: string) => page.getByRole("option", { name: label, exact: true });
      await section.getByText("pier consult", { exact: true }).waitFor();
      await add.tap();
      await runtime.tap();
      await option("Codex").waitFor();
      expect(await option("Claude").count()).toBe(0);
      await page.keyboard.press("Escape");
      expect(await model.innerText()).toContain("Computer default");
      await submit.tap();
      await section.getByRole("button", { name: "Edit codex" }).waitFor();
      const [first] = await saved();
      expect(first).toMatchObject({ name: "codex", runtime: "codex", model: null, effort: null });
      await add.tap();
      await model.tap();
      await option("Astra").tap();
      await effort.tap();
      await option("high").tap();
      await name.fill("extra");
      await page.route(`**/api/channels/${channelName}`, (route) => route.fulfill({
        status: 403, json: { error: { code: "FORBIDDEN", message: "Cannot change the advisors." } },
      }), { times: 1 });
      await submit.tap();
      await dialog.getByRole("alert").waitFor();
      expect(await name.inputValue()).toBe("extra");
      await submit.tap();
      await section.getByRole("button", { name: "Edit extra" }).tap();
      const [, second] = await saved();
      expect(second).toMatchObject({ name: "extra", model: "gpt-astra", effort: "high" });
      expect(await effort.innerText()).toContain("high");
      await model.tap();
      await option("small").tap();
      expect(await effort.innerText()).toContain("Default");
      await name.fill("quick");
      await dialog.getByRole("button", { name: "Save" }).tap();
      await section.getByRole("button", { name: "Make quick the default" }).tap();
      await section.getByRole("listitem").first().getByText("quick", { exact: true }).waitFor();
      expect(await saved()).toEqual([{ ...second, name: "quick", model: "small", effort: null }, first]);

      await section.getByRole("button", { name: "Edit quick" }).tap();
      await dialog.getByRole("button", { name: "Delete…" }).tap();
      await dialog.getByText(/codex will be the default/).waitFor();
      await dialog.getByRole("button", { name: "Delete advisor" }).tap();
      await expect.poll(() => section.getByRole("listitem").count()).toBe(1);
      expect(await saved()).toEqual([first]);
      expect(await page.evaluate<number>("document.documentElement.scrollWidth - window.innerWidth")).toBeLessThanOrEqual(0);
    } finally {
      await context.close();
    }
  });

  it("lets the owner replace an unavailable runtime without silently switching it or reusing its settings", { timeout: 30_000 }, async ({
    web: { api, browser, server, signIn },
  }) => {
    await api("POST", "/api/channels", { name: "planning", private: true });
    await api("PATCH", "/api/channels/planning", { advisors: [
      { name: "plan", runtime: "claude", model: "sonnet", effort: "high" },
      { runtime: "codex" }, { runtime: "codex" }, { runtime: "codex" },
    ] });
    const context = await browser.newContext({ serviceWorkers: "block" });
    try {
      const page = await context.newPage();
      const runtimes = { codex: { status: "ok", isolated_panel: true, models: [] } };
      await page.route("**/api/runners", (route) => route.fulfill({ json: { runners: [{ accepts_work: true, runtimes }] } }));
      await signIn(page);
      await page.goto(`${server.url}/#/c/planning?details=1`);
      const section = page.getByRole("region", { name: "Advisors" });
      await section.locator("summary").click();
      await section.getByText(/The limit is 4/).waitFor();
      expect(await section.getByRole("button", { name: "Add advisor" }).count()).toBe(0);
      await section.getByRole("button", { name: "Edit plan" }).click();
      const dialog = page.getByRole("dialog");
      const save = dialog.getByRole("button", { name: "Save" });
      await dialog.getByText(/Claude is unavailable/).waitFor();
      expect(await save.isDisabled()).toBe(true);
      await dialog.getByLabel("Advisor runtime").click();
      await page.getByRole("option", { name: "Codex" }).click();
      expect(await dialog.getByLabel("Model of advisor").innerText()).toContain("Computer default");
      await save.click();
      await section.getByRole("listitem").first().getByText(/Codex · Computer default · Default effort/).waitFor();
    } finally {
      await context.close();
    }
  });

  it("makes another member's list read-only and keeps the section off older servers", { timeout: 30_000 }, async ({
    web: { api, browser, database, server, signIn },
  }) => {
    const reader = await database.db.transaction((tx) => createActor(tx, "human", { role: "member" }));
    await api("POST", "/api/channels", { name: "design", private: false, members: [reader.handle] });
    await api("PATCH", "/api/channels/design", { advisors: [{ runtime: "claude", name: "second-opinion" }] });
    const context = await browser.newContext({ serviceWorkers: "block" });
    try {
      const page = await context.newPage();
      await signIn(page, reader.token);
      await page.goto(`${server.url}/#/c/design?details=1`);
      const section = page.getByRole("region", { name: "Advisors" });
      await section.locator("summary").click();
      await section.getByText("second-opinion").waitFor();
      expect(await section.locator("button,input").count()).toBe(0);
      await page.route("**/api/channels", async (route) => {
        const response = await route.fetch();
        const { channels } = await response.json() as ChannelsResponse;
        await route.fulfill({ response, json: { channels: channels.map(({ advisors: _advisors, ...channel }) => channel) } });
      });
      await page.reload({ waitUntil: "networkidle" });
      await page.getByRole("heading", { name: "Guide" }).waitFor();
      expect(await section.count()).toBe(0);
    } finally {
      await context.close();
    }
  });
});
