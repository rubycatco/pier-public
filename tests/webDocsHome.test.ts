import { expect } from "vitest";
import type { DocResponse } from "../packages/shared/src/protocol/index.ts";
import { createConversation } from "../packages/server/src/db/testing.ts";
import { seedNewerDocs } from "../packages/server/src/docs/testing.ts";
import { describeWeb, webTest as it } from "./web/harness.ts";

describeWeb("A channel's Docs", () => {
  it("starts the first Doc in the private channel and folder in the address", async ({ web }) => {
    const { browser, database, server, signIn, workspace } = web;
    const secret = await database.db.transaction(tx =>
      createConversation(tx, { kind: "private", name: `priv-${workspace.channelName}` }, [workspace.ownerId]),
    );
    const home = `#${secret.name}`;
    const page = await browser.newPage({ serviceWorkers: "block" });
    try {
      await signIn(page);
      await page.goto(`${server.url}/#/docs?home=${encodeURIComponent(home)}&folder=start`, { waitUntil: "networkidle" });
      await page.getByLabel("Title of a new Doc").fill("First steps");
      await page.getByRole("link", { name: "All channels" }).first().click();
      expect(await page.getByLabel("Home channel of the new Doc").innerText()).toContain(home);
      const sent = page.waitForRequest(r => r.method() === "POST" && new URL(r.url()).pathname === "/api/docs");
      await page.getByRole("button", { name: "Create", exact: true }).click();
      expect((await sent).postDataJSON()).toMatchObject({ title: "First steps", home, folder: "start" });
      await page.locator("[data-doc-masthead]").waitFor();
    } finally {
      await page.context().close();
    }
  });

  it("finds a channel's Doc beyond the workspace window and explains a limited search", async ({ web }) => {
    const { api, browser, database, server, signIn, workspace } = web;
    const home = `#${workspace.channelName}`;
    const { doc } = await api<DocResponse>("POST", "/api/docs", { title: "Older channel notes", home, content: "Old" });
    await seedNewerDocs(database.db, workspace.ownerId, 205);
    const page = await browser.newPage({ serviceWorkers: "block" });
    try {
      await signIn(page);
      await page.goto(`${server.url}/#/docs?home=${encodeURIComponent(home)}`, { waitUntil: "networkidle" });
      await page.getByLabel("Search Docs").fill(doc.ref);
      const row = page.locator(`main [data-doc-row="${doc.ref}"]`);
      expect.soft(await row.count()).toBe(1);
      await page.getByRole("link", { name: "All channels" }).first().click();
      await page.getByLabel("Search Docs").fill(doc.ref);
      expect(await page.locator("main").innerText()).toContain("newest 200 Docs");
    } finally {
      await page.context().close();
    }
  }, 60_000);
});
