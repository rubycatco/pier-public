import { expect } from "vitest";

import type { DocCommentResponse, DocContentResponse, DocResponse, InboxResponse } from "../packages/shared/src/protocol/index.ts";
import { describeWeb, webTest as it } from "./web/harness.ts";

const hash = "a19c20e6".repeat(5);
const releaseLog = [
  "# Release notes",
  `The deployed commit is \`${hash}\`.`,
  ...Array.from({ length: 16 }, (_, index) =>
    `## Release ${index + 1}\n\nEntry ${index + 1}.\n\n${"本次发布已通过核验。".repeat(40)}`,
  ),
].join("\n\n");

const titled = (heading: string) => `# ${heading}\n\nThe first paragraph.\n`;

describeWeb("Reading a long Doc", () => {
  it("keeps the same passage in view through comments, live updates and folder changes", async ({ web }) => {
    const { api, browser, server, signIn } = web;
    const { doc } = await api<DocResponse>("POST", "/api/docs", { title: "Release notes", content: releaseLog });
    const context = await browser.newContext({ viewport: { width: 1366, height: 830 } });
    try {
      const page = await context.newPage();
      await signIn(page);
      await page.goto(`${server.url}/#/d/${doc.ref}`, { waitUntil: "networkidle" });
      const rail = page.locator(".doc-toc-side");
      const comments = page.locator("#doc-comments");
      const toggle = page.getByRole("button", { name: /^Comments\b/ });
      const prose = page.locator(".doc-prose");
      expect(await comments.isVisible()).toBe(false);
      const box = (await prose.boundingBox())!;
      expect(box.width).toBeGreaterThan(680);
      expect((await rail.boundingBox())!.x).toBeGreaterThanOrEqual(box.x + box.width);
      expect(await prose.locator("code[data-doc-hash]").textContent()).toBe(hash);

      await rail.getByRole("button", { name: "Release 12", exact: true }).click();
      const heading = prose.getByRole("heading", { name: /^Release 12/ });
      const offset = async () => (await heading.boundingBox())!.y - (await page.locator("[data-doc-article]").boundingBox())!.y;
      await expect.poll(async () => Math.abs(await offset() - 16)).toBeLessThan(2);
      await api("POST", `/api/docs/${doc.ref}/comments`, { body: "Please check this release." });
      await expect.poll(() => toggle.getAttribute("title")).toContain("1 open");
      expect(await comments.isVisible()).toBe(false);
      await toggle.click();
      await comments.waitFor();
      expect(await rail.isVisible()).toBe(false);
      expect(await page.locator(".doc-toc-top").isVisible()).toBe(true);
      await expect.poll(async () => Math.abs(await offset() - 16)).toBeLessThan(2);
      await comments.getByRole("button", { name: "Resolve", exact: true }).click();
      await comments.getByText("Show 1 resolved").waitFor();
      await comments.getByRole("button", { name: "Hide comments" }).click();
      await rail.waitFor();
      await expect.poll(async () => Math.abs(await offset() - 16)).toBeLessThan(2);

      const more = page.getByRole("button", { name: `More actions for ${doc.ref}` });
      const choose = async (name: string) => {
        await more.click();
        await page.getByRole("menuitem", { name, exact: true }).click();
      };
      await choose("Move");
      const dialog = page.getByRole("dialog");
      const folder = dialog.getByRole("combobox");
      await expect.poll(() => dialog.locator("input:focus").isVisible()).toBe(true);
      await folder.fill("pier/ops");
      await folder.press("Tab");
      await dialog.getByRole("button", { name: "Move", exact: true }).click();
      await dialog.waitFor({ state: "hidden" });
      await page.locator("[data-doc-masthead]").getByText("ops", { exact: true }).waitFor();
      await expect.poll(() => page.locator(`[aria-label="More actions for ${doc.ref}"]:focus`).isVisible()).toBe(true);
      await expect.poll(async () => Math.abs(await offset() - 16)).toBeLessThan(2);
      for (const [action, status] of [["Settle", "settled"], ["Reopen", "working"], ["Archive", "archived"], ["Unarchive", "working"]] as const) {
        await choose(action);
        await page.locator("[data-doc-masthead]").getByText(status, { exact: true }).waitFor();
      }
    } finally {
      await context.close();
    }
  }, 90_000);

  it("opens a section link before the comments load and keeps the section visible when they arrive", async ({ web }) => {
    const { api, browser, server, signIn } = web;
    const { doc } = await api<DocResponse>("POST", "/api/docs", { title: "Review notes", content: releaseLog });
    await api("POST", `/api/docs/${doc.ref}/comments`, { body: "Review the latest change." });
    const context = await browser.newContext({ viewport: { width: 1280, height: 800 }, serviceWorkers: "block" });
    const peek = Promise.withResolvers<void>();
    try {
      const page = await context.newPage();
      await signIn(page);
      await page.route(`**/api/docs/${doc.ref}/comments?peek=true`, async (route) => {
        await peek.promise;
        await route.continue();
      });
      await page.goto(`${server.url}/#/d/${doc.ref}?section=release-12`, { waitUntil: "domcontentloaded" });
      const heading = page.locator(".doc-prose").getByRole("heading", { name: /^Release 12/ });
      await heading.waitFor();
      const body = page.locator(".doc-reader-body");
      const inset = async () => (await heading.boundingBox())!.y - (await body.boundingBox())!.y;
      await expect.poll(inset).toBeLessThan(24);
      expect(await page.locator("#doc-comments").isVisible()).toBe(false);
      peek.resolve();
      await page.locator("#doc-comments").waitFor();
      const gap = await inset();
      expect(gap).toBeGreaterThan(0);
      expect(gap).toBeLessThan(24);
    } finally {
      peek.resolve();
      await context.close();
    }
  }, 90_000);

  it("distinguishes resolved history, unseen activity and a private draft on arrival", async ({ web }) => {
    const { api, browser, server, signIn, workspace } = web;
    const { doc } = await api<DocResponse>("POST", "/api/docs", { title: "Review", content: "Check these notes." });
    const path = `/api/docs/${doc.ref}/comments`;
    const { comment } = await api<DocCommentResponse>("POST", path, {
      body: `@${workspace.owner.handle} Please verify this.`,
    }, workspace.agent.token);
    await api("PATCH", `${path}/${comment.number}`, { resolved: true }, workspace.agent.token);
    const context = await browser.newContext({ viewport: { width: 1728, height: 995 } });
    try {
      const page = await context.newPage();
      await signIn(page);
      const markedRead = page.waitForResponse(
        (res) => res.url() === `${server.url}/api/docs/${doc.ref}/read` && res.request().method() === "POST" && res.ok(),
      );
      await page.goto(`${server.url}/#/d/${doc.ref}`, { waitUntil: "domcontentloaded" });
      const comments = page.locator("#doc-comments");
      await comments.waitFor();
      await markedRead;
      const reloadedComments = page.waitForResponse(
        (res) => res.url().startsWith(`${server.url}/api/docs/${doc.ref}/comments`) && res.ok(),
      );
      await page.reload({ waitUntil: "domcontentloaded" });
      await page.locator("[data-doc-article]").waitFor();
      await reloadedComments;
      await page.waitForTimeout(100);
      expect(await comments.isVisible()).toBe(false);
      await api("POST", path, { body: "A note for later.", draft: true });
      await page.reload({ waitUntil: "networkidle" });
      await comments.getByText("A note for later.").waitFor();
    } finally {
      await context.close();
    }
  }, 90_000);

  it("counts comments opened beside unsaved words as read, and marks no mention where none is (T-1970)", async ({ web }) => {
    const { api, browser, server, signIn, workspace } = web;
    const { doc } = await api<DocResponse>("POST", "/api/docs", { title: "Rollout", content: "First step.\n\nSecond step." });
    await api("POST", `/api/docs/${doc.ref}/comments`, { body: "Who decides the window?" }, workspace.agent.token);
    const unread = async () => (await api<InboxResponse>("GET", "/api/inbox")).entries.find((entry) => entry.conversation.target === doc.ref)?.unread;
    const context = await browser.newContext({ viewport: { width: 375, height: 812 }, isMobile: true, hasTouch: true, serviceWorkers: "block" });
    try {
      const page = await context.newPage();
      await signIn(page);
      await page.goto(`${server.url}/#/docs`);
      const row = page.locator(`[data-doc-row="${doc.ref}"]`);
      await row.getByLabel("1 unread", { exact: true }).waitFor();
      await row.tap();
      const toggle = page.locator('button[aria-controls="doc-comments"]').first();
      const save = page.locator("[data-save-bar]");
      await page.getByRole("button", { name: "Edit", exact: true }).tap();
      await page.locator(".cm-content").waitFor();
      await page.keyboard.insertText("New: ");
      await page.locator("[data-save-state=saving]").waitFor();
      expect(await unread()).toBe(1);
      await toggle.tap();
      const comments = page.locator("#doc-comments");
      await comments.getByText("Who decides the window?").waitFor();
      await expect.poll(unread).toBeUndefined();
      await comments.getByRole("button", { name: "Hide comments" }).tap();
      await save.getByRole("button", { name: "Done" }).tap();
      await page.locator("[data-save-state=saved]").waitFor();
      await page.goto(`${server.url}/#/docs`);
      await row.waitFor();
      expect(await row.getByLabel(/unread/).count()).toBe(0);
    } finally {
      await context.close();
    }
  }, 60_000);

  it("opens comments next to Contents on a phone without losing a draft or the reading position", async ({ web }) => {
    const { api, browser, server, signIn } = web;
    const { doc } = await api<DocResponse>("POST", "/api/docs", { title: "Mobile notes", content: releaseLog });
    await api("POST", `/api/docs/${doc.ref}/comments`, { quote: "Entry 12.", body: "Check the announcement." });
    const context = await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
    try {
      const page = await context.newPage();
      await signIn(page);
      await page.goto(`${server.url}/#/d/${doc.ref}`, { waitUntil: "networkidle" });
      const toc = page.locator(".doc-toc-top");
      const comments = page.locator("#doc-comments");
      expect(await comments.isVisible()).toBe(false);
      await toc.getByRole("button", { name: /^Contents/ }).tap();
      await toc.getByRole("button", { name: "Release 12", exact: true }).tap();
      const heading = page.locator(".doc-prose").getByRole("heading", { name: /^Release 12/ });
      const top = async () => (await heading.boundingBox())!.y;
      const bar = (await toc.boundingBox())!;
      await expect.poll(async () => Math.abs(await top() - bar.y - bar.height - 16)).toBeLessThan(2);
      await toc.getByRole("button", { name: /^Comments\b/ }).tap();
      const box = comments.getByLabel("New comment");
      await box.fill("Keep this while I check the text.");
      expect((await box.boundingBox())!.y).toBeLessThan(844);
      await comments.getByRole("button", { name: "Hide comments" }).tap();
      await expect.poll(async () => Math.abs(await top() - bar.y - bar.height - 16)).toBeLessThan(2);
      await page.getByRole("button", { name: /^Jump to comment / }).tap();
      expect(await box.inputValue()).toBe("Keep this while I check the text.");
      await comments.getByTitle("Jump to quoted passage in Doc").tap();
      expect(await comments.isVisible()).toBe(false);
      expect(await top()).toBeGreaterThan(bar.y + bar.height);
      expect(await top()).toBeLessThan(800);
    } finally {
      await context.close();
    }
  }, 90_000);

  it("tells a Doc's name from the heading its text opens with, and renames it (T-1759)", async ({ web }) => {
    const { api, browser, server, signIn } = web;
    const { doc } = await api<DocResponse>("POST", "/api/docs", { title: "Old plan", content: titled("Old plan") });
    const context = await browser.newContext({ viewport: { width: 1320, height: 860 }, serviceWorkers: "block" });
    try {
      const page = await context.newPage();
      page.setDefaultTimeout(15_000);
      const renames: unknown[] = [];
      page.on("request", (request) => {
        if (request.method() === "PATCH" && request.url().endsWith(`/api/docs/${doc.ref}`)) renames.push(request.postDataJSON());
      });
      await signIn(page);
      await page.goto(`${server.url}/#/docs`);
      const listed = page.locator(`main a[href$="/d/${doc.ref}"] [data-doc-row-title]`);
      await listed.getByText("Old plan", { exact: true }).click();
      const line = page.locator("[data-doc-name]");
      const top = page.locator("[data-doc-toolbar] h1");
      await page.locator(".doc-prose h1").waitFor();
      expect(await line.count()).toBe(0);

      // Another first line leaves the name as it was, and the page says so.
      await api("PUT", `/api/docs/${doc.ref}/content`, { base_version: 1, content: titled("New plan") });
      await line.getByText("Old plan", { exact: true }).waitFor();
      expect(await top.textContent()).toBe("Old plan");
      expect(await page.locator("[data-doc-masthead-title]").count()).toBe(0);

      // An empty name cannot be sent, and the same one sends nothing.
      const dialog = page.getByRole("dialog", { name: `Rename ${doc.ref}` });
      const name = dialog.getByLabel("Doc name");
      const focusOnMenu = page.locator(`[aria-label="More actions for ${doc.ref}"]:focus`);
      await page.getByRole("button", { name: `More actions for ${doc.ref}` }).click();
      await page.getByRole("menuitem", { name: "Rename", exact: true }).click();
      await dialog.locator("input:focus").waitFor();
      await name.fill("  ");
      expect(await dialog.getByRole("button", { name: "Rename", exact: true }).isDisabled()).toBe(true);
      await name.press("Enter");
      expect(await dialog.isVisible()).toBe(true);
      await name.fill(" Old plan ");
      await name.press("Enter");
      await dialog.waitFor({ state: "hidden" });
      await focusOnMenu.waitFor();

      // Escape goes back to the button beside the name.
      const beside = line.getByRole("button", { name: "Rename", exact: true });
      await beside.click();
      await name.fill("Never saved");
      await name.press("Escape");
      await dialog.waitFor({ state: "hidden" });
      await line.locator("button:focus").waitFor();
      expect(renames).toEqual([]);

      // On a slow line the dialog closes before the page reads the new name. The button that opened it goes after that,
      // and the focus must not go with it. Named as its heading, the Doc shows its title once.
      await beside.click();
      await dialog.getByRole("button", { name: "Use it as the name" }).click();
      expect(await name.inputValue()).toBe("New plan");
      await page.route(`**/api/docs/${doc.ref}`, async (route) => {
        if (route.request().method() === "GET") await new Promise((next) => setTimeout(next, 400));
        await route.continue();
      });
      await name.press("Enter");
      await dialog.waitFor({ state: "hidden" });
      await line.waitFor({ state: "detached" });
      expect(await top.textContent()).toBe("New plan");
      await focusOnMenu.waitFor();
      expect(renames).toEqual([{ title: "New plan" }]);
      const after = await api<DocContentResponse>("GET", `/api/docs/${doc.ref}`);
      expect([after.doc.title, after.doc.version, after.content]).toEqual(["New plan", 2, titled("New plan")]);

      // The list read before the rename has the new name, with no reload.
      await page.goto(`${server.url}/#/docs`);
      await listed.getByText("New plan", { exact: true }).waitFor();
    } finally {
      await context.close();
    }
  }, 90_000);

  it("shows a new comment on foreground resume when an earlier POST /read settled while hidden (T-1743)", async ({
    web: { api, browser, signIn, server, workspace },
  }) => {
    const { doc } = await api<DocResponse>("POST", "/api/docs", { title: "Comment check", content: "Read this." });
    const path = `/api/docs/${doc.ref}`;
    await api("POST", `${path}/comments`, { body: "First review comment." }, workspace.agent.token);
    const context = await browser.newContext({ viewport: { width: 1440, height: 990 }, serviceWorkers: "block" });
    const gate = Promise.withResolvers<void>();
    const posted = Promise.withResolvers<void>();
    try {
      const page = await context.newPage();
      await signIn(page);
      await page.route(`**${path}/read`, async (route) => {
        const response = await route.fetch();
        posted.resolve();
        await gate.promise;
        await route.fulfill({ response });
      });
      await page.goto(`${server.url}/#/d/${doc.ref}`, { waitUntil: "domcontentloaded" });
      const comments = page.locator("#doc-comments");
      await comments.getByText("First review comment.").first().waitFor({ timeout: 5_000 });
      await posted.promise;
      await page.evaluate(`(() => {
        Object.defineProperty(document, "visibilityState", { configurable: true, value: "hidden" });
        document.dispatchEvent(new Event("visibilitychange"));
      })()`);
      await api("POST", `${path}/comments`, { body: "Second review comment." }, workspace.agent.token);
      await page.waitForTimeout(400);
      const read = page.waitForResponse((res) => res.url().endsWith(`${path}/read`) && res.ok(), { timeout: 5_000 });
      gate.resolve();
      await read;
      await page.waitForTimeout(1_100);
      await page.evaluate(`(() => {
        Object.defineProperty(document, "visibilityState", { configurable: true, value: "visible" });
        document.dispatchEvent(new Event("visibilitychange"));
      })()`);
      await comments.getByText("Second review comment.").first().waitFor({ timeout: 5_000 });
    } finally {
      gate.resolve();
      await context.close();
    }
  }, 45_000);
});
