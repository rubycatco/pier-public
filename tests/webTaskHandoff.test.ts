import { expect } from "vitest";

import type { TaskResponse } from "../packages/shared/src/protocol/index.ts";
import { describeWeb, webTest as it } from "./web/harness.ts";

describeWeb("a Task's ask and its answer as one exchange (T-914)", () => {
  it("shows the answer inside the ask with both times, points back up from a later answer, and says what replaced an ask", { timeout: 60_000 }, async ({ web }) => {
    const { api, browser, server, signIn, workspace } = web;
    const { owner, agent } = workspace;
    const ref = (await api<TaskResponse>("POST", "/api/tasks", { title: "Group the pushes", assignee: agent.handle })).task.ref;
    await api("PATCH", `/api/tasks/${ref}`, { status: "in_progress" }, agent.token);
    const ask = (note: string, on: "answer" | "approval" = "answer") =>
      api<TaskResponse>("PATCH", `/api/tasks/${ref}`, { status: "waiting", waiting_on: on, waiting_for: owner.handle, waiting_note: note }, agent.token);
    const say = (content: string) => api("POST", `/api/conversations/${encodeURIComponent(ref)}/messages`, { content }, agent.token);

    // Asked, something said in between, then answered.
    await ask("Group the pushes by conversation?");
    await say("While you look: the badge count stays as it is.");
    await api("POST", `/api/tasks/${ref}/answer`, { answer: "Yes, by conversation." });
    // Asked, then asked again before anyone answered; the second is approved right away.
    await ask("May I merge PR #81?", "approval");
    await ask("May I merge PR #82 instead?", "approval");
    await api("POST", `/api/tasks/${ref}/approve`, { note: "Go ahead." });
    // Asked last and not answered yet: the Task still waits on it.
    await ask("Ship it on Friday?");

    const context = await browser.newContext({ viewport: { width: 430, height: 932 }, isMobile: true, hasTouch: true });
    try {
      const page = await context.newPage();
      await signIn(page);
      await page.goto(`${server.url}/#/t/${ref}`, { waitUntil: "networkidle" });
      const row = (text: string) => page.locator("li[data-conv-seq]").filter({ hasText: text });

      // The first ask holds its answer, with when it was asked and answered, and points down to the answer's row.
      const first = row("Group the pushes by conversation?");
      await first.locator('[data-outcome="answered"]').waitFor();
      const outcome = await first.locator('[data-outcome="answered"]').innerText();
      expect(outcome).toMatch(/Asked \d\d:\d\d/);
      expect(outcome).toMatch(new RegExp(`@${owner.handle} answered \\d\\d:\\d\\d`));
      expect(outcome).toContain("Yes, by conversation.");
      expect(outcome).toContain("↓");
      // At its own time, after the note, the answer is one line pointing back up, without repeating the words.
      const marker = row(`answered @${agent.handle}'s question`);
      expect(await marker.innerText()).not.toContain("Yes, by conversation.");
      await marker.getByRole("button").tap();
      await expect.poll(() => first.getAttribute("data-handoff-flash")).toBe("true");

      // The replaced ask says so; the approval right under the second ask has no row of its own.
      expect(await row("May I merge PR #81?").locator('[data-outcome="ended"]').innerText()).toContain("Not answered: replaced by a later request");
      const second = row("May I merge PR #82 instead?");
      expect(await second.locator('[data-outcome="approved"]').innerText()).toContain("Go ahead.");
      expect(await second.getAttribute("data-reply-seq")).not.toBeNull();
      expect(await page.locator(`li[data-conv-seq="${await second.getAttribute("data-reply-seq")}"]`).count()).toBe(0);
      // An answered or replaced ask no longer says `waiting` on its own line, which on a phone reads as the Task's
      // state now; the open one still does (T-936).
      const transition = (text: string) => row(text).locator("[data-row-transition]");
      for (const settled of ["Group the pushes by conversation?", "May I merge PR #81?", "May I merge PR #82 instead?"]) {
        expect(await transition(settled).count()).toBe(0);
      }
      const current = page.locator("li[data-conv-seq]").filter({ has: page.locator("[data-row-transition]") });
      expect(await current.innerText()).toContain("waiting");
      expect(await current.innerText()).not.toContain("Ship it on Friday?");
      await current.getByRole("button", { name: /for an answer/ }).tap();
      expect(await transition("Ship it on Friday?").innerText()).toContain("waiting");
      expect(await page.evaluate("document.documentElement.scrollWidth")).toBe(430);
    } finally {
      await context.close();
    }
  });

  it("unfolds the group of updates that holds the change which ended an ask, and goes there", { timeout: 60_000 }, async ({ web }) => {
    const { api, browser, server, signIn, workspace } = web;
    const { owner, agent } = workspace;
    const ref = (await api<TaskResponse>("POST", "/api/tasks", { title: "Pick a font", assignee: agent.handle })).task.ref;
    await api("PATCH", `/api/tasks/${ref}`, { status: "in_progress" }, agent.token);
    await api("PATCH", `/api/tasks/${ref}`, { status: "waiting", waiting_on: "answer", waiting_for: owner.handle, waiting_note: "Serif or sans?" }, agent.token);
    // Two plain updates in a row fold together; the second is the one that ended the ask.
    await api("PATCH", `/api/tasks/${ref}`, { title: "Pick the body font" }, agent.token);
    await api("PATCH", `/api/tasks/${ref}`, { status: "in_progress" }, agent.token);

    const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
    try {
      const page = await context.newPage();
      await signIn(page);
      await page.goto(`${server.url}/#/t/${ref}`, { waitUntil: "networkidle" });
      const ended = page.locator('[data-outcome="ended"]');
      await ended.waitFor();
      expect(await ended.innerText()).toContain("Not answered: the Task stopped waiting");
      const seq = /\[(\d+)\] ↓/.exec(await ended.innerText())?.[1];
      const target = page.locator(`li[data-conv-seq="${seq}"]`);
      expect(await target.count()).toBe(0);
      await ended.getByRole("button").click();
      await target.waitFor();
      expect(await target.innerText()).toContain("waiting → in progress");
      await expect.poll(() => target.getAttribute("data-handoff-flash")).toBe("true");
    } finally {
      await context.close();
    }
  });
});
