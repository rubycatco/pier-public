import { expect } from "vitest";

import type { DocResponse, TaskResponse } from "../packages/shared/src/protocol/index.ts";
import { describeWeb, webTest as it } from "./web/harness.ts";

describeWeb("A Doc's progress (T-593)", () => {
  it("lists the Tasks labelled outcome=<the Doc>, what waits on the reader first, folds past eight, and counts every decision", { timeout: 90_000 }, async ({
    web: { api, browser, server, signIn, workspace },
  }) => {
    const { agent, owner } = workspace;
    const { doc } = await api<DocResponse>("POST", "/api/docs", { title: "The phone route", content: "# The phone route\n\n> Status: still to check on a phone.\n" });
    const make = async (title: string) =>
      (await api<TaskResponse>("POST", "/api/tasks", { title, assignee: agent.handle, labels: { outcome: doc.ref } })).task.ref;
    const refs: string[] = [];
    for (let each = 0; each < 8; each += 1) refs.push(await make(`Piece ${each}`));
    // Asked for an approval seven times: every decision counts, not only the newest few.
    const asked = await make("Merge the push fix");
    await api("PATCH", `/api/tasks/${asked}`, { status: "in_progress" }, agent.token);
    for (let each = 0; each < 7; each += 1) {
      await api("PATCH", `/api/tasks/${asked}`, { status: "waiting", waiting_on: "approval", waiting_for: owner.handle, waiting_note: `Merge round ${each}?` }, agent.token);
      await api("POST", `/api/tasks/${asked}/approve`, {});
    }
    await api("PATCH", `/api/tasks/${asked}`, { status: "waiting", waiting_on: "answer", waiting_for: owner.handle, waiting_note: "Deploy now?" }, agent.token);
    // Not labelled with this Doc: not counted.
    await api("POST", "/api/tasks", { title: "Only reads it", assignee: agent.handle, brief: `Background: ${doc.ref}.` });

    const context = await browser.newContext({ serviceWorkers: "block", viewport: { width: 1280, height: 900 } });
    try {
      const page = await context.newPage();
      await signIn(page);
      await page.goto(`${server.url}/#/d/${doc.ref}`, { waitUntil: "networkidle" });
      const progress = page.locator(`[data-outcome-progress="${doc.ref}"]`);
      await progress.waitFor();
      expect(await progress.locator("[data-outcome-line]").innerText()).toBe("9 Tasks: 1 waiting, 8 todo · 1 waits on you");
      const rows = progress.locator("[data-outcome-task]");
      expect(await rows.count()).toBe(8);
      const first = rows.first();
      expect(await first.getAttribute("data-outcome-task")).toBe(asked);
      expect(await first.innerText()).toContain("waits on you for an answer");
      expect(await first.innerText()).toContain(`approved by ${owner.handle} (7 decisions)`);
      await progress.getByRole("button", { name: "Show all 9" }).click();
      expect(await rows.count()).toBe(9);
      // The Map is another view of the same visit: it replaces the entry, as the header's Map does.
      const entries = await page.evaluate("history.length");
      await progress.getByRole("link", { name: "Map", exact: true }).click();
      await page.waitForURL(`**/#/d/${doc.ref}?v=links`);
      expect(await page.evaluate("history.length")).toBe(entries);
    } finally {
      await context.close();
    }
  });

  it("shows a Task's Doc on its page as a link, and takes the Task out of the Doc's progress when it is removed there (T-898)", { timeout: 90_000 }, async ({
    web: { api, browser, server, signIn, workspace },
  }) => {
    const { agent } = workspace;
    const { doc } = await api<DocResponse>("POST", "/api/docs", { title: "The label route", content: "# The label route\n" });
    const { doc: other } = await api<DocResponse>("POST", "/api/docs", { title: "Another route", content: "# Another route\n" });
    const { task } = await api<TaskResponse>("POST", "/api/tasks", { title: "Wrongly filed", assignee: agent.handle, labels: { outcome: doc.ref, topic: "ios" } });

    const context = await browser.newContext({ serviceWorkers: "block", viewport: { width: 1280, height: 900 } });
    try {
      const page = await context.newPage();
      await signIn(page);
      await page.goto(`${server.url}/#/t/${task.ref}`, { waitUntil: "networkidle" });
      const labels = page.locator(`[data-task-labels="${task.ref}"]`);
      const link = labels.getByRole("link", { name: doc.ref, exact: true });
      await link.waitFor();
      expect(await link.getAttribute("href")).toBe(`#/d/${doc.ref}`);
      await expect.poll(() => link.getAttribute("title")).toBe(`${doc.ref} The label route`);
      expect(await labels.innerText()).toContain("topic=ios");

      // Moved to another Doc by its number, then taken out of any.
      await labels.getByRole("button", { name: "Labels", exact: true }).click();
      const field = page.getByRole("combobox", { name: "Another Doc this Task is part of" });
      await field.fill(other.ref);
      await page.getByRole("option", { name: `${other.ref} Another route` }).click();
      expect(await field.inputValue()).toBe(`${other.ref} Another route`);
      await page.getByRole("button", { name: "Move", exact: true }).click();
      await labels.getByRole("link", { name: other.ref, exact: true }).waitFor();
      await page.getByRole("button", { name: "Remove", exact: true }).click();
      await expect.poll(() => labels.getByRole("link").count()).toBe(0);

      await page.reload({ waitUntil: "networkidle" });
      await labels.waitFor();
      expect(await labels.getByRole("link").count()).toBe(0);
      expect(await labels.innerText()).toContain("topic=ios");
      expect((await api<TaskResponse>("GET", `/api/tasks/${task.ref}`)).task.labels).toEqual({ topic: "ios" });

      await page.goto(`${server.url}/#/d/${other.ref}`, { waitUntil: "networkidle" });
      await page.getByRole("heading", { name: "Another route" }).first().waitFor();
      expect(await page.locator(`[data-outcome-progress="${other.ref}"]`).count()).toBe(0);
    } finally {
      await context.close();
    }
  });
});
