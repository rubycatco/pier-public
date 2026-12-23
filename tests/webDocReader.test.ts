import { expect } from "vitest";

import type { DocCommentResponse, DocResponse } from "../packages/shared/src/protocol/index.ts";
import { describeWeb, webTest as it } from "./web/harness.ts";

const hash = "a19c20e6".repeat(5);
const releaseLog = [
  "# Release notes",
  `The deployed commit is \`${hash}\`.`,
  ...Array.from({ length: 16 }, (_, index) =>
    `## Release ${index + 1}\n\nEntry ${index + 1}.\n\n${"本次发布已通过核验。".repeat(40)}`,
  ),
].join("\n\n");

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
      await page.goto(`${server.url}/#/d/${doc.ref}`, { waitUntil: "networkidle" });
      const comments = page.locator("#doc-comments");
      expect(await comments.isVisible()).toBe(true);
      await page.reload({ waitUntil: "networkidle" });
      expect(await comments.isVisible()).toBe(false);
      await api("POST", path, { body: "A note for later.", draft: true });
      await page.reload({ waitUntil: "networkidle" });
      await comments.getByText("A note for later.").waitFor();
    } finally {
      await context.close();
    }
  }, 90_000);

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
});
