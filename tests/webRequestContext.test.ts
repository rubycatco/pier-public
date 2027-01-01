import { expect } from "vitest";

import type { DocResponse, MessageDto, TaskResponse } from "../packages/shared/src/protocol/index.ts";
import { describeWeb, webTest as it } from "./web/harness.ts";

describeWeb("Request context", () => {
  it("shows the full reason and opens its sources independently of the Task and its decision", async ({ web }) => {
    const { api, browser, server, signIn, workspace: { agent, owner } } = web;
    const { doc } = await api<DocResponse>("POST", "/api/docs", {
      title: "CI notifications",
      content: "# Plan\n\n## Options\n\n" + "First option.\n\n".repeat(60) + "## Scope\n\n" + "Only reruns.\n\n".repeat(60),
    });
    const target = `@${agent.handle}`;
    const { message } = await api<{ message: MessageDto }>("POST", `/api/conversations/${encodeURIComponent(target)}/messages`, {
      content: "Should we fix notifications?",
    });
    const { task } = await api<TaskResponse>("POST", "/api/tasks", {
      title: "Evaluate notifications", assignee: agent.handle, from_message: { target, seq: message.conv_seq },
    });
    const path = `/api/tasks/${task.ref}`;
    const pr = "https://github.com/example/pier/pull/42";
    const headline = "Spend two days fixing CI recovery alerts?";
    const cost = "Declining leaves manual checks in place.";
    const section = `${doc.ref} §2`;
    const note = `${headline}\n- Keep existing permissions.\n- ${cost}\n\n${section} · [Review the PR][pr]\n\n[pr]: ${pr}`;
    await api("PATCH", path, { status: "in_progress" }, agent.token);
    await api("PATCH", path, {
      status: "waiting", waiting_on: "approval", waiting_for: owner.handle, waiting_note: note,
    }, agent.token);
    const context = await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, serviceWorkers: "block" });
    const page = await context.newPage();
    try {
      await signIn(page);
      const dm = `${server.url}/#/dm/${agent.handle}`;
      await page.goto(dm);
      const card = page.locator(`[data-projection-waiting="${task.ref}"]`);
      const banner = page.locator(`[data-task-waiting="${task.ref}"]`);
      const row = page.locator(`[data-request-target="${task.ref}"]`);
      const check = async (container: typeof card) => {
        await container.getByText(cost).waitFor();
        expect(await container.locator("b").first().innerText()).toBe(headline);
        // As it was written, the link stands where its address is, and says where it leads.
        expect(await container.getByRole("link", { name: "example/pier#42" }).getAttribute("href")).toBe(pr);
        expect(await container.getByRole("link", { name: section }).getAttribute("href")).toBe(`#/d/${doc.ref}?section=%C2%A72`);
        expect(await page.evaluate("document.documentElement.scrollWidth")).toBe(390);
      };
      await check(card);
      // An approval has nothing to fold here: all of it shows wherever it can be decided (T-2710).
      expect(await card.getByRole("button", { name: /^Show (?:less|full request)$/ }).count()).toBe(0);
      await card.getByRole("link", { name: `Open Task ${task.ref}` }).tap();
      await check(banner);
      await page.goto(`${server.url}/#/activity`);
      await check(row);
      // On a touch screen the first tap shows the section's card (T-556); its Open link goes there.
      await row.getByRole("link", { name: section }).tap();
      const preview = page.locator(`[data-ref-preview="${section}"]`);
      await expect.poll(() => preview.innerText()).toContain("§2 Scope");
      await preview.getByRole("link", { name: "Open" }).tap();
      const heading = page.locator('[data-doc-heading="scope"]');
      await heading.waitFor();
      await expect.poll(async () => (await heading.boundingBox())?.y).toBeLessThan(350);
      expect(await heading.isVisible()).toBe(true);
      await page.goBack();
      await row.getByRole("link", { name: /Open Task/ }).tap();
      await check(banner);
      expect((await api<TaskResponse>("GET", path)).task.status).toBe("waiting");
      await page.goto(dm);
      await card.getByRole("button", { name: "Approve…" }).tap();
      await banner.getByRole("textbox", { name: "Note with the approval" }).waitFor();
      expect((await api<TaskResponse>("GET", path)).task.status).toBe("waiting");
    } finally {
      await context.close();
    }
  }, 45_000);
});
