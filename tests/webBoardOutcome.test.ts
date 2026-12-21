import { expect } from "vitest";

import type { DocResponse, TaskResponse } from "../packages/shared/src/protocol/index.ts";
import { describeWeb, webTest as it } from "./web/harness.ts";

describeWeb("The Board shows one Doc's work (T-593)", () => {
  it("shows all of it, closed Tasks past the newest thirty and those other filters hide, and goes back to all work", { timeout: 120_000 }, async ({
    web: { api, browser, server, signIn, workspace },
  }) => {
    const { agent } = workspace;
    const { doc } = await api<DocResponse>("POST", "/api/docs", { title: "The phone route", content: "# The phone route\n" });
    const finish = async (ref: string) => {
      await api("PATCH", `/api/tasks/${ref}`, { status: "in_progress" }, agent.token);
      await api("PATCH", `/api/tasks/${ref}`, { status: "done", result: "done" }, agent.token);
    };
    const { task: early } = await api<TaskResponse>("POST", "/api/tasks", { title: "Finished early", assignee: agent.handle, labels: { outcome: doc.ref } });
    await finish(early.ref);
    // Thirty-one Tasks closed since: the Board's own Closed list no longer reaches the early one.
    for (let each = 0; each < 31; each += 1) {
      const { task } = await api<TaskResponse>("POST", "/api/tasks", { title: `Other work ${each}`, assignee: agent.handle });
      await finish(task.ref);
    }
    const { task: open } = await api<TaskResponse>("POST", "/api/tasks", { title: "Still open", assignee: agent.handle, labels: { outcome: doc.ref } });

    const context = await browser.newContext({ serviceWorkers: "block", viewport: { width: 1280, height: 900 } });
    try {
      const page = await context.newPage();
      await signIn(page);
      await page.goto(`${server.url}/#/board`, { waitUntil: "networkidle" });
      // A filter left on from before hides the open one…
      const assignee = page.getByRole("combobox", { name: "Filter Tasks by assignee" });
      await assignee.click();
      await page.getByRole("option", { name: "Nobody's" }).click();
      await expect.poll(() => page.locator(`[data-task-card="${open.ref}"]`).count()).toBe(0);
      // …but one Doc's work, chosen from the Board, shows whole.
      await page.getByRole("combobox", { name: "Show one Doc's work" }).click();
      await page.getByRole("option", { name: `${doc.ref} The phone route · 1 open` }).click();
      await page.waitForURL(`**/#/board?outcome=${doc.ref}`);
      const strip = page.locator(`[data-board-outcome="${doc.ref}"]`);
      await expect.poll(() => strip.innerText()).toContain("2 Tasks: 1 todo, 1 done");
      await page.locator(`[data-task-card="${open.ref}"]`).waitFor();
      await page.locator(`[data-task-card="${early.ref}"]`).waitFor();
      expect(await page.getByRole("combobox", { name: "Filter Tasks by assignee" }).count()).toBe(0);
      // Nothing folds here: the folding kept for All work is not touched.
      expect(await page.getByRole("button", { name: /^Fold / }).count()).toBe(0);
      // Opening a card keeps the Board on that work.
      await page.locator(`[data-task-card="${open.ref}"]`).click();
      await page.waitForURL(`**/#/board?outcome=${doc.ref}&task=${open.ref}`);
      await strip.getByRole("button", { name: "Show all work" }).click();
      await expect.poll(() => new URL(page.url()).hash).toBe(`#/board?task=${open.ref}`);
      await expect.poll(() => page.locator(`[data-task-card="${early.ref}"]`).count()).toBe(0);

      // From the Doc's progress.
      await page.goto(`${server.url}/#/d/${doc.ref}`, { waitUntil: "networkidle" });
      await page.locator(`[data-outcome-progress="${doc.ref}"]`).getByRole("link", { name: "Board", exact: true }).click();
      await page.waitForURL(`**/#/board?outcome=${doc.ref}`);
      await page.locator(`[data-task-card="${early.ref}"]`).waitFor();
    } finally {
      await context.close();
    }
  });

  it("shows the full request on demand and opens the Task without choosing a reply on either screen", { timeout: 60_000 }, async ({
    web: { api, browser, server, signIn, workspace: { agent, owner } },
  }) => {
    const { doc } = await api<DocResponse>("POST", "/api/docs", { title: "Export", content: "# Export" });
    const { task } = await api<TaskResponse>("POST", "/api/tasks", { title: "Release export", assignee: agent.handle, labels: { outcome: doc.ref } });
    const path = `/api/tasks/${task.ref}`;
    await api("PATCH", path, { status: "in_progress" }, agent.token);
    await api("PATCH", path, {
      status: "waiting", waiting_on: "approval", waiting_for: owner.handle,
      waiting_note: "Ship the new format?\n\nThis changes every report.",
      waiting_options: [{ text: "Ship", decision: "approved" }, { text: "Hold", decision: "declined" }],
    }, agent.token);
    const { task: question } = await api<TaskResponse>("POST", "/api/tasks", { title: "Schedule export", assignee: agent.handle, labels: { outcome: doc.ref } });
    await api("PATCH", `/api/tasks/${question.ref}`, { status: "in_progress" }, agent.token);
    await api("PATCH", `/api/tasks/${question.ref}`, {
      status: "waiting", waiting_on: "answer", waiting_for: owner.handle,
      waiting_note: "When should we start?\n\nThe last report is due on Friday.",
    }, agent.token);
    for (const width of [1280, 375]) {
      const context = await browser.newContext({ viewport: { width, height: 812 }, serviceWorkers: "block" });
      try {
        const page = await context.newPage();
        await signIn(page);
        await page.goto(`${server.url}/#/board?outcome=${doc.ref}`);
        const requests = page.locator('[data-desk-section="requests"]');
        const open = requests.locator(`[data-task-card="${task.ref}"]`);
        await open.waitFor();
        await requests.locator(`[data-task-card="${question.ref}"]`).waitFor();
        expect(await requests.innerText()).toContain("This changes every report.");
        expect(await requests.innerText()).not.toContain("The last report is due on Friday.");
        expect(await requests.getByRole("button").allInnerTexts()).toEqual(["Full request"]);
        await requests.getByRole("button", { name: "Full request" }).click();
        await requests.getByText("The last report is due on Friday.").waitFor();
        await requests.getByRole("button", { name: "Show less" }).click();
        await open.click();
        await page.getByRole("button", { name: "Approve: Ship" }).waitFor();
        expect(await page.getByRole("button", { name: "Decline: Hold" }).isVisible()).toBe(true);
        expect((await api<TaskResponse>("GET", path)).task.status).toBe("waiting");
      } finally {
        await context.close();
      }
    }
  });

  it("tries the Doc's own Tasks again after they fail to load", { timeout: 60_000 }, async ({ web: { api, browser, server, signIn, workspace } }) => {
    const { doc } = await api<DocResponse>("POST", "/api/docs", { title: "The retry route", content: "# The retry route\n" });
    const { task } = await api<TaskResponse>("POST", "/api/tasks", { title: "Part of it", assignee: workspace.agent.handle, labels: { outcome: doc.ref } });
    const context = await browser.newContext({ serviceWorkers: "block", viewport: { width: 1280, height: 900 } });
    try {
      const page = await context.newPage();
      await signIn(page);
      let failing = true;
      await page.route("**/api/tasks?**", (route) =>
        failing && new URL(route.request().url()).searchParams.get("label") === `outcome=${doc.ref}`
          ? route.fulfill({ status: 500, json: { error: "down for a moment" } })
          : route.fallback(),
      );
      await page.goto(`${server.url}/#/board?outcome=${doc.ref}`);
      await page.getByRole("alert").waitFor();
      failing = false;
      await page.getByRole("button", { name: "Try again" }).click();
      await page.locator(`[data-task-card="${task.ref}"]`).waitFor();
    } finally {
      await context.close();
    }
  });

  it("groups the desk by piece of work, each under where its ball is, and opens that work (D-166 ③, T-1028)", { timeout: 60_000 }, async ({ web: { api, browser, server, signIn, workspace } }) => {
    const { agent } = workspace;
    const { doc } = await api<DocResponse>("POST", "/api/docs", { title: "The tablet route", content: "# The tablet route\n\n状态：S1 merged. Next: S2\n" });
    const { task: first } = await api<TaskResponse>("POST", "/api/tasks", { title: "S1", assignee: agent.handle, labels: { outcome: doc.ref } });
    await api("PATCH", `/api/tasks/${first.ref}`, { status: "in_progress" }, agent.token);
    await api("PATCH", `/api/tasks/${first.ref}`, { status: "done", result: "done" }, agent.token);
    const { task: next } = await api<TaskResponse>("POST", "/api/tasks", { title: "S2", labels: { outcome: doc.ref } });
    await api("PATCH", `/api/tasks/${next.ref}`, { status: "backlog" });
    await api("POST", "/api/tasks", { title: "Not part of any work" });

    const context = await browser.newContext({ serviceWorkers: "block", viewport: { width: 1280, height: 900 } });
    try {
      const page = await context.newPage();
      await signIn(page);
      await page.goto(`${server.url}/#/board`, { waitUntil: "networkidle" });
      await page.getByRole("combobox", { name: "Show one Doc's work" }).click();
      await page.getByRole("option", { name: "By work" }).click();
      await page.waitForURL("**/#/board?by=work");
      // Its only open Task sits in Backlog: it waits for a decision to start (T-1028).
      const row = page.locator(`[data-work-row="${doc.ref}"]`);
      await expect.poll(() => row.getAttribute("data-ball")).toBe("waiting");
      await expect.poll(() => row.innerText()).toContain(`Waiting · ${next.ref} in Backlog`);
      expect(await row.innerText()).toContain("S1 merged. Next: S2");
      await expect.poll(() => row.innerText()).toContain("1/2 done");
      // Its Tasks are lines under it, its Backlog included; what is of no work and not begun stays folded.
      await expect.poll(() => page.locator(`[data-work-group="${doc.ref}"] [data-task-card="${next.ref}"]`).count()).toBe(1);
      expect(await page.locator('[data-work-group="none"]').count()).toBe(0);
      await row.getByRole("link").click();
      await page.waitForURL(`**/#/board?outcome=${doc.ref}`);
      await page.locator(`[data-task-card="${next.ref}"]`).waitFor();
      await page.goBack();
      await row.waitFor();
      await page.setViewportSize({ width: 375, height: 812 });
      await row.getByRole("link").click();
      await page.waitForURL(`**/#/board?outcome=${doc.ref}`);
      await page.getByRole("link", { name: "Back to Overview" }).click();
      await row.waitFor();
      await page.waitForURL("**/#/board?by=work");
    } finally {
      await context.close();
    }
  });

  it("switches one Doc from the list to its dependencies, keeps the pane and turns the diagram on a phone", { timeout: 60_000 }, async ({
    web: { api, browser, server, signIn, workspace },
  }) => {
    const { doc } = await api<DocResponse>("POST", "/api/docs", { title: "Shipping", content: "# Shipping\n" });
    const make = async (title: string, depends_on: string[] = [], outcome = doc.ref, home?: string) =>
      (await api<TaskResponse>("POST", "/api/tasks", { title, depends_on, labels: { outcome }, home, assignee: workspace.agent.handle })).task;
    const other = (await api<DocResponse>("POST", "/api/docs", { title: "Design", content: "# Design\n" })).doc;
    const outside = await make("Artwork from Design", [], other.ref);
    await api("PATCH", `/api/tasks/${outside.ref}`, { status: "backlog" });
    const first = await make("Ask for approval");
    await api("PATCH", `/api/tasks/${first.ref}`, { status: "in_progress" }, workspace.agent.token);
    await api("PATCH", `/api/tasks/${first.ref}`, { status: "waiting", waiting_on: "approval", waiting_note: "Ship it?" }, workspace.agent.token);
    const middle = await make("Print", [first.ref]);
    const last = await make("Deliver", [first.ref, middle.ref, outside.ref], doc.ref, `#${workspace.channelName}`);

    const context = await browser.newContext({ serviceWorkers: "block", viewport: { width: 1440, height: 900 } });
    try {
      const page = await context.newPage();
      await signIn(page);
      await page.goto(`${server.url}/#/board?outcome=${doc.ref}`);
      const list = page.getByRole("button", { name: "List", exact: true });
      const graph = page.getByRole("button", { name: "Dependencies", exact: true });
      const node = (ref: string) => page.locator(`[data-dependency="${ref}"]`);
      expect(await list.getAttribute("aria-pressed")).toBe("true");
      await graph.click();
      expect(await node(first.ref).innerText()).toContain("Needs approval");
      expect(await page.locator(`[data-task-card="${first.ref}"]`).count()).toBe(1);
      expect(await node(last.ref).innerText()).toContain("Needs 3");
      expect(await node(last.ref).locator("[data-from]").evaluateAll((edges) => edges.map((edge) => edge.getAttribute("data-from")))).toEqual([first.ref, middle.ref]);
      const table = page.getByRole("region", { name: "Direct prerequisites outside the diagram" });
      expect(await table.innerText()).toContain("Backlog");
      expect(await table.innerText()).toContain(other.ref);
      expect(await node(last.ref).boundingBox()).toMatchObject({ y: (await node(first.ref).boundingBox())!.y });
      await node(middle.ref).locator("a").focus();
      await page.keyboard.press("ArrowDown");
      await expect.poll(() => table.locator("[data-highlight]").count()).toBe(1);
      await page.keyboard.press("Enter");
      await page.getByRole("link", { name: `Open ${last.ref} as a full page` }).waitFor();
      await page.keyboard.press("Escape");
      await page.waitForURL(`**/#/board?outcome=${doc.ref}`);
      expect(await graph.getAttribute("aria-pressed")).toBe("true");

      await page.setViewportSize({ width: 375, height: 812 });
      await expect.poll(async () => (await node(last.ref).boundingBox())!.y > (await node(first.ref).boundingBox())!.y).toBe(true);
      expect(await page.locator("[data-board-desk]").evaluate((desk) => desk.scrollWidth <= desk.clientWidth)).toBe(true);
      await table.getByText(outside.title).click();
      await page.waitForURL(`**/#/board?outcome=${doc.ref}&task=${outside.ref}`);
      await page.goBack();
      await list.click();
      expect(await node(last.ref).count()).toBe(0);
      await graph.click();
      await page.getByRole("combobox", { name: "Show one Doc's work" }).click();
      await page.getByRole("option", { name: `${other.ref} Design · 1 open` }).click();
      await page.waitForURL(`**/#/board?outcome=${other.ref}`);
      await expect.poll(() => list.getAttribute("aria-pressed")).toBe("true");

      // A direct prerequisite in another Home can belong to the same Doc. It stays out of the channel's chain.
      await page.goto(`${server.url}/#/board?home=${workspace.channelName}&outcome=${doc.ref}`);
      await graph.click();
      expect(await page.locator("[data-board-outcome]").innerText()).toContain("1 Task: 1 todo");
      expect(await page.locator("[data-dependency]").count()).toBe(1);
      expect(await table.innerText()).toContain("Other prerequisites");
      expect(await table.innerText()).toContain(first.title);
    } finally {
      await context.close();
    }
  });

  it("opens the chosen decision in either overview and returns to the same grouping and filters", { timeout: 75_000 }, async ({
    web: { api, browser, server, signIn, workspace: { agent, owner, channelName } },
  }) => {
    const { doc } = await api<DocResponse>("POST", "/api/docs", { title: "Shipping plan", content: "# Shipping plan" });
    const make = async (title: string) => (await api<TaskResponse>("POST", "/api/tasks", {
      title, home: `#${channelName}`, assignee: agent.handle, labels: { outcome: doc.ref },
    })).task.ref;
    const ref = await make("Pick a delivery day");
    await api("PATCH", `/api/tasks/${ref}`, { status: "in_progress" }, agent.token);
    await api("PATCH", `/api/tasks/${ref}`, {
      status: "waiting", waiting_on: "answer", waiting_for: owner.handle, waiting_note: "Which weekday?",
      waiting_options: [{ text: "Tuesday" }, { text: "Thursday" }],
    }, agent.token);
    const backlog = await make("Plan the follow-up");
    await api("PATCH", `/api/tasks/${backlog}`, { status: "backlog" });
    const context = await browser.newContext({ serviceWorkers: "block", viewport: { width: 1280, height: 800 } });
    try {
      const page = await context.newPage();
      await signIn(page);
      await page.goto(`${server.url}/#/board`, { waitUntil: "networkidle" });
      const card = page.locator(`[data-task-card="${ref}"]`);
      const decision = page.locator(`[data-decision="${ref}"]`);
      const overview = page.getByRole("button", { name: "Overview", exact: true });
      const metrics = page.locator("[data-board-metrics]");
      await card.click();
      await decision.waitFor();
      await overview.click();
      await page.getByRole("combobox", { name: "Show one Doc's work" }).click();
      await page.getByRole("option", { name: "By work" }).click();
      await page.waitForURL("**/#/board?by=work");
      await metrics.waitFor();
      const tabs = page.getByRole("navigation", { name: "Folded columns" });
      await tabs.getByRole("button", { name: /^Closed / }).waitFor();
      await tabs.getByRole("button", { name: /^Backlog / }).click();
      await page.locator(`[data-desk-section="backlog"] [data-task-card="${backlog}"]`).waitFor();
      const refs = await page.locator("[data-task-card]").evaluateAll((cards) => cards.map((c) => c.getAttribute("data-task-card")));
      expect(new Set(refs).size).toBe(refs.length);
      await page.getByRole("button", { name: "Fold Backlog" }).click();
      await page.getByRole("combobox", { name: "Filter Tasks by Home channel" }).click();
      await page.getByRole("option", { name: `#${channelName}`, exact: true }).click();
      await metrics.waitFor({ state: "detached" });
      await card.focus();
      await page.keyboard.press("Enter");
      await decision.waitFor();
      await page.goBack();
      await page.waitForURL("**/#/board?by=work");
      await page.getByRole("button", { name: "Reset" }).waitFor();
      await card.click();
      await decision.waitFor();
      await page.setViewportSize({ width: 375, height: 812 });
      await page.getByRole("link", { name: "Back to Overview" }).click();
      await page.waitForURL("**/#/board?by=work");
      await card.click();
      await decision.getByRole("button", { name: "Answer: Tuesday" }).click();
      await decision.waitFor({ state: "detached" });
      await overview.click();
      await page.waitForURL("**/#/board?by=work");
      await page.getByRole("button", { name: "Reset" }).click();
      await metrics.waitFor();
      expect((await api<TaskResponse>("GET", `/api/tasks/${ref}`)).task.status).toBe("in_progress");
    } finally {
      await context.close();
    }
  });

  it("keeps the selected Doc when the list shrinks and lets you type to choose another view", { timeout: 60_000 }, async ({
    web: { api, browser, server, signIn },
  }) => {
    const { doc } = await api<DocResponse>("POST", "/api/docs", { title: "Local work", content: "# Local work" });
    const { doc: other } = await api<DocResponse>("POST", "/api/docs", { title: "Other work", content: "# Other work" });
    const home = `local-${doc.ref.toLowerCase()}`;
    await api("POST", "/api/channels", { name: home, private: false, members: [] });
    await api("POST", "/api/tasks", { title: "In this channel", home: `#${home}`, labels: { outcome: doc.ref } });
    await api("POST", "/api/tasks", { title: "Elsewhere", labels: { outcome: other.ref } });

    const context = await browser.newContext({ serviceWorkers: "block", viewport: { width: 1280, height: 800 } });
    try {
      const page = await context.newPage();
      await signIn(page);
      await page.goto(`${server.url}/#/board`);
      const work = page.getByRole("combobox", { name: "Show one Doc's work" });
      await work.click();
      const local = page.getByRole("option", { name: `${doc.ref} Local work` });
      await local.click();
      await page.waitForURL(`**/#/board?outcome=${doc.ref}`);

      // Keep the list mounted as the newer Doc drops out and the selected Doc moves up (T-1407).
      await work.click();
      const outside = page.getByRole("option", { name: `${other.ref} Other work` });
      await outside.waitFor();
      const channel = `#/board?home=${home}`;
      await page.goto(`${server.url}/${channel}&outcome=${doc.ref}`);
      await outside.waitFor({ state: "detached" });
      expect(new URL(page.url()).hash).toBe(`${channel}&outcome=${doc.ref}`);

      await local.press("Escape");
      await expect.poll(() => work.getAttribute("aria-expanded")).toBe("false");
      await work.press("b");
      await expect.poll(() => new URL(page.url()).hash).toBe(`${channel}&by=work`);
    } finally {
      await context.close();
    }
  });
});
