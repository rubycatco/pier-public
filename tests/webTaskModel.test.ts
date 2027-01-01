/**
 * Choosing the model a Task is written with, on the page in WebKit (T-2629, D-385 §4): in the Task's header and in the New
 * Task form. The server checks each choice itself; the computer here only says what it offers, and no daemon is connected.
 */

import type { Page } from "playwright";
import { expect } from "vitest";

import * as schema from "../packages/server/src/db/schema.ts";
import { startRun } from "../packages/server/src/db/testing.ts";
import type { CreateTaskBody, RuntimeCatalogDto, TaskModelsResponse, TaskResponse } from "../packages/shared/src/protocol/index.ts";
import { describeWeb, webTest as it } from "./web/harness.ts";

const OPUS = { runtime: "claude", askedModel: "opus", askedEffort: "xhigh", askedByTask: false, askedName: "claude-opus-5.6-xhigh" };
/** As long as the names that are offered get. */
const LONGEST = "claude-default-recommended-medium";
const OFFERED: Record<string, RuntimeCatalogDto> = {
  claude: {
    status: "ok",
    models: [
      { id: "opus", display_name: "Opus 5.6", default: true, effort_levels: ["low", "high", "xhigh"] },
      { id: "default", display_name: "Default (recommended)", effort_levels: ["low", "medium"] },
      { id: "haiku", display_name: "Haiku 4.5" },
    ],
  },
  codex: { status: "ok", models: [{ id: "gpt-6.3-astra", display_name: "GPT-6.3-Astra", effort_levels: ["low", "high", "xhigh", "ultra"] }] },
};

const trigger = (page: Page) => page.locator("[data-task-model-trigger]:visible");
const model = (page: Page) => page.getByRole("combobox", { name: "Model", exact: true });
const effort = (page: Page) => page.getByRole("combobox", { name: "Effort", exact: true });
const option = (page: Page, name: string | RegExp) => page.getByRole("option", { name, exact: true });
const listed = (page: Page) => page.getByRole("option").allInnerTexts();

