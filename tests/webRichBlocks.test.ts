import { expect } from "vitest";

import type { DocResponse, TaskResponse } from "../packages/shared/src/protocol/index.ts";
import { describeWeb, webTest as it } from "./web/harness.ts";

const DIAGRAM = "```mermaid\nflowchart LR\n  Plan --> Ship\n```";
const VIEW = "```pier-view\nfilter: status=all\ngroup: status\n```";
const HTML = "```html\n<p>A mockup</p>\n```";
/** Six steps side by side, wider than a list row: Pele narrows it to fit and gives it zoom buttons. */
const WIDE = ["```mermaid", "flowchart TD", ...["Draft the plan", "Review the plan", "Build the parts", "Test the parts", "Stage the release", "Ship the release"]
  .map((step, index) => `  Start --> S${index}["${step}"]`), "```"].join("\n");

describeWeb("Diagrams and Task views wherever Markdown is shown (T-1177)", () => {
  it("draws them in the Board's reading area and in messages, and holds them behind a button in Activity", { timeout: 60_000 }, async ({
    web: { api, browser, server, signIn, workspace: { owner, agent, channelName } },
  }) => {
    const { doc } = await api<DocResponse>("POST", "/api/docs", { title: "Plan", content: `# Plan\n\n${DIAGRAM}\n\n${VIEW}\n\n${HTML}\n` });
    const { task } = await api<TaskResponse>("POST", "/api/tasks", { title: "Approve the plan", assignee: agent.handle });
    await api("PATCH", `/api/tasks/${task.ref}`, { status: "in_progress" }, agent.token);
    await api("PATCH", `/api/tasks/${task.ref}`, {
      status: "waiting", waiting_on: "answer", waiting_for: owner.handle, waiting_note: `Is ${doc.ref} right?\n\n${DIAGRAM}`,
    }, agent.token);
    await api("POST", `/api/conversations/${encodeURIComponent(`#${channelName}`)}/messages`, { content: `In a message:\n\n${DIAGRAM}\n\n${VIEW}\n\n${HTML}` });

    const context = await browser.newContext({ serviceWorkers: "block", viewport: { width: 1280, height: 900 } });
    try {
      const page = await context.newPage();
      await signIn(page);

      // The reading area draws the Doc it cites as the Doc's page does, html block included, and the request's own diagram.
      await page.goto(`${server.url}/#/board`);
      await page.locator(`[data-task-card="${task.ref}"]`).click();
      const material = page.locator(".decision-material");
      await material.locator('.diagram-frame[data-drawn="true"]').waitFor();
      await material.locator("[data-task-view-block] [data-task-card]").filter({ hasText: "Approve the plan" }).waitFor();
      await material.locator("[data-html-block] iframe").waitFor();
      await page.locator('.decision-answer .diagram-frame[data-drawn="true"]').waitFor();

      // A message draws the diagram and the view; an html block is a Doc's alone, so it stays code.
      await page.goto(`${server.url}/#/c/${channelName}`);
      const message = page.locator("[data-message-scroller]");
      await message.locator('.diagram-frame[data-drawn="true"]').waitFor();
      // It runs scripts, so it must have no origin: with `allow-same-origin` it would be part of this page (DESIGN.md §6 rule 5).
      expect(await message.locator('.diagram-frame[data-drawn="true"] iframe').getAttribute("sandbox"), "the diagram's sandbox").toBe("allow-scripts");
      await message.locator("[data-task-view-block] [data-task-card]").filter({ hasText: "Approve the plan" }).waitFor();
      await message.locator("pre code").getByText("<p>A mockup</p>").waitFor();
      expect(await message.locator("[data-html-block]").count()).toBe(0);

      // A list of requests loads no frame until asked, and never shows the diagram's source instead.
      await page.goto(`${server.url}/#/activity`);
      const row = page.getByRole("region", { name: "Waiting on you" }).locator(`[data-request-target="${task.ref}"]`);
      const show = row.getByRole("button", { name: "Show diagram" });
      await show.waitFor();
      expect(await row.locator(".diagram, pre").count()).toBe(0);
      await show.click();
      await row.locator('.diagram-frame[data-drawn="true"]').waitFor();
    } finally {
      await context.close();
    }
  });

  it("keeps a block opened in a list row above the row's link, so its own controls work there (T-1177:12)", { timeout: 60_000 }, async ({
    web: { api, browser, server, signIn, workspace: { owner, agent } },
  }) => {
    const { doc } = await api<DocResponse>("POST", "/api/docs", { title: "Order", content: "# Order" });
    const { task } = await api<TaskResponse>("POST", "/api/tasks", {
      title: "Choose the order", assignee: agent.handle, labels: { outcome: doc.ref },
    });
    await api("PATCH", `/api/tasks/${task.ref}`, { status: "in_progress" }, agent.token);
    // With options to pick, a card in a single Doc's list shows the whole request, blocks included.
    await api("PATCH", `/api/tasks/${task.ref}`, {
      status: "waiting", waiting_on: "answer", waiting_for: owner.handle, waiting_note: `Which order?\n\n${WIDE}\n\n${VIEW}`,
      waiting_options: [{ text: "As drawn" }, { text: "Another" }],
    }, agent.token);

    // On a desk an Activity row is narrower than the diagram; on a phone a Board card is too (a desk's card fits it whole).
    const open = async (phone: boolean) => {
      const context = await browser.newContext({
        serviceWorkers: "block", ...(phone ? { viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true } : { viewport: { width: 1280, height: 900 } }),
      });
      const page = await context.newPage();
      await signIn(page);
      const stays = async (hash: string): Promise<void> => {
        await page.waitForTimeout(400);
        expect(new URL(page.url()).hash).toBe(hash);
      };
      return { context, page, stays };
    };

    // An Activity row: the diagram's own zoom, inside its frame, zooms instead of opening the Task.
    const desk = await open(false);
    try {
      const { page, stays } = desk;
      await page.goto(`${server.url}/#/activity`);
      const row = page.getByRole("region", { name: "Waiting on you" }).locator(`[data-request-target="${task.ref}"]`);
      await row.getByRole("button", { name: "Show diagram" }).click();
      await row.locator('.diagram-frame[data-drawn="true"]').waitFor();
      await row.frameLocator(".diagram-frame iframe").getByRole("button", { name: "Zoom in" }).click();
      await stays("#/activity");
    } finally {
      await desk.context.close();
    }

    // By work opens the request in Decisions. A single Doc still has cards with an overlaid Task link.
    const phone = await open(true);
    try {
      const { page, stays } = phone;
      await page.goto(`${server.url}/#/board?by=work`);
      const title = page.locator(`[data-task-card="${task.ref}"]`).first();
      await title.click();
      const note = page.locator(`[data-decision="${task.ref}"] .decision-note`);
      await note.locator("[data-task-view-block] [data-task-card]").first().waitFor();
      await note.locator('.diagram-frame[data-drawn="true"]').waitFor();
      await note.frameLocator(".diagram-frame iframe").getByRole("button", { name: "Zoom in" }).click();
      await stays("#/board?view=decisions&by=work");
      await page.getByRole("link", { name: "Back to Overview" }).click();
      await page.waitForURL("**/#/board?by=work");

      const list = `#/board?outcome=${doc.ref}`;
      await page.goto(`${server.url}/${list}`);
      // The card around its title link: the first one, before the view inside it shows the same Task again.
      const card = title.locator("xpath=ancestor::li[1]");
      await card.getByRole("button", { name: "Show Task view" }).click();
      const view = card.locator("[data-task-view-block]");
      await view.locator("[data-task-card]").first().waitFor();
      await view.getByRole("button", { name: "Source", exact: true }).click();
      await view.locator("pre code").getByText("group: status").waitFor();
      await stays(list);
      await card.getByRole("button", { name: "Show diagram" }).click();
      await card.locator('.diagram-frame[data-drawn="true"]').waitFor();
      await card.frameLocator(".diagram-frame iframe").getByRole("button", { name: "Zoom in" }).click();
      await stays(list);
    } finally {
      await phone.context.close();
    }
  });
});
