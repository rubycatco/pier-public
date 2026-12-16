/**
 * Editing an agent on its details page in WebKit (T-840), with the form Manage → Agents uses: Escape closes the form,
 * not the pane, and a dropdown takes its own Escape first; Cancel sends nothing; a failed Save keeps what was typed
 * and can be tried again; a Save that only changes the model leaves a description the agent set meanwhile alone.
 * `PIER_SHOTS=<dir>` saves screenshots there.
 */

import { join } from "node:path";

import type { Page, Request } from "playwright";
import { expect } from "vitest";

import { createActor, joinConversation, type TestActor } from "../packages/server/src/db/testing.ts";

import { describeWeb, webTest as it } from "./web/harness.ts";

const shots = process.env.PIER_SHOTS;
const shoot = async (page: Page, name: string): Promise<void> => {
  if (shots !== undefined) await page.screenshot({ path: join(shots, `${name}.png`), fullPage: true });
};

describeWeb("editing an agent on its details page (T-840)", () => {
  let wren: TestActor;

  it.beforeAll(async ({ web: { api, database, workspace } }) => {
    wren = await database.db.transaction(async (tx) => {
      const made = await createActor(tx, "agent", { defaultRunnerId: workspace.runnerId, runtime: "claude", model: "claude-opus-5-5" });
      await joinConversation(tx, workspace.channelId, made.id);
      return made;
    });
    await api("PATCH", `/api/agents/${wren.handle}`, { description: "Writes the weekly notes." });
  });

  it("edits in place, keeps the pane on Escape, sends nothing on Cancel, and keeps a failed Save's text", { timeout: 90_000 }, async ({ web: { api, browser, server, signIn } }) => {
    // No service worker, so the routes below see the page's requests.
    const context = await browser.newContext({ viewport: { width: 1280, height: 900 }, serviceWorkers: "block" });
    const page = await context.newPage();
    const patches: Request[] = [];
    page.on("request", (request) => {
      if (request.method() === "PATCH" && request.url().includes(`/api/agents/${wren.handle}`)) patches.push(request);
    });
    let refuse = false;
    await page.route(
      (url) => url.pathname === `/api/agents/${wren.handle}`,
      async (route) => {
        if (route.request().method() === "PATCH" && refuse) {
          refuse = false;
          await route.fulfill({ status: 409, json: { error: { code: "AGENT_BUSY", message: "It is in a turn; try again once it ends." } } });
          return;
        }
        await route.fallback();
      },
    );
    try {
      await signIn(page);
      await page.goto(`${server.url}/#/dm/${wren.handle}?details=1`, { waitUntil: "networkidle" });
      const pane = page.getByRole("complementary", { name: `Details of @${wren.handle}` }).or(page.locator("[data-side-pane]")).first();
      const configuration = pane.getByRole("region", { name: "Configuration" });
      const form = pane.getByRole("form", { name: `Settings of @${wren.handle}` });
      const edit = configuration.getByRole("button", { name: `Edit @${wren.handle}` });
      await expect.poll(() => edit.isEnabled()).toBe(true);
      expect(await configuration.getByRole("link", { name: "Edit in Manage" }).count()).toBe(0);
      // The owner changes the avatar here too.
      expect(await pane.getByRole("button", { name: `Change avatar for @${wren.handle}` }).count()).toBe(1);

      // Escape straight after Edit closes the form, not the pane.
      await edit.click();
      await form.waitFor();
      await shoot(page, "1-form");
      await page.keyboard.press("Escape");
      await expect.poll(() => form.count()).toBe(0);
      expect(await configuration.count()).toBe(1);

      // A dropdown takes its own Escape: what was typed stays.
      await edit.click();
      const description = form.getByRole("textbox", { name: `Description of @${wren.handle}` });
      await description.fill("Writes the weekly notes and the digest.");
      await form.getByRole("combobox", { name: `Model of @${wren.handle}` }).click();
      await page.getByRole("option", { name: "Default" }).waitFor();
      await page.keyboard.press("Escape");
      await expect.poll(() => page.getByRole("option", { name: "Default" }).count()).toBe(0);
      expect(await description.inputValue()).toBe("Writes the weekly notes and the digest.");

      // Cancel sends nothing.
      await form.getByRole("button", { name: "Cancel" }).click();
      await expect.poll(() => form.count()).toBe(0);
      expect(patches).toHaveLength(0);
      expect(await pane.textContent()).toContain("Writes the weekly notes.");

      // A refused Save keeps the form and its text; the second try saves, and the page shows it.
      await edit.click();
      await description.fill("Writes the digest.");
      refuse = true;
      await form.getByRole("button", { name: "Save" }).click();
      await expect.poll(() => patches.length).toBe(1);
      await expect.poll(() => form.getByRole("button", { name: "Save" }).isEnabled()).toBe(true);
      expect(await description.inputValue()).toBe("Writes the digest.");
      await shoot(page, "2-failed");
      await description.fill("Writes the digest every Monday.");
      await form.getByRole("button", { name: "Save" }).click();
      await expect.poll(() => form.count()).toBe(0);
      await expect.poll(() => pane.textContent()).toContain("Writes the digest every Monday.");
      expect(patches[1]?.postDataJSON()).toEqual({ description: "Writes the digest every Monday." });

      // Only the model changed: a description set meanwhile is not written back.
      await edit.click();
      await api("PATCH", `/api/agents/${wren.handle}`, { description: "Set by the agent meanwhile." });
      await form.getByRole("combobox", { name: `Model of @${wren.handle}` }).click();
      await page.getByRole("option", { name: "Default" }).click();
      await form.getByRole("button", { name: "Save" }).click();
      await expect.poll(() => form.count()).toBe(0);
      expect(patches[2]?.postDataJSON()).toEqual({ model: null });
      await expect.poll(() => pane.textContent()).toContain("Set by the agent meanwhile.");
      await expect.poll(() => configuration.textContent()).toContain("The runtime’s default");
      await shoot(page, "3-saved");
    } finally {
      await context.close();
    }
  });
});
