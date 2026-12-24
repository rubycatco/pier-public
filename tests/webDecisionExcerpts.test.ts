import { expect } from "vitest";

import type { DocResponse, ReadMessagesResponse, SendMessageResponse, TaskResponse } from "../packages/shared/src/protocol/index.ts";
import { describeWeb, webTest as it } from "./web/harness.ts";

describeWeb("Decision excerpts and follow-ups (T-1388)", () => {
  it("reads three sources, asks, sees a live reply and decides without leaving the Board", { timeout: 90_000 }, async ({
    web: { api, browser, server, signIn, workspace: { owner, agent } },
  }) => {
    const makeTask = async (title: string) => {
      const { task } = await api<TaskResponse>("POST", "/api/tasks", { title, assignee: agent.handle });
      await api("PATCH", "/api/tasks/" + task.ref, { status: "in_progress" }, agent.token);
      return task.ref;
    };
    const say = async (ref: string, content: string) => (await api<SendMessageResponse>(
      "POST", `/api/conversations/${ref}/messages`, { content, force: true }, agent.token,
    )).message.conv_seq;
    const read = (ref: string) => api<ReadMessagesResponse>("GET", `/api/conversations/${ref}/messages?limit=50&peek=true`);
    const first = await makeTask("Run the comparison");
    const second = await makeTask("Calculate the dates");
    const one = await say(first, "The run ends on **Friday**. The full log is in the workroom.");
    const two = await say(second, "Allow three days to merge and two more for observation.");
    const { doc } = await api<DocResponse>("POST", "/api/docs", {
      title: "Schedule", content: "## Plan\nUnrelated.\n\n## Deadline\nKeep the [date](https://example.org) even if the change slips.",
    });
    const baseline = (await read(first)).last_read_seq;
    for (const phone of [true, false]) {
      const ref = await makeTask("Pick the cut-off");
      await say(ref, "Before the question.");
      const { task } = await api<TaskResponse>("PATCH", "/api/tasks/" + ref, {
        status: "waiting", waiting_on: phone ? "answer" : "approval", waiting_for: owner.handle,
        waiting_note: [
          "Keep the date?", `> ${first}:${one}\n> ends on Friday`, `> ${second}:${two}\n> Allow…two more for observation`,
          `> ${doc.ref} §2\n> Keep the date`, "Only if checks pass.",
        ].join("\n\n"),
        ...(phone ? { waiting_options: [{ text: "Keep it" }, { text: "Defer" }] } : {}),
      }, agent.token);
      const context = await browser.newContext({
        serviceWorkers: "block", viewport: phone ? { width: 375, height: 812 } : { width: 1440, height: 900 }, isMobile: phone, hasTouch: phone,
      });
      const release = Promise.withResolvers<void>();
      try {
        const page = await context.newPage();
        await signIn(page);
        const reads: string[] = [];
        page.on("request", (req) => {
          const url = new URL(req.url());
          if (url.pathname.endsWith("/messages") && req.method() === "GET") reads.push(url.searchParams.get("peek") ?? "");
        });
        await page.route(`**/api/conversations/${first}/messages?*`, async (route) => {
          await release.promise;
          await route.continue();
        });
        const url = server.url + "/#/board?view=decisions";
        await page.goto(url);
        const card = page.locator(`[data-decision="${ref}"]`);
        const excerpts = card.locator("[data-excerpt]");
        const decide = card.getByRole("button", { name: phone ? "Answer: Keep it" : "Approve", exact: true });
        await excerpts.first().getByText("Checking…").waitFor();
        await decide.waitFor();
        await page.evaluate("document.fonts.ready");
        const before = (await decide.boundingBox())!;
        release.resolve();
        await expect.poll(() => card.getByText("Matches", { exact: true }).count()).toBe(3);
        const after = (await decide.boundingBox())!;
        expect(after.y).toBeCloseTo(before.y, 0);
        expect(after.y + after.height).toBeLessThan(phone ? 812 : 900);
        expect(await excerpts.count()).toBe(3);
        expect(await card.innerText()).toContain("Only if checks pass.");
        expect(await card.innerText()).not.toContain("Before the question.");
        const bounds = await excerpts.evaluateAll((elements) => elements.map((el) => el.getBoundingClientRect().top));
        expect(bounds[0] === bounds[1]).toBe(!phone);
        expect(await excerpts.first().getByRole("link").getAttribute("href")).toContain(first);
        expect(await excerpts.last().getByRole("link").getAttribute("href")).toContain(doc.ref);
        await excerpts.first().getByRole("button", { name: "Show source" }).click();
        await excerpts.first().getByText("The full log", { exact: false }).waitFor();
        await excerpts.first().getByRole("button", { name: "Hide source" }).click();
        await excerpts.last().getByRole("button", { name: "Show source" }).click();
        await excerpts.last().getByText("even if the change slips", { exact: false }).waitFor();
        expect(await excerpts.last().innerText()).not.toContain("Unrelated.");
        await excerpts.last().getByRole("button", { name: "Hide source" }).click();
        const ask = card.getByRole("button", { name: "Ask a follow-up…" });
        const box = card.getByRole("combobox", { name: "Ask a follow-up…" });
        await ask.click();
        await box.fill("What if we miss Friday?");
        await card.getByRole("button", { name: "Not yet" }).click();
        await ask.click();
        expect(await box.inputValue()).toBe("What if we miss Friday?");
        await card.getByRole("button", { name: "Comment" }).click();
        const log = card.getByRole("log", { name: "Follow-ups" });
        await log.getByText("What if we miss Friday?").waitFor();
        const readBeforeReply = (await read(ref)).last_read_seq;
        const buttonY = (await decide.boundingBox())!.y;
        await say(ref, "The date stays. We defer the change.");
        await log.getByText("The date stays. We defer the change.").waitFor();
        expect((await decide.boundingBox())!.y).toBeCloseTo(buttonY, 0);
        expect(page.url()).toBe(url);
        expect((await read(first)).last_read_seq).toBe(baseline);
        expect((await read(ref)).last_read_seq).toBe(readBeforeReply);
        expect(reads.length).toBeGreaterThan(1);
        expect(reads.every((value) => value === "true")).toBe(true);
        const current = async () => (await api<TaskResponse>("GET", "/api/tasks/" + ref)).task;
        expect((await current()).waiting_event_id).toBe(task.waiting_event_id);
        if (phone) await decide.tap();
        else await decide.click();
        await expect.poll(async () => (await current()).status).toBe("in_progress");
      } finally {
        release.resolve();
        await context.close();
      }
    }
  });

  it("opens differing text, flags missing sources, and isolates a replacement request in an open dialog", { timeout: 60_000 }, async ({
    web: { api, browser, server, signIn, workspace: { owner, agent } },
  }) => {
    const { task: { ref } } = await api<TaskResponse>("POST", "/api/tasks", { title: "Confirm the deadline", assignee: agent.handle });
    await api("PATCH", "/api/tasks/" + ref, { status: "in_progress" }, agent.token);
    const say = async (content: string) => (await api<SendMessageResponse>(
      "POST", `/api/conversations/${ref}/messages`, { content, force: true }, agent.token,
    )).message.conv_seq;
    const seq = await say("Keep the original date. We disallow deployment on Friday.");
    const ask = (waiting_note: string) => api<TaskResponse>("PATCH", "/api/tasks/" + ref, {
      status: "waiting", waiting_on: "approval", waiting_for: owner.handle, waiting_note,
    }, agent.token);
    await ask(`Ship?\n\n> ${ref}:${seq}\n> Keep the original date.\n\n> ${ref}:${seq}\n> allow deployment on Friday.\n\n> ${ref}:99999\n> Missing.`);
    await say("Previous discussion.");
    const context = await browser.newContext({ serviceWorkers: "block", viewport: { width: 1280, height: 800 } });
    try {
      const page = await context.newPage();
      await signIn(page);
      await page.goto(server.url + "/#/t/" + ref);
      await page.locator(`[data-all-context="${ref}"]`).first().click();
      const view = page.locator("[data-decision-context]");
      const cards = view.locator("[data-excerpt]");
      await cards.first().getByText("Matches").waitFor();
      await cards.nth(1).getByText("The requester’s wording differs from the source.").waitFor();
      await cards.nth(1).getByText("We disallow deployment on Friday.", { exact: false }).waitFor();
      await cards.last().getByText("Unverified").waitFor();
      const log = view.getByRole("log", { name: "Follow-ups" });
      await log.getByText("Previous discussion.").waitFor();
      await view.getByRole("button", { name: "Ask a follow-up…" }).click();
      const box = view.getByRole("combobox", { name: "Ask a follow-up…" });
      await box.fill("Unsent comment.");
      const { task } = await ask("Use Monday instead?");
      await view.getByText("Use Monday instead?").waitFor();
      expect(await view.innerText()).not.toContain("Previous discussion.");
      expect(await box.count()).toBe(0);
      await view.getByRole("button", { name: "Ask a follow-up…" }).click();
      expect(await box.inputValue()).toBe("Unsent comment.");
      await box.fill("Why Monday?");
      await view.getByRole("button", { name: "Comment" }).click();
      await log.getByText("Why Monday?").waitFor();
      await say("The checks will be done.");
      await log.getByText("The checks will be done.").waitFor();
      expect(await log.innerText()).not.toContain("Previous discussion.");
      expect((await api<TaskResponse>("GET", "/api/tasks/" + ref)).task.waiting_event_id).toBe(task.waiting_event_id);
      // What takes the place of another request sends nothing for 500 ms.
      await page.waitForTimeout(600);
      await view.getByRole("button", { name: "Approve", exact: true }).click();
      await view.getByText("Nothing waits on you here now", { exact: false }).waitFor();
    } finally {
      await context.close();
    }
  });

  it("reopens a long conversation at the latest replies and loads the earlier ones up to this question", { timeout: 60_000 }, async ({
    web: { api, browser, server, signIn, workspace: { owner, agent } },
  }) => {
    const { task: { ref } } = await api<TaskResponse>("POST", "/api/tasks", { title: "Review the report", assignee: agent.handle });
    const say = async (content: string) => api("POST", `/api/conversations/${ref}/messages`, { content, force: true }, agent.token);
    await api("PATCH", "/api/tasks/" + ref, { status: "in_progress" }, agent.token);
    await say("Older unrelated chat.");
    await api("PATCH", "/api/tasks/" + ref, {
      status: "waiting", waiting_on: "answer", waiting_for: owner.handle, waiting_note: "Does this work?",
    }, agent.token);
    for (let n = 1; n <= 53; n++) await say("Update " + n + ".");
    const context = await browser.newContext({ serviceWorkers: "block", viewport: { width: 1280, height: 800 } });
    try {
      const page = await context.newPage();
      await signIn(page);
      await page.goto(server.url + "/#/board?view=decisions");
      const log = page.getByRole("log", { name: "Follow-ups" });
      await log.getByText("Update 53.").waitFor();
      await log.getByRole("button", { name: "Show earlier follow-ups" }).click();
      await log.getByText("Update 1.", { exact: true }).waitFor();
      expect(await log.innerText()).not.toContain("Older unrelated chat.");
      await say("One more note.");
      await log.getByText("One more note.").waitFor();
    } finally {
      await context.close();
    }
  });
});
