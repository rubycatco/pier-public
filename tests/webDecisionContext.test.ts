import { expect } from "vitest";

import type { TaskResponse } from "../packages/shared/src/protocol/index.ts";
import { describeWeb, webTest as it } from "./web/harness.ts";

describeWeb("All context of a request (T-691)", () => {
  it("opens what an approval cites, whole, approves it from the view, and closes on a cited link", { timeout: 60_000 }, async ({ web }) => {
    const { api, browser, server, signIn, workspace } = web;
    const { owner, agent } = workspace;
    const other = (await api<TaskResponse>("POST", "/api/tasks", { title: "Ship the webhook doorbell" })).task.ref;
    const ref = (await api<TaskResponse>("POST", "/api/tasks", { title: "Plan the GitHub App", assignee: agent.handle })).task.ref;
    await api("PATCH", `/api/tasks/${ref}`, { status: "in_progress" }, agent.token);
    const plan = await api<{ message: { conv_seq: number } }>(
      "POST",
      `/api/conversations/${ref}/messages`,
      { content: "The plan: one secret, one endpoint before sign-in, no new table.", force: true },
      agent.token,
    );
    const seq = plan.message.conv_seq;
    await api(
      "PATCH",
      `/api/tasks/${ref}`,
      { status: "waiting", waiting_on: "approval", waiting_for: owner.handle, waiting_note: `Approve the plan? It is \`${ref}:${seq}\`; ${other} follows.` },
      agent.token,
    );

    const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
    try {
      const page = await context.newPage();
      await signIn(page);
      await page.goto(`${server.url}/#/t/${ref}`, { waitUntil: "networkidle" });
      await page.locator(`[data-all-context="${ref}"]`).first().click();
      const view = page.locator(`[data-decision-context="${ref}"]`);
      await view.waitFor();

      // The message named in code, opened with who wrote it; the other Task with its title; the request whole.
      const cited = view.locator(`[data-cited="${ref}:${seq}"]`);
      await cited.getByText("one endpoint before sign-in", { exact: false }).waitFor();
      expect(await cited.innerText()).toContain(agent.handle);
      await view.locator(`[data-cited="${other}"]`).getByText("Ship the webhook doorbell").waitFor();
      expect(await view.locator(`[data-decision-request="${ref}"]`).innerText()).toContain(`${other} follows.`);

      await view.getByRole("button", { name: "With note…" }).click();
      await view.getByRole("textbox", { name: "Note with the approval" }).fill("Go ahead");
      await view.getByRole("button", { name: "Approve", exact: true }).click();
      await expect.poll(async () => (await api<TaskResponse>("GET", `/api/tasks/${ref}`)).task.status).toBe("in_progress");
      await view.getByText("Nothing waits on you here now", { exact: false }).waitFor();

      // What was decided on stays shown; following a cited link closes the view on what it opened.
      await view.locator(`[data-cited="${ref}:${seq}"]`).waitFor();
      await view.locator(`[data-cited="${other}"] a`).first().click();
      await expect.poll(() => view.count()).toBe(0);
      expect(decodeURIComponent(page.url())).toContain(other);
    } finally {
      await context.close();
    }
  });

  it("keeps a long card of questions to under half the window on a wide screen, both parts scrolling, and sends it (T-1210)", { timeout: 60_000 }, async ({ web }) => {
    const { api, browser, server, signIn, workspace } = web;
    const { owner, agent } = workspace;
    const ref = (await api<TaskResponse>("POST", "/api/tasks", { title: "Choose the release plan", assignee: agent.handle })).task.ref;
    await api("PATCH", `/api/tasks/${ref}`, { status: "in_progress" }, agent.token);
    const lines = ["TL;DR: The background the three questions rest on.", ...Array.from({ length: 30 }, (_, n) => `Line ${n + 1} of the background the questions rest on.`)].join("\n\n");
    const note = await api<{ message: { conv_seq: number } }>("POST", `/api/conversations/${ref}/messages`, { content: lines, force: true }, agent.token);
    const seq = note.message.conv_seq;
    const detail = Array.from({ length: 6 }, (_, n) => `- Point ${n + 1}: what this choice changes, in a line of its own.`).join("\n");
    const question = (text: string) => ({ text, detail, options: [{ text: `${text} Yes` }, { text: `${text} No` }] });
    await api(
      "PATCH",
      `/api/tasks/${ref}`,
      {
        status: "waiting",
        waiting_on: "answer",
        waiting_for: owner.handle,
        waiting_note: `Three questions; the background is \`${ref}:${seq}\`.`,
        waiting_questions: [question("Ship Monday?"), question("Tag the runner?"), question("Tell the team?")],
      },
      agent.token,
    );

    const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
    try {
      const page = await context.newPage();
      await signIn(page);
      await page.goto(`${server.url}/#/t/${ref}`, { waitUntil: "networkidle" });
      await page.locator(`[data-all-context="${ref}"]`).first().click();
      const view = page.locator(`[data-decision-context="${ref}"]`);
      await view.locator(`[data-cited="${ref}:${seq}"]`).getByText("Line 30 of the background", { exact: false }).waitFor();
      const dock = view.locator("[data-task-waiting]");
      for (const show of await dock.getByRole("button", { name: "Show details" }).all()) await show.click();
      await dock.getByText("Point 6", { exact: false }).nth(2).waitFor();

      // The answers take under half the window; the request and what it cites keep the rest, and each part scrolls.
      const heights = async (selector: string) =>
        await view.locator(selector).evaluate((element) => ({ client: element.clientHeight, scroll: element.scrollHeight }));
      const answers = await heights("[data-task-waiting]");
      const body = await heights("[data-decision-body]");
      expect(answers.client).toBeLessThanOrEqual(800 * 0.45 + 1);
      expect(answers.scroll).toBeGreaterThan(answers.client);
      expect(body.client).toBeGreaterThan(200);
      expect(body.scroll).toBeGreaterThan(body.client);
      const scrolled = await view.locator("[data-decision-body]").evaluate((element) => {
        element.scrollTo({ top: element.scrollHeight });
        return element.scrollTop + element.clientHeight >= element.scrollHeight - 1;
      });
      expect(scrolled).toBe(true);

      for (const text of ["Ship Monday? Yes", "Tag the runner? No", "Tell the team? Yes"]) await dock.locator(`[data-question-option="${text}"]`).click();
      const send = dock.locator("[data-question-send]");
      await send.scrollIntoViewIfNeeded();
      const box = await send.boundingBox();
      expect(box !== null && box.y + box.height <= 800).toBe(true);
      await send.click();
      await expect.poll(async () => (await api<TaskResponse>("GET", `/api/tasks/${ref}`)).task.status).toBe("in_progress");
    } finally {
      await context.close();
    }
  });
});