describeWeb("the model a Task is written with", () => {
  it.beforeAll(async ({ web: { api, database, workspace } }) => {
    // There is one computer here.
    await database.db.update(schema.runners).set({ runtimeModels: OFFERED });
    await api("PATCH", `/api/agents/${workspace.agent.handle}`, { runtime: "claude", model: "opus", effort: "xhigh" });
  }, 60_000);

  it("is changed beside the assignee, says who finishes first, and is only read once the Task is closed", { timeout: 60_000 }, async ({ web }) => {
    const { api, browser, database, server, signIn, workspace } = web;
    const { agent } = workspace;
    const { task } = await api<TaskResponse>("POST", "/api/tasks", { title: "Tighten the header", assignee: agent.handle, home: `#${workspace.channelName}` });
    await api("PATCH", `/api/tasks/${task.ref}`, { status: "in_progress" }, agent.token);
    await database.db.transaction((tx) => startRun(tx, workspace, { taskId: task.id, targetConversationId: task.workroom_conversation_id, ...OPUS }));
    const now = async () => (await api<TaskResponse>("GET", `/api/tasks/${task.ref}`)).task;

    const context = await browser.newContext({ viewport: { width: 1280, height: 800 }, serviceWorkers: "block" });
    try {
      const page = await context.newPage();
      let asked = 0;
      page.on("request", (request) => {
        if (request.url().includes("/api/task-models")) asked += 1;
      });
      await signIn(page);
      await page.goto(`${server.url}/#/t/${task.ref}`, { waitUntil: "networkidle" });
      await trigger(page).getByText("own model").waitFor();
      expect(asked).toBe(0);

      await trigger(page).click();
      await expect.poll(() => model(page).innerText()).toContain(`${agent.handle}'s own (opus-5.6 xhigh)`);
      const change = page.getByRole("button", { name: "Change model" });
      expect(await change.count()).toBe(0);
      expect(await effort(page).count()).toBe(0);
      await model(page).click();
      await expect.poll(() => listed(page)).toEqual([`${agent.handle}'s own (opus-5.6 xhigh)`, "opus-5.6", "haiku-4.5", "default-recommended", "gpt-6.3-astra"]);
      await option(page, "gpt-6.3-astra").click();
      // The effort goes along where the model has it.
      await expect.poll(() => effort(page).innerText()).toContain("xhigh");
      await effort(page).click();
      await expect.poll(() => listed(page)).toEqual(["low", "high", "xhigh", "ultra"]);
      await option(page, "high").click();
      await page.getByText("The session at work finishes its turn. Then the new model goes on where it stopped.").waitFor();
      await change.click();
      await change.waitFor({ state: "detached" });
      await trigger(page).getByText("gpt-6.3-astra high").waitFor();
      expect(await now()).toMatchObject({ assignee: agent.handle, model: { name: "codex-gpt-6.3-astra-high" }, active_run: { ending: true } });
      const ending = page.locator("[data-task-model-ending]:visible");
      await expect.poll(() => ending.innerText()).toBe("starts once opus-5.6 xhigh finishes its turn");

      // Back to the assignee's own: what is at work is on it already.
      await trigger(page).click();
      await expect.poll(() => effort(page).innerText()).toContain("high");
      await model(page).click();
      await option(page, /'s own/).click();
      await change.click();
      await trigger(page).getByText("own model").waitFor();
      await ending.waitFor({ state: "detached" });
      expect((await now()).model).toBeNull();

      await api("PATCH", `/api/tasks/${task.ref}`, { model: LONGEST });
      await trigger(page).getByText("default-recommended medium").waitFor();
      for (const width of [1280, 390, 360, 320]) {
        await page.setViewportSize({ width, height: 700 });
        const inside = (box: { x: number; width: number } | null) => box !== null && box.x >= 0 && box.x + box.width <= width;
        await expect.poll(async () => inside(await trigger(page).boundingBox()), { message: `${width}px` }).toBe(true);
        await expect.poll(() => trigger(page).locator(".truncate").evaluate((name) => name.scrollWidth <= name.clientWidth), { message: `${width}px` }).toBe(true);
        await trigger(page).click();
        await effort(page).waitFor();
        const form = page.getByRole("dialog", { name: `Model of ${task.ref}` });
        await expect.poll(async () => inside(await form.boundingBox()), { message: `${width}px` }).toBe(true);
        // What is chosen is read whole: the name on the narrowest phone too, where the effort is below it.
        for (const field of width === 360 || width === 390 ? [effort(page)] : [model(page), effort(page)]) {
          expect(await field.locator(".truncate").evaluate((words) => words.scrollWidth <= words.clientWidth), `${width}px`).toBe(true);
        }
        await page.keyboard.press("Escape");
        await form.waitFor({ state: "detached" });
      }

      await api("PATCH", `/api/tasks/${task.ref}`, { status: "canceled" });
      await trigger(page).waitFor({ state: "detached" });
      await page.locator("[data-task-overview] [data-model]:visible").getByText("default-recommended medium").waitFor();
    } finally {
      await context.close();
    }
  });

  it("offers nothing that cannot go on with it, and stays as it was with an older server", { timeout: 60_000 }, async ({ web }) => {
    const { api, browser, server, signIn, workspace } = web;
    const { task } = await api<TaskResponse>("POST", "/api/tasks", { title: "Oil the hinges", assignee: workspace.agent.handle, model: "codex-gpt-6.3-astra-low" });
    const context = await browser.newContext({ viewport: { width: 390, height: 844 }, serviceWorkers: "block" });
    try {
      const page = await context.newPage();
      let older = false;
      await page.route((url) => url.pathname === "/api/task-models", async (route) => {
        const response = await route.fetch();
        await route.fulfill({ response, json: { ...((await response.json()) as TaskModelsResponse), own_offered: false } });
      });
      await page.route((url) => url.pathname === `/api/tasks/${task.ref}`, async (route) => {
        const response = await route.fetch();
        if (!older) return route.fulfill({ response });
        const { model: _model, ...rest } = ((await response.json()) as TaskResponse).task;
        await route.fulfill({ response, json: { task: rest } });
      });
      await signIn(page);
      await page.goto(`${server.url}/#/t/${task.ref}`, { waitUntil: "networkidle" });
      await trigger(page).click();
      await page.getByText("own model is not offered where this Task is written").waitFor();
      await model(page).click();
      await option(page, "gpt-6.3-astra").waitFor();
      expect(await option(page, /'s own/).count()).toBe(0);

      older = true;
      await page.reload({ waitUntil: "networkidle" });
      await page.getByLabel("Who has the Task").waitFor();
      expect(await page.locator("[data-task-overview] [data-model], [data-task-model-trigger]").count()).toBe(0);
    } finally {
      await context.close();
    }
  });

  it("is chosen in the New Task form once an agent gets the Task, and dropped with the agent", { timeout: 60_000 }, async ({ web }) => {
    const { browser, server, signIn, workspace } = web;
    const { agent, owner } = workspace;
    const context = await browser.newContext({ viewport: { width: 360, height: 780 }, serviceWorkers: "block" });
    try {
      const page = await context.newPage();
      await signIn(page);
      await page.goto(`${server.url}/#/board`, { waitUntil: "networkidle" });
      await page.locator("main header").getByRole("button", { name: "New Task" }).click();
      const dialog = page.getByRole("dialog", { name: "New Task" });
      const other = dialog.getByRole("button", { name: "Change the model" });
      const give = async (handle: string) => {
        await dialog.getByRole("combobox", { name: "Who the new Task is for" }).click();
        await page.getByRole("option", { name: `For ${handle}` }).click();
      };
      await dialog.getByLabel("Title of the new Task").fill("Check it on a phone");
      expect(await other.count()).toBe(0);
      await give(owner.handle);
      expect(await other.count()).toBe(0);
      await give(agent.handle);
      await dialog.getByText(`${agent.handle}'s own model`).waitFor();

      await other.click();
      await expect.poll(() => model(page).evaluate((field) => field === field.ownerDocument.activeElement)).toBe(true);
      await model(page).click();
      await option(page, "gpt-6.3-astra").click();
      await give(owner.handle);
      expect(await model(page).count()).toBe(0);
      await give(agent.handle);
      await other.click();
      await model(page).click();
      await option(page, "gpt-6.3-astra").click();
      await effort(page).click();
      await option(page, "ultra").click();
      expect(await dialog.evaluate((element) => element.scrollWidth <= element.clientWidth)).toBe(true);

      // The model is right under the assignee on a phone, and under both choices beside each other on a wide page. Tab
      // follows what is seen at either width.
      const fields = () => dialog.getByRole("combobox").evaluateAll((all) => {
        const boxes = all.map((field) => field.getBoundingClientRect());
        const seen = all.map((_, index) => index).toSorted((a, b) => Math.round(boxes[a]!.top - boxes[b]!.top) || boxes[a]!.left - boxes[b]!.left);
        return { model: all.findIndex((field) => field.getAttribute("aria-label") === "Model"), asSeen: seen.every((field, index) => field === index) };
      });
      await expect.poll(fields).toEqual({ model: 1, asSeen: true });
      await page.setViewportSize({ width: 1280, height: 800 });
      await expect.poll(fields).toEqual({ model: 2, asSeen: true });

      const made = page.waitForResponse((response) => response.request().method() === "POST" && response.url().endsWith("/api/tasks"));
      await dialog.getByRole("button", { name: "Add Task" }).click();
      const response = await made;
      expect(response.request().postDataJSON() as CreateTaskBody).toMatchObject({ assignee: agent.handle, model: "codex-gpt-6.3-astra-ultra" });
      expect(((await response.json()) as TaskResponse).task.model).toMatchObject({ name: "codex-gpt-6.3-astra-ultra", effort: "ultra" });
    } finally {
      await context.close();
    }
  });
});
