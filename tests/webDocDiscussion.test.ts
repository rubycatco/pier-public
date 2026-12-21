import { expect } from "vitest";

import type { DocCommentResponse, DocResponse, ReadMessagesResponse } from "../packages/shared/src/protocol/index.ts";
import { describeWeb, webTest as it } from "./web/harness.ts";

describeWeb("Doc comments and discussion", () => {
  it("keeps a review under Comments, links its resolved reply, and returns to the Doc on a phone", async ({ web }) => {
    const { api, browser, signIn, server, workspace } = web;
    const { doc } = await api<DocResponse>("POST", "/api/docs", { title: "Release notes", content: "Ship on Monday." });
    const path = `/api/docs/${doc.ref}/comments`;
    const { comment } = await api<DocCommentResponse>("POST", path, { quote: "Monday", body: "Which Monday?" });
    const { comment: reply } = await api<DocCommentResponse>("POST", path, { reply_to: comment.number, body: "Next week." }, workspace.agent.token);
    await api("PATCH", `${path}/${comment.number}`, { resolved: true });
    const discussion = `#/t/${doc.ref}`;
    const context = await browser.newContext({ viewport: { width: 375, height: 812 }, isMobile: true, hasTouch: true });
    try {
      const page = await context.newPage();
      await signIn(page);
      await page.goto(`${server.url}/#/d/${doc.ref}`, { waitUntil: "networkidle" });
      const header = page.locator("[data-doc-toolbar]");
      await header.getByRole("button", { name: /^Comments/ }).waitFor();
      const chat = header.locator(`a[href="${discussion}"]`);
      expect(await chat.count()).toBe(0);
      const depth = await page.evaluate("history.length");
      await header.getByRole("button", { name: "More actions for " + doc.ref }).tap();
      await page.getByRole("menuitem", { name: "Start discussion" }).tap();
      const view = page.getByRole("link", { name: "View Doc" });
      await view.waitFor();
      expect(await page.evaluate("location.hash")).toBe(discussion);
      const link = page.getByRole("link", { name: `View comment [${reply.number}]` });
      await link.waitFor();
      expect(await page.locator("main").innerText()).not.toContain("pier doc show");
      await link.tap();
      await page.locator(`#doc-comment-${reply.number}`).getByText("Next week.").waitFor();
      expect(await page.evaluate("location.hash")).toBe(`#/d/${doc.ref}?comment=${reply.number}`);
      await page.getByRole("link", { name: "Back to discussion" }).tap();
      await view.tap();
      await header.waitFor();
      expect(await page.evaluate("history.length")).toBe(Number(depth) + 2);
      await api("POST", `/api/conversations/${doc.ref}/messages`, {
        content: `@${workspace.owner.handle} Is the release ready?`, force: true,
      }, workspace.agent.token);
      await chat.locator('[aria-label="1 unread, you are mentioned"]').waitFor();
      expect(await page.evaluate("document.documentElement.scrollWidth")).toBeLessThanOrEqual(375);
      await chat.tap();
      await page.getByText("Is the release ready?", { exact: false }).first().waitFor();
      await page.getByRole("link", { name: "Back to Doc" }).tap();
      await chat.waitFor();
      await expect.poll(() => chat.locator("[aria-label*=unread]").count()).toBe(0);
      expect(await page.evaluate("history.length")).toBe(Number(depth) + 1);
    } finally {
      await context.close();
    }
  }, 45_000);

  it("opens an old message link and removes only the generated footer, including when the chat quotes it", async ({ web }) => {
    const { api, browser, signIn, server, workspace } = web;
    const { doc } = await api<DocResponse>("POST", "/api/docs", { title: "Feedback", content: "First draft." });
    const messages = `/api/conversations/${doc.ref}/messages`;
    const footer = `pier doc show ${doc.ref} shows them with the text. Answer with pier doc comment ${doc.ref} --reply <number> "...".`;
    const body = ["> " + footer, "", "```", footer, "```", "", footer].join("\n");
    await api("POST", `/api/docs/${doc.ref}/comments`, { body }, workspace.agent.token);
    const review = (await api<ReadMessagesResponse>("GET", messages + "?peek=true")).messages.at(-1)!;
    await api("POST", messages, { content: review.content });
    const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
    try {
      const page = await context.newPage();
      await signIn(page);
      await page.goto(`${server.url}/#/t/${doc.ref}?m=${review.conv_seq}`);
      const original = page.locator(`[data-conv-seq="${review.conv_seq}"]`);
      await original.getByRole("link", { name: /View comment/ }).waitFor();
      await original.locator("blockquote").waitFor();
      await original.locator("pre").waitFor();
      expect((await original.innerText()).split("pier doc show")).toHaveLength(4);
      const pasted = page.locator(`[data-conv-seq="${review.conv_seq + 1}"]`);
      expect((await pasted.innerText()).split("pier doc show")).toHaveLength(5);
      expect(await pasted.getByRole("link", { name: /View comment/ }).count()).toBe(0);
      await page.getByRole("link", { name: "View Doc" }).click();
      await page.locator("[data-doc-toolbar]").getByRole("link", { name: "Discussion", exact: true }).waitFor();
      await page.getByRole("link", { name: "Back to discussion" }).click();
      await original.waitFor();
      expect(await page.evaluate("location.hash")).toBe(`#/t/${doc.ref}?m=${review.conv_seq}`);
    } finally {
      await context.close();
    }
  }, 45_000);
});
