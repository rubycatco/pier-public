import type { Locator } from "playwright";
import { expect } from "vitest";

import type { DocCommentResponse, DocResponse } from "../packages/shared/src/protocol/index.ts";
import { describeWeb, webTest as it } from "./web/harness.ts";

describeWeb("Doc comment replies and changes to quoted text", () => {
  it("keeps a reply visible when the thread is resolved elsewhere and restores it until sent or discarded", async ({ web }) => {
    const { api, browser, server, signIn } = web;
    const { doc } = await api<DocResponse>("POST", "/api/docs", { title: "Replies", content: "A review." });
    const path = `/api/docs/${doc.ref}/comments`;
    const { comment: first } = await api<DocCommentResponse>("POST", path, { body: "Check the date." });
    const { comment: second } = await api<DocCommentResponse>("POST", path, { body: "Check the title." });
    const context = await browser.newContext({ viewport: { width: 1280, height: 800 }, serviceWorkers: "block" });
    try {
      const page = await context.newPage();
      await signIn(page);
      await page.goto(`${server.url}/#/d/${doc.ref}`, { waitUntil: "networkidle" });
      const pane = page.locator("#doc-comments");
      const thread = (number: number) => pane.locator(`#doc-comment-${number}`);
      const reply = (number: number) => pane.getByLabel(`Reply to comment ${number}`);
      await thread(first.number).getByRole("button", { name: "Reply", exact: true }).click();
      await reply(first.number).fill("Still writing.");
      await api("PATCH", `${path}/${first.number}`, { resolved: true });
      await pane.getByText("1 open", { exact: true }).waitFor();
      expect(await reply(first.number).isVisible()).toBe(true);
      expect(await reply(first.number).inputValue()).toBe("Still writing.");
      expect(await page.evaluate('document.activeElement?.getAttribute("aria-label")')).toBe(`Reply to comment ${first.number}`);
      await thread(second.number).getByRole("button", { name: "Reply", exact: true }).click();
      await reply(second.number).fill("Another draft.");
      await api("PATCH", `${path}/${second.number}`, { resolved: true });
      await pane.getByText("0 open", { exact: true }).waitFor();
      await page.reload({ waitUntil: "networkidle" });
      await pane.getByText("0 open", { exact: true }).waitFor();
      expect(await reply(first.number).inputValue()).toBe("Still writing.");
      expect(await reply(second.number).inputValue()).toBe("Another draft.");
      await thread(second.number).getByRole("button", { name: "Cancel reply" }).click();
      await page.route(`**${path}`, async route => {
        if (route.request().method() === "POST") await route.fulfill({ status: 500, json: { error: { code: "INTERNAL", message: "Try later." } } });
        else await route.fallback();
      });
      const send = thread(first.number).getByRole("button", { name: "Send", exact: true });
      await send.click();
      await pane.getByRole("alert").filter({ hasText: "Try later." }).waitFor();
      expect(await reply(first.number).inputValue()).toBe("Still writing.");
      await page.unroute(`**${path}`);
      await send.click();
      await thread(first.number).getByText("Still writing.", { exact: true }).waitFor();
      await page.reload({ waitUntil: "networkidle" });
      await pane.getByText("1 open", { exact: true }).waitFor();
      expect(await pane.locator('input[aria-label^="Reply to comment"]').count()).toBe(0);
    } finally {
      await context.close();
    }
  }, 90_000);

  it("rechecks comments on an uncertain send and keeps the draft without posting it twice", async ({ web }) => {
    const { api, browser, server, signIn } = web;
    const { doc } = await api<DocResponse>("POST", "/api/docs", { title: "Timeout", content: "Please review." });
    const path = `/api/docs/${doc.ref}/comments`;
    await api("POST", path, { body: "Ready?" });
    const context = await browser.newContext({ viewport: { width: 1280, height: 800 }, serviceWorkers: "block" });
    const release = Promise.withResolvers<void>();
    try {
      const page = await context.newPage();
      await signIn(page);
      await page.goto(`${server.url}/#/d/${doc.ref}`, { waitUntil: "networkidle" });
      const pane = page.locator("#doc-comments");
      const box = pane.getByLabel("New comment");
      await box.fill("My comment.");
      let sent = 0;
      let checked = 0;
      await page.route(url => url.pathname === path, async route => {
        if (route.request().method() === "POST") {
          sent++;
          await release.promise;
          await route.abort().catch(() => undefined);
        } else {
          if (sent) checked++;
          await route.continue();
        }
      });
      // Shorten the actual deadline for this page while the response is held back.
      await page.evaluate(`{
        const timeout = AbortSignal.timeout.bind(AbortSignal);
        AbortSignal.timeout = ms => timeout(ms === 30000 ? 1000 : ms);
      }`);
      await pane.getByRole("button", { name: "Comment", exact: true }).click();
      await pane.getByRole("alert").filter({ hasText: "may have been posted" }).waitFor({ timeout: 10_000 });
      await expect.poll(() => checked).toBeGreaterThan(0);
      expect(await box.inputValue()).toBe("My comment.");
      expect(sent).toBe(1);
    } finally {
      release.resolve();
      await context.close();
    }
  }, 60_000);

  for (const phone of [false, true]) {
    it(`opens the original edit from a comment on ${phone ? "a phone" : "desktop"} and keeps replies intact`, async ({ web }) => {
      const { api, browser, server, signIn, workspace } = web;
      const quote = "Monday.\n\nCheck after lunch.";
      const updated = "Wednesday.\n\nCheck before lunch.";
      const { doc } = await api<DocResponse>("POST", "/api/docs", {
        title: "Release", content: `## Timing\n\nShip on ${quote}\n\nRemove me.`,
      });
      const path = `/api/docs/${doc.ref}`;
      const { comment } = await api<DocCommentResponse>("POST", `${path}/comments`, { quote, body: "Can we reschedule?" });
      const { comment: deleted } = await api<DocCommentResponse>("POST", `${path}/comments`, { quote: "Remove me.", body: "Cut this." });
      const agent = workspace.agent.token;
      await api("GET", `${path}/comments`, undefined, agent);
      await api("POST", `${path}/edits`, { edits: [{ old_text: quote, new_text: updated }] }, agent);
      await api("POST", `${path}/edits`, { edits: [{ old_text: "Remove me.", new_text: "" }] });
      await api("POST", `${path}/edits`, { edits: [{ old_text: "Wednesday", new_text: "Friday" }] });

      const context = await browser.newContext({
        serviceWorkers: "block",
        viewport: phone ? { width: 375, height: 812 } : { width: 1280, height: 800 },
        isMobile: phone,
        hasTouch: phone,
      });
      try {
        const page = await context.newPage();
        const press = (target: Locator) => phone ? target.tap() : target.click();
        await signIn(page);
        let requests = 0;
        await page.route(`**${path}/comments/*/change`, async (route) => {
          requests += 1;
          if (requests === 1) await route.fulfill({ status: 500, json: { error: { code: "INTERNAL", message: "Try again." } } });
          else await route.continue();
        });
        await page.goto(`${server.url}/#/d/${doc.ref}`, { waitUntil: "networkidle" });
        // The count shows once the comments have loaded, and a wide page decides then whether they start open:
        // asking before that and pressing after it would close them again.
        const commentsButton = page.getByRole("button", { name: /^Comments\s*\d/ });
        await commentsButton.waitFor();
        if ((await commentsButton.getAttribute("aria-pressed")) !== "true") await press(commentsButton);
        const thread = page.locator(`#doc-comment-${comment.number}`);
        const toggle = thread.getByRole("button", { name: "The text changed in version 2." });
        await toggle.waitFor();
        expect(requests).toBe(0);
        await press(thread.getByRole("button", { name: "Reply", exact: true }));
        await thread.locator("input").fill("Keep this reply.");
        await press(toggle);
        await press(thread.getByRole("button", { name: "Try again" }));
        await thread.getByText(`After · v2 · @${workspace.agent.handle}`).waitFor();
        expect(await thread.locator("del").allTextContents()).toEqual(["Monday", "after"]);
        expect(await thread.locator("ins").allTextContents()).toEqual(["Wednesday", "before"]);
        expect(await thread.getByText("Before · v1").isVisible()).toBe(true);
        expect(await toggle.getAttribute("aria-expanded")).toBe("true");
        expect(await thread.locator("input").inputValue()).toBe("Keep this reply.");
        await press(toggle);
        await thread.locator("ins").first().waitFor({ state: "detached" });
        await press(toggle);
        await thread.locator("ins").first().waitFor();
        expect(requests).toBe(2);
        const removed = page.locator(`#doc-comment-${deleted.number}`);
        await press(removed.getByRole("button", { name: "The text changed in version 3." }));
        await removed.getByText("This passage was removed.").waitFor();
        expect(await removed.locator("del").textContent()).toBe("Remove me.");
        expect(await page.evaluate("document.documentElement.scrollWidth <= window.innerWidth")).toBe(true);
      } finally {
        await context.close();
      }
    }, 90_000);
  }
});
