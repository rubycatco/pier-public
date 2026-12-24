import { expect } from "vitest";

import type { DocResponse, TaskResponse } from "../packages/shared/src/protocol/index.ts";
import { describeWeb, webTest as it } from "./web/harness.ts";

describeWeb("A Doc's progress (T-593)", () => {
  it("draws the Tasks labelled outcome=<the Doc> in their order, says what waits on the reader, and lists them all when opened", { timeout: 90_000 }, async ({
    web: { api, browser, server, signIn, workspace },
  }) => {
    const { agent, owner } = workspace;
    const { doc } = await api<DocResponse>("POST", "/api/docs", { title: "The phone route", content: "# The phone route\n\n> Status: still to check on a phone.\n" });
    const make = async (title: string, depends_on: readonly string[] = []) =>
      (await api<TaskResponse>("POST", "/api/tasks", { title, assignee: agent.handle, labels: { outcome: doc.ref }, depends_on })).task.ref;
    const asked = await make("Merge the push fix");
    const chain = [asked];
    for (let each = 1; each < 10; each += 1) chain.push(await make(`Step ${each}`, [chain.at(-1)!]));
    // Asked for an approval seven times: every decision counts, not only the newest few.
    await api("PATCH", `/api/tasks/${asked}`, { status: "in_progress" }, agent.token);
    for (let each = 0; each < 7; each += 1) {
      await api("PATCH", `/api/tasks/${asked}`, { status: "waiting", waiting_on: "approval", waiting_for: owner.handle, waiting_note: `Merge round ${each}?` }, agent.token);
      await api("POST", `/api/tasks/${asked}/approve`, {});
    }
    await api("PATCH", `/api/tasks/${asked}`, { status: "waiting", waiting_on: "answer", waiting_for: owner.handle, waiting_note: "Deploy now? The build is ready." }, agent.token);
    // Not labelled with this Doc: not counted.
    await api("POST", "/api/tasks", { title: "Only reads it", assignee: agent.handle, brief: `Background: ${doc.ref}.` });

    const context = await browser.newContext({ serviceWorkers: "block", viewport: { width: 1280, height: 900 } });
    try {
      const page = await context.newPage();
      await signIn(page);
      await page.goto(`${server.url}/#/d/${doc.ref}`, { waitUntil: "networkidle" });
      const progress = page.locator(`[data-outcome-progress="${doc.ref}"]`);
      await progress.waitFor();
      expect(await progress.locator("[data-outcome-line]").innerText()).toBe("0 of 10 done");
      const stops = progress.locator("[data-route-stop]");
      const shown = () => stops.evaluateAll((all) => all.map((each) => each.getAttribute("data-route-stop")));
      expect(await shown()).toEqual(chain);
      expect(await progress.locator("[data-route-line]").count()).toBe(9);
      // Red once: the dot on the stub, and the question beside its title.
      expect(await progress.locator("[data-you-dot]").count()).toBe(1);
      expect(await stops.first().locator("[data-you-dot]").count()).toBe(1);
      const now = progress.locator(`[data-outcome-now="${asked}"]`);
      expect(await now.innerText()).toContain("Deploy now?");
      expect(await now.innerText()).not.toContain("The build is ready");
      // As wide as the text under it.
      const edges = (selector: string) => page.locator(selector).first().evaluate((element) => { const { left, right } = element.getBoundingClientRect(); return [left, right].map(Math.round); });
      expect(await edges("[data-outcome-progress]")).toEqual(await edges(".doc-prose"));

      await progress.getByRole("button", { name: "Show Tasks" }).click();
      const rows = progress.locator("[data-outcome-task]");
      expect(await rows.evaluateAll((all) => all.map((each) => each.getAttribute("data-outcome-task")))).toEqual(chain);
      expect(await stops.count()).toBe(0);
      expect(await progress.locator("[data-outcome-line]").innerText()).toContain(agent.handle);
      const first = rows.first().getByRole("link").first();
      expect(await first.getAttribute("title")).toContain(`approved by ${owner.handle} (7 decisions)`);
      await progress.getByRole("button", { name: "Hide Tasks" }).click();
      expect(await rows.count()).toBe(0);

      // On a phone the far end folds, in two rows at most, and nothing runs off the page.
      await page.setViewportSize({ width: 390, height: 844 });
      const fold = progress.getByRole("button", { name: /^\+\d later$/ });
      await fold.waitFor();
      expect(await shown()).toEqual(chain.slice(0, chain.length - Number(/\d/.exec(await fold.innerText())![0])));
      expect(await progress.locator("[data-outcome-route]").evaluate((element) => element.clientHeight)).toBeLessThanOrEqual(46);
      expect(await page.locator("html").evaluate((html) => html.scrollWidth - html.clientWidth)).toBeLessThanOrEqual(0);
      await fold.click();
      expect(await rows.count()).toBe(10);
    } finally {
      await context.close();
    }
  });

  it("draws no line between Tasks that need nothing of each other, and only the count once all are done", { timeout: 60_000 }, async ({
    web: { api, browser, server, signIn, workspace },
  }) => {
    const { agent } = workspace;
    const { doc } = await api<DocResponse>("POST", "/api/docs", { title: "Loose ends", content: "# Loose ends\n" });
    const made: string[] = [];
    for (const title of ["Names", "Colors", "Sounds"]) made.push((await api<TaskResponse>("POST", "/api/tasks", { title, assignee: agent.handle, labels: { outcome: doc.ref } })).task.ref);
    const move = async (status: "in_progress" | "done") => {
      for (const ref of made) await api("PATCH", `/api/tasks/${ref}`, { status, ...(status === "done" ? { result: "done" } : {}) }, agent.token);
    };
    const context = await browser.newContext({ serviceWorkers: "block", viewport: { width: 1280, height: 900 } });
    try {
      const page = await context.newPage();
      await signIn(page);
      await page.goto(`${server.url}/#/d/${doc.ref}`, { waitUntil: "networkidle" });
      const progress = page.locator(`[data-outcome-progress="${doc.ref}"]`);
      await progress.waitFor();
      expect(await progress.locator("[data-route-stop]").count()).toBe(3);
      expect(await progress.locator("[data-route-line]").count()).toBe(0);
      expect(await progress.locator("[data-outcome-now]").innerText()).toMatch(/^Next\s+Names/);
      await move("in_progress");
      await expect.poll(() => progress.locator("[data-outcome-now]").innerText()).toMatch(/^Now \(3\)\s/);
      await move("done");
      await expect.poll(() => progress.locator("[data-outcome-line]").innerText()).toBe("3 of 3 done");
      expect(await progress.locator("[data-outcome-route], [data-outcome-now]").count()).toBe(0);
      await progress.getByRole("button", { name: "Show Tasks" }).click();
      expect(await progress.locator("[data-outcome-task]").count()).toBe(3);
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
