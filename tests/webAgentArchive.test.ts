/**
 * Archiving an agent from Manage → Agents in WebKit (T-239): refused while it has a Task, with the Task named; once
 * archived it leaves the sidebar's direct messages and moves to the Archived list, the composer of its direct
 * message says it will not be woken, and Unarchive brings it back. `PIER_SHOTS=<dir>` saves screenshots there.
 */

import { join } from "node:path";

import type { Page } from "playwright";
import { expect } from "vitest";

import { createActor, insertTask, joinConversation, type TestActor } from "../packages/server/src/db/testing.ts";

import { describeWeb, webTest as it } from "./web/harness.ts";

const shots = process.env.PIER_SHOTS;
const shoot = async (page: Page, name: string): Promise<void> => {
  if (shots !== undefined) await page.screenshot({ path: join(shots, `${name}.png`), fullPage: true });
};

describeWeb("archiving an agent from Manage → Agents (T-239)", () => {
  let magpie: TestActor;
  let dario: TestActor;

  it.beforeAll(async ({ web: { api, database, workspace } }) => {
    ({ magpie, dario } = await database.db.transaction(async (tx) => {
      const made = {
        magpie: await createActor(tx, "agent", { defaultRunnerId: workspace.runnerId, runtime: "claude", model: "claude-opus-5-5" }),
        dario: await createActor(tx, "agent", { defaultRunnerId: workspace.runnerId, runtime: "codex" }),
      };
      await joinConversation(tx, workspace.channelId, made.magpie.id);
      await joinConversation(tx, workspace.channelId, made.dario.id);
      await insertTask(tx, workspace.ownerId, { title: "Finish the report", assigneeId: made.dario.id, status: "in_progress", homeId: workspace.channelId });
      return made;
    }));
    await api("POST", `/api/conversations/${encodeURIComponent(`@${magpie.handle}`)}/messages`, { content: "hello", force: true });
    await api("POST", `/api/conversations/${encodeURIComponent(`@${dario.handle}`)}/messages`, { content: "hello", force: true });
  });

  it("refuses with the Task named, archives, hides the direct message, warns in its composer, and unarchives", async ({ web: { browser, server, signIn } }) => {
    const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
    const page = await context.newPage();
    try {
      await signIn(page);
      const dms = page.locator('nav[aria-label="Conversations"]');
      // Read direct messages wait behind the fold row (T-693).
      await dms.locator("button[data-dm-fold]").click();
      await expect.poll(() => dms.getByText(magpie.handle).count()).toBeGreaterThan(0);

      await page.goto(`${server.url}/#/manage`, { waitUntil: "networkidle" });
      // dario has a Task: refused, and told which.
      await page.getByRole("button", { name: `Edit @${dario.handle}` }).click();
      await page.getByRole("button", { name: "Archive…" }).click();
      await page.getByRole("button", { name: `Archive @${dario.handle}` }).click();
      await expect.poll(() => page.getByRole("alert").textContent()).toContain("(in progress)");
      await shoot(page, "1-refused");
      await page.getByRole("button", { name: `Edit @${dario.handle}` }).click();

      await page.getByRole("button", { name: `Edit @${magpie.handle}` }).click();
      await page.getByRole("button", { name: "Archive…" }).click();
      await shoot(page, "2-confirm");
      await page.getByRole("button", { name: `Archive @${magpie.handle}` }).click();
      const archived = page.locator("[data-archived-agents]");
      await expect.poll(() => archived.textContent()).toContain(`@${magpie.handle}`);
      await shoot(page, "3-archived");
      await expect.poll(() => dms.getByText(magpie.handle).count()).toBe(0);
      expect(await dms.getByText(dario.handle).count()).toBeGreaterThan(0);

      // Its direct message still opens, and says it will not be woken.
      await page.goto(`${server.url}/#/dm/${magpie.handle}`, { waitUntil: "networkidle" });
      await expect.poll(() => page.locator("[data-mention-notice]").textContent()).toContain(`@${magpie.handle} is archived`);
      await shoot(page, "4-dm");

      await page.goto(`${server.url}/#/manage`, { waitUntil: "networkidle" });
      await archived.getByRole("button", { name: "Unarchive" }).click();
      await expect.poll(() => page.locator("[data-archived-agents]").count()).toBe(0);
      await expect.poll(() => dms.getByText(magpie.handle).count()).toBeGreaterThan(0);
    } finally {
      await context.close();
    }
  });
});
