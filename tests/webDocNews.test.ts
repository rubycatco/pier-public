/**
 * A Doc's page while an agent works on what its reader asked for there (T-2149), through the real server: beside the comment
 * how far it has got, under the text who is editing it and what they changed, and under the answer what was changed for it.
 */

import type { Page } from "playwright";
import { expect } from "vitest";

import * as schema from "../packages/server/src/db/schema.ts";
import { createActor } from "../packages/server/src/db/testing.ts";
import { appendMessage } from "../packages/server/src/messages/appendMessage.ts";
import type { DocCommentResponse, DocResponse, ReadMessagesResponse } from "../packages/shared/src/protocol/index.ts";
import { messagesOf, workIn } from "./web/agentAtWork.ts";
import { startWriting } from "./web/docWriting.ts";
import { describeWeb, webTest as it } from "./web/harness.ts";
import type { WebStack } from "./web/stack.ts";

const DESKTOP = { viewport: { width: 1280, height: 800 } } as const;
const PHONE = { viewport: { width: 375, height: 812 }, isMobile: true, hasTouch: true } as const;

const paragraphs = Array.from({ length: 5 }, (_, index) => `Quiet paragraph ${index + 1}.`).join("\n\n");
const plan = `${["Timing", "Checks", "People", "Rollback"].map((name) => `## ${name}\n\n${name} is on Monday.\n\n${paragraphs}`).join("\n\n")}\n`;

const newDoc = async ({ api }: WebStack, title: string) => (await api<DocResponse>("POST", "/api/docs", { title, content: plan })).doc;
const commentOn = async ({ api }: WebStack, ref: string, body: string, more: object = {}) =>
  (await api<DocCommentResponse>("POST", `/api/docs/${ref}/comments`, { body, ...more })).comment.number;

/** Opens the Doc; `runsChanged` says to the page what the server says when a Run starts, which here is only written down. */
async function openDoc(web: WebStack, page: Page, ref: string) {
  let runsChanged: (() => void) | undefined;
  await page.routeWebSocket("**/ws/web", (ws) => {
    ws.connectToServer();
    runsChanged = () => ws.send(JSON.stringify({ type: "run:status" }));
  });
  await web.signIn(page);
  await page.goto(`${web.server.url}/#/d/${ref}`);
  // What was changed is counted from the version it opened with.
  await page.getByText("Rollback is on Monday.").waitFor();
  return {
    toggleComments: page.locator('button[aria-controls="doc-comments"]'),
    news: page.locator("[data-doc-news]"),
    comment: (number: number) => page.locator(`#doc-comment-${number}`),
    runsChanged: () => runsChanged!(),
  };
}

/** The Run was given the comment just published. */
async function given({ api, database: { db }, workspace }: WebStack, ref: string, runId: string) {
  const message = (await api<ReadMessagesResponse>("GET", `${messagesOf(ref)}?peek=true`)).messages.at(-1)!;
  const [trace] = await db.insert(schema.wakeTraces)
    .values({ at: new Date(), step: "delivered", reason: "mention", agentId: workspace.agentId, conversationId: message.conversation_id, runId, deliverySeq: 1 })
    .returning({ id: schema.wakeTraces.id });
  await db.insert(schema.wakeTraceSources).values({ traceId: trace!.id, messageId: message.id });
}

