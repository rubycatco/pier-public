import { expect } from "vitest";

import type { DocContentResponse } from "../packages/shared/src/protocol/index.ts";
import { asGuide } from "./web/docWriting.ts";
import { describeWeb, webTest as it } from "./web/harness.ts";

describeWeb("Saving a guide from the live editor", () => {
  it("waits for the saved version and retries only the read when the refresh fails", async ({ web }) => {
    const { api, browser, signIn, server } = web;
    const { doc } = await api<DocContentResponse>("POST", "/api/docs", { title: "Retry", content: "First" });
    await asGuide(api, doc.ref);
    const context = await browser.newContext({ viewport: { width: 1200, height: 800 }, serviceWorkers: "block" });
    try {
      const page = await context.newPage();
      await signIn(page);
      const path = `/api/docs/${doc.ref}`;
      await page.goto(`${server.url}/#/d/${doc.ref}`);
      await page.getByRole("button", { name: "Edit", exact: true }).click();
      const editor = page.locator(".cm-content");
      await editor.waitFor();
      let submissions = 0;
      await page.route(`**${path}`, async (route) => {
        if (await page.evaluate("window.docRetryClicked")) return route.continue();
        return route.fulfill({ status: 429, json: { error: { code: "RATE_LIMITED", message: "Try later." } } });
      });
      page.on("request", (req) => {
        if (req.method() === "PUT" && req.url().endsWith(`${path}/content`)) submissions++;
      });
      await page.keyboard.insertText("New ");
      await page.keyboard.press("ControlOrMeta+s");
      await page.getByText("Saved. The latest text could not be loaded.").waitFor();
      expect(await page.getByRole("button", { name: "Edit", exact: true }).count()).toBe(0);
      expect(await editor.count()).toBe(0);
      // A background refresh can otherwise succeed and remove Retry before the click lands.
      await page.evaluate(`document.addEventListener("click", () => {
        window.docRetryClicked = true;
      }, { capture: true, once: true })`);
      await page.getByRole("button", { name: "Retry", exact: true }).click();
      await page.getByRole("button", { name: "Edit", exact: true }).click();
      await expect.poll(() => editor.innerText()).toBe("New First");
      expect(submissions).toBe(1);
    } finally {
      await context.close();
    }
  }, 60_000);

  it("reports a conflict after navigation and keeps the refused draft", async ({ web }) => {
    const { api, browser, signIn, server } = web;
    const { doc } = await api<DocContentResponse>("POST", "/api/docs", { title: "Conflict", content: "First" });
    await asGuide(api, doc.ref);
    const context = await browser.newContext({ viewport: { width: 1200, height: 800 }, serviceWorkers: "block" });
    const hold = Promise.withResolvers<void>();
    try {
      const page = await context.newPage();
      await signIn(page);
      await page.goto(`${server.url}/#/d/${doc.ref}`);
      await page.getByRole("button", { name: "Edit", exact: true }).click();
      const editor = page.locator(".cm-content");
      await editor.waitFor();
      const started = Promise.withResolvers<void>();
      await page.route(`**/api/docs/${doc.ref}/content`, async (route) => {
        started.resolve();
        await hold.promise;
        await route.fulfill({ status: 409, json: { error: { code: "DOC_CONFLICT", message: "Another edit." }, version: 2, conflicts: [] } });
      });
      await page.keyboard.insertText("New ");
      await page.keyboard.press("ControlOrMeta+s");
      await started.promise;
      await page.goto(`${server.url}/#/docs`);
      await editor.waitFor({ state: "detached" });
      hold.resolve();
      await page.getByText(`${doc.ref} was not saved`, { exact: true }).first().waitFor();
      await page.goto(`${server.url}/#/d/${doc.ref}`);
      await page.getByRole("button", { name: "Resume draft", exact: true }).click();
      await expect.poll(() => editor.innerText()).toBe("New First");
    } finally {
      hold.resolve();
      await context.close();
    }
  }, 60_000);

  it("does not submit during upload or reopen a settled Doc without an explicit choice", async ({ web }) => {
    const { api, browser, signIn, server } = web;
    const { doc } = await api<DocContentResponse>("POST", "/api/docs", { title: "Upload", content: "Original" });
    await asGuide(api, doc.ref);
    await api("PATCH", `/api/docs/${doc.ref}`, { status: "settled" });
    const context = await browser.newContext({ viewport: { width: 1200, height: 800 }, serviceWorkers: "block" });
    const hold = Promise.withResolvers<void>();
    try {
      const page = await context.newPage();
      await signIn(page);
      await page.goto(`${server.url}/#/d/${doc.ref}`);
      await page.getByRole("button", { name: "Edit", exact: true }).click();
      const editor = page.locator(".cm-content");
      await editor.waitFor();
      const started = Promise.withResolvers<void>();
      let submissions = 0;
      page.on("request", (req) => {
        if (req.method() === "PUT" && req.url().endsWith(`/docs/${doc.ref}/content`)) submissions++;
      });
      await page.route("**/api/attachments?*", async (route) => {
        started.resolve();
        await hold.promise;
        await route.continue();
      });
      await page.keyboard.insertText("New ");
      await page.locator('[data-save-bar] input[type="file"]').setInputFiles({
        name: "sample.txt", mimeType: "text/plain", buffer: Buffer.from("Test"),
      });
      await started.promise;
      await editor.focus();
      await page.keyboard.press("ControlOrMeta+s");
      expect(await page.getByRole("button", { name: "Save", exact: true }).isDisabled()).toBe(true);
      hold.resolve();
      await editor.filter({ hasText: "sample.txt" }).waitFor();
      expect(submissions).toBe(0);
      await page.keyboard.press("ControlOrMeta+s");
      const reopen = page.getByRole("button", { name: "Save anyway" });
      await reopen.waitFor();
      await page.keyboard.press("ControlOrMeta+s");
      expect((await api<DocContentResponse>("GET", `/api/docs/${doc.ref}`)).doc.status).toBe("settled");
      expect(submissions).toBe(1);
      await reopen.click();
      await editor.waitFor({ state: "detached" });
      const result = await api<DocContentResponse>("GET", `/api/docs/${doc.ref}`);
      expect(result.doc.status).toBe("working");
      expect(result.content).toContain("sample.txt");
    } finally {
      hold.resolve();
      await context.close();
    }
  }, 60_000);
});