describeWeb("A Doc's page while an agent works on it", () => {
  it("shows that the comment arrived, who edits, what they changed and for which answer, and leaves what is read in place", async ({ web }) => {
    const { handle } = web.workspace.agent;
    const doc = await newDoc(web, "Release plan");
    const agent = await workIn(web, doc.conversation_id);
    const context = await web.browser.newContext({ ...DESKTOP, serviceWorkers: "block" });
    try {
      const page = await context.newPage();
      const { news, comment, toggleComments, runsChanged } = await openDoc(web, page, doc.ref);
      await toggleComments.click();
      const reading = page.getByRole("heading", { name: "People" });
      await reading.evaluate((element) => element.scrollIntoView({ block: "center" }));
      const place = async () => Math.round((await reading.boundingBox())!.y);
      const before = await place();

      const asked = await commentOn(web, doc.ref, `@${handle} Move everything to Friday.`);
      const avatar = comment(asked).locator(`[data-receipt-avatar="${handle}"]`);
      const state = () => avatar.getAttribute("data-receipt-state");
      await expect.poll(state).toBe("pending");
      await given(web, doc.ref, agent.runId);
      await agent.read(doc.ref);
      await agent.comments(doc.ref);
      runsChanged();
      await expect.poll(state).toBe("thinking");
      expect(await news.count()).toBe(0);

      // Two saves in a row are compared from before the first.
      await agent.change(doc.ref, "Timing is on Monday.", "Timing is on Friday.");
      await expect.poll(() => news.textContent()).toContain(`@${handle} is editing·v1 → v2 · 1 change`);
      await agent.change(doc.ref, "Checks is on Monday.", "Checks is on Friday.");
      await expect.poll(() => news.textContent()).toContain(`@${handle} is editing·v1 → v3 · 2 changes`);
      expect(await place()).toBe(before);

      // The answer has the change, the next one does not have it again.
      const first = await agent.answer(doc.ref, asked, "Moved the first two.");
      const second = await agent.answer(doc.ref, asked, "The rest stays.");
      await comment(second.number).or(comment(asked).getByText("The rest stays.")).first().waitFor();
      const lines = comment(asked).locator("[data-doc-change-lines]");
      await expect.poll(() => lines.allTextContents()).toEqual([expect.stringContaining("v1 → v3")]);
      expect(first.number).toBeLessThan(second.number);
      await expect.poll(() => news.textContent()).toBe(`@${handle} changedv1 → v3 · 2 changes`);
      expect(await place()).toBe(before);

      // Compared, it is no longer news.
      await news.getByRole("button", { name: "v1 → v3" }).click();
      await expect.poll(() => page.locator("[data-doc-article] ins").allTextContents()).toEqual(["Friday", "Friday"]);
      await expect.poll(() => news.count()).toBe(0);

      // Back in the text: what comes next is compared with what was seen. Dismissed, it still says who is at it.
      await page.getByRole("button", { name: "Text", exact: true }).click();
      await agent.change(doc.ref, "People is on Monday.", "People is on Friday.");
      await expect.poll(() => news.textContent()).toContain("v3 → v4 · 1 change");
      await news.getByRole("button", { name: "Dismiss" }).click();
      await expect.poll(() => news.locator("button").count()).toBe(0);
      expect(await news.textContent()).toContain(`@${handle} is editing`);

      // Who writes in it is told who else does, and nothing to leave the text for.
      await startWriting(page);
      await page.locator("[data-save-bar]").waitFor();
      await agent.change(doc.ref, "Rollback is on Monday.", "Rollback is on Friday.");
      await page.locator("[data-doc-article]").getByText("Rollback is on Friday.").waitFor();
      expect(await news.count()).toBe(1);
      expect(await news.textContent()).toBe(`@${handle} is editing`);
    } finally {
      await context.close();
    }
  }, 90_000);

  it("on a phone names everyone who changed it, keeps who has not answered, and says when several were sent together", async ({ web }) => {
    const { api, database, workspace } = web;
    const { handle } = workspace.agent;
    const other = await database.db.transaction((tx) => createActor(tx, "agent"));
    const doc = await newDoc(web, "Shared plan");
    const agent = await workIn(web, doc.conversation_id);
    const alone = await commentOn(web, doc.ref, "Nobody is asked here.");
    const asked = await commentOn(web, doc.ref, `@${handle} @${other.handle} Is Monday right?`, { draft: true });
    await commentOn(web, doc.ref, "And the title?", { draft: true });
    await api("POST", `/api/docs/${doc.ref}/review`);
    const context = await web.browser.newContext({ ...PHONE, serviceWorkers: "block" });
    try {
      const page = await context.newPage();
      const { news, comment, toggleComments } = await openDoc(web, page, doc.ref);
      await agent.comments(doc.ref);
      await agent.change(doc.ref, "Timing is on Monday.", "Timing is on Friday.");
      await agent.answer(doc.ref, asked, "Friday.");
      await api("POST", `/api/docs/${doc.ref}/edits`, { edits: [{ old_text: "Checks is on Monday.", new_text: "Checks is on Sunday." }] });
      await expect.poll(() => news.textContent()).toBe(`@${handle} and you changedv1 → v3 · 2 changes`);
      const box = (await news.boundingBox())!;
      expect(box.y + box.height).toBeLessThanOrEqual(PHONE.viewport.height);
      expect(await page.evaluate("document.documentElement.scrollWidth <= window.innerWidth")).toBe(true);

      await toggleComments.tap();
      // The one who answered is done, the other has yet to get it.
      const receipts = comment(asked).locator("[data-message-receipts]");
      await receipts.waitFor();
      expect(await receipts.locator("[data-receipt-avatar]").evaluateAll((all) => all.map((each) => each.getAttribute("data-receipt-avatar")))).toEqual([other.handle]);
      expect(await receipts.textContent()).toContain("2 comments sent together");
      expect(await comment(alone).locator("[data-message-receipts]").count()).toBe(0);

      // The bar with an unsent comment stands above the line, not under it.
      await page.getByLabel("New comment").fill("Later.");
      await page.getByRole("button", { name: "Hide comments" }).tap();
      await page.locator("[data-doc-unsent-comment]").getByRole("button", { name: "Discard" }).tap();
      await page.getByRole("button", { name: "Discard text?" }).tap();
      expect(await news.count()).toBe(1);
    } finally {
      await context.close();
    }
  }, 90_000);

  it("keeps the changes as news until a comparison that holds all of them is drawn", async ({ web }) => {
    const doc = await newDoc(web, "Compared plan");
    const agent = await workIn(web, doc.conversation_id);
    const context = await web.browser.newContext({ ...DESKTOP, serviceWorkers: "block" });
    try {
      const page = await context.newPage();
      const { news } = await openDoc(web, page, doc.ref);
      const all = news.getByRole("button", { name: "v1 → v3" });
      const changes = page.locator("[data-doc-changes]");
      let failing = true;
      await page.route((url) => url.pathname === `/api/docs/${doc.ref}` && url.searchParams.get("version") === "1", (route) =>
        failing ? route.fulfill({ status: 500, json: { error: { code: "INTERNAL", message: "Try later." } } }) : route.continue());
      await agent.change(doc.ref, "Timing is on Monday.", "Timing is on Friday.");
      await agent.change(doc.ref, "Checks is on Monday.", "Checks is on Friday.");
      await all.waitFor();

      // The page's own Changes start at the version before: half of it. Then all of it, which cannot be read.
      await page.getByRole("button", { name: "Changes", exact: true }).click();
      await changes.getByText("1 change", { exact: true }).waitFor();
      expect(await all.count()).toBe(1);
      await all.click();
      await changes.getByText("Could not load v1: Try later.").waitFor();
      expect(await all.count()).toBe(1);

      failing = false;
      await changes.getByRole("button", { name: "Try again" }).click();
      await changes.getByText("2 changes", { exact: true }).waitFor();
      await expect.poll(() => news.locator("button").count()).toBe(0);
      // What comes while it is open is drawn in it.
      await agent.change(doc.ref, "People is on Monday.", "People is on Friday.");
      await changes.getByText("3 changes", { exact: true }).waitFor();
      await expect.poll(() => news.locator("button").count()).toBe(0);
    } finally {
      await context.close();
    }
  }, 90_000);

  it("reads as far back as the threads on screen go", async ({ web }) => {
    const { handle } = web.workspace.agent;
    const other = await web.database.db.transaction((tx) => createActor(tx, "agent"));
    const doc = await newDoc(web, "Old plan");
    const agent = await workIn(web, doc.conversation_id);
    // More than one page of the conversation, not over the API: that took half of this test's time.
    const talk = () => web.database.db.transaction(async (tx) => {
      for (let note = 1; note <= 51; note++) {
        await appendMessage(tx, {
          conversationId: doc.conversation_id, senderId: web.workspace.owner.id, kind: "chat", content: `Note ${note}`, countsUnread: true, breaksFreshness: true,
        });
      }
    });
    const settled = await commentOn(web, doc.ref, `@${handle} Move the timing.`);
    await agent.comments(doc.ref);
    await agent.change(doc.ref, "Timing is on Monday.", "Timing is on Friday.");
    await agent.answer(doc.ref, settled, "Moved the timing.");
    await web.api("PATCH", `/api/docs/${doc.ref}/comments/${settled}`, { resolved: true });
    await talk();
    const asked = await commentOn(web, doc.ref, `@${handle} @${other.handle} And the checks?`);
    await agent.comments(doc.ref);
    await agent.change(doc.ref, "Checks is on Monday.", "Checks is on Friday.");
    await agent.answer(doc.ref, asked, "Moved the checks.");
    await talk();
    const context = await web.browser.newContext({ ...DESKTOP, serviceWorkers: "block" });
    try {
      const page = await context.newPage();
      let earlierPages = 0;
      page.on("request", (request) => {
        const url = new URL(request.url());
        if (url.pathname.endsWith("/messages") && url.searchParams.has("before")) earlierPages++;
      });
      const { comment } = await openDoc(web, page, doc.ref);
      await expect.poll(() => comment(asked).locator("[data-doc-change-lines]").allTextContents()).toEqual([expect.stringContaining("v2 → v3")]);
      expect(await comment(asked).locator(`[data-receipt-avatar="${other.handle}"]`).count()).toBe(1);
      expect(await comment(asked).locator(`[data-receipt-avatar="${handle}"]`).count()).toBe(0);
      // Not for the resolved thread, before it is on screen.
      await page.waitForTimeout(300);
      expect(earlierPages).toBe(1);
      await page.getByRole("button", { name: "Show 1 resolved" }).click();
      await expect.poll(() => comment(settled).locator("[data-doc-change-lines]").allTextContents()).toEqual([expect.stringContaining("v1 → v2")]);
      expect(earlierPages).toBe(2);
    } finally {
      await context.close();
    }
  }, 90_000);
});
