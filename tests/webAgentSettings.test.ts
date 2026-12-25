/**
 * Editing an agent on its details page in WebKit (T-840), with the form Manage → Agents uses: Escape closes the form,
 * not the pane, and a dropdown takes its own Escape first; Cancel sends nothing; a failed Save keeps what was typed
 * and can be tried again; a Save that only changes the model leaves a description the agent set meanwhile alone.
 * `PIER_SHOTS=<dir>` saves screenshots there.
 */

import { join } from "node:path";

import type { Page, Request } from "playwright";
import { expect } from "vitest";

import { createActor, joinConversation, type TestActor } from "../packages/server/src/db/testing.ts";

import type { AgentDetailsResponse, ManagedAgentsResponse, WakeDto } from "../packages/shared/src/protocol/index.ts";
import { describeWeb, webTest as it } from "./web/harness.ts";

const shots = process.env.PIER_SHOTS;
const shoot = async (page: Page, name: string): Promise<void> => {
  if (shots !== undefined) await page.screenshot({ path: join(shots, `${name}.png`), fullPage: true });
};

describeWeb("Agent Details overview", () => {
  let wren: TestActor;

  it.beforeAll(async ({ web: { api, database, workspace } }) => {
    wren = await database.db.transaction(async (tx) => {
      const made = await createActor(tx, "agent", { defaultRunnerId: workspace.runnerId, runtime: "claude", model: "claude-opus-5-5" });
      await joinConversation(tx, workspace.channelId, made.id);
      return made;
    });
    await api("PATCH", `/api/agents/${wren.handle}`, { description: "Writes the weekly notes." });
  });

  it("edits in place, keeps the pane on Escape, sends nothing on Cancel, and keeps a failed Save's text", { timeout: 90_000 }, async ({ web: { api, browser, server, signIn } }) => {
    // No service worker, so the routes below see the page's requests.
    const context = await browser.newContext({ viewport: { width: 1280, height: 900 }, serviceWorkers: "block" });
    const page = await context.newPage();
    const patches: Request[] = [];
    page.on("request", (request) => {
      if (request.method() === "PATCH" && request.url().includes(`/api/agents/${wren.handle}`)) patches.push(request);
    });
    let refuse = false;
    await page.route(
      (url) => url.pathname === `/api/agents/${wren.handle}`,
      async (route) => {
        if (route.request().method() === "PATCH" && refuse) {
          refuse = false;
          await route.fulfill({ status: 409, json: { error: { code: "AGENT_BUSY", message: "It is in a turn; try again once it ends." } } });
          return;
        }
        await route.fallback();
      },
    );
    try {
      await signIn(page);
      await page.goto(`${server.url}/#/dm/${wren.handle}?details=1`, { waitUntil: "networkidle" });
      const pane = page.getByRole("complementary", { name: `Details of @${wren.handle}` }).or(page.locator("[data-side-pane]")).first();
      const configuration = pane.getByRole("region", { name: "Configuration" });
      const form = pane.getByRole("form", { name: `Settings of @${wren.handle}` });
      const edit = configuration.getByRole("button", { name: `Edit @${wren.handle}` });
      await expect.poll(() => edit.isEnabled()).toBe(true);
      expect(await configuration.getByRole("link", { name: "Edit in Manage" }).count()).toBe(0);
      // The owner changes the avatar here too.
      expect(await pane.getByRole("button", { name: `Change avatar for @${wren.handle}` }).count()).toBe(1);

      // Escape straight after Edit closes the form, not the pane.
      await edit.click();
      await form.waitFor();
      await shoot(page, "1-form");
      await page.keyboard.press("Escape");
      await expect.poll(() => form.count()).toBe(0);
      expect(await configuration.count()).toBe(1);

      // A dropdown takes its own Escape: what was typed stays.
      await edit.click();
      const description = form.getByRole("textbox", { name: `Description of @${wren.handle}` });
      await description.fill("Writes the weekly notes and the digest.");
      await form.getByRole("combobox", { name: `Model of @${wren.handle}` }).click();
      await page.getByRole("option", { name: "Default" }).waitFor();
      await page.keyboard.press("Escape");
      await expect.poll(() => page.getByRole("option", { name: "Default" }).count()).toBe(0);
      expect(await description.inputValue()).toBe("Writes the weekly notes and the digest.");

      // Cancel sends nothing.
      await form.getByRole("button", { name: "Cancel" }).click();
      await expect.poll(() => form.count()).toBe(0);
      expect(patches).toHaveLength(0);
      expect(await pane.textContent()).toContain("Writes the weekly notes.");

      // A refused Save keeps the form and its text; the second try saves, and the page shows it.
      await edit.click();
      await description.fill("Writes the digest.");
      refuse = true;
      await form.getByRole("button", { name: "Save" }).click();
      await expect.poll(() => patches.length).toBe(1);
      await expect.poll(() => form.getByRole("button", { name: "Save" }).isEnabled()).toBe(true);
      expect(await description.inputValue()).toBe("Writes the digest.");
      await shoot(page, "2-failed");
      await description.fill("Writes the digest every Monday.");
      await form.getByRole("button", { name: "Save" }).click();
      await expect.poll(() => form.count()).toBe(0);
      await expect.poll(() => pane.textContent()).toContain("Writes the digest every Monday.");
      expect(patches[1]?.postDataJSON()).toEqual({ description: "Writes the digest every Monday." });

      // Only the model changed: a description set meanwhile is not written back.
      await edit.click();
      await api("PATCH", `/api/agents/${wren.handle}`, { description: "Set by the agent meanwhile." });
      await form.getByRole("combobox", { name: `Model of @${wren.handle}` }).click();
      await page.getByRole("option", { name: "Default" }).click();
      await form.getByRole("button", { name: "Save" }).click();
      await expect.poll(() => form.count()).toBe(0);
      expect(patches[2]?.postDataJSON()).toEqual({ model: null, if_runtime: "claude" });
      await expect.poll(() => pane.textContent()).toContain("Set by the agent meanwhile.");
      await expect.poll(() => configuration.textContent()).toContain("The runtime’s default");
      await shoot(page, "3-saved");
    } finally {
      await context.close();
    }
  });

  it("saves only edits made since opening and keeps the form when the runtime changed elsewhere", async ({ web }) => {
    const { api, browser, database, server, signIn, workspace } = web;
    const { handle } = await database.db.transaction(async (tx) => {
      const made = await createActor(tx, "agent", { defaultRunnerId: workspace.runnerId, runtime: "claude", model: "claude-opus-5-5" });
      await joinConversation(tx, workspace.channelId, made.id);
      return made;
    });
    const path = `/api/agents/${handle}`;
    const context = await browser.newContext({ viewport: { width: 1280, height: 900 }, serviceWorkers: "block" });
    try {
      const page = await context.newPage();
      const patches: Request[] = [];
      page.on("request", (request) => {
        if (request.method() === "PATCH" && request.url().endsWith(path)) patches.push(request);
      });
      await signIn(page);
      await page.goto(`${server.url}/#/dm/${handle}?details=1`, { waitUntil: "networkidle" });
      const form = page.getByRole("form", { name: `Settings of @${handle}` });
      const edit = page.getByRole("button", { name: `Edit @${handle}` });
      const description = form.getByRole("textbox", { name: `Description of @${handle}` });
      const save = form.getByRole("button", { name: "Save" });

      await edit.click();
      await form.waitFor();
      // An accompanying description is visible outside the form once the page has received the change.
      const elsewhere = { model: "claude-sonnet-5-5", effort: "high", role: "admin" };
      await api("PATCH", path, { ...elsewhere, description: "Changed elsewhere." });
      await page.getByText("Changed elsewhere.", { exact: true }).first().waitFor();
      await description.fill("My description.");
      await save.click();
      await form.waitFor({ state: "detached" });
      expect(patches[0]?.postDataJSON()).toEqual({ description: "My description." });
      expect((await api<ManagedAgentsResponse>("GET", "/api/agents")).agents.find(a => a.handle === handle)).toMatchObject(elsewhere);
      expect((await api<AgentDetailsResponse>("GET", path)).agent.description).toBe("My description.");

      await edit.click();
      await form.getByRole("combobox", { name: `Model of @${handle}` }).click();
      await page.getByRole("option", { name: "Default" }).click();
      await api("PATCH", path, { runtime: "codex", description: "Another runtime." });
      await page.getByText("Another runtime.", { exact: true }).first().waitFor();
      await save.click();
      await page.getByText(/runtime changed/i).first().waitFor();
      expect(await description.inputValue()).toBe("My description.");
      expect(patches).toHaveLength(1);
    } finally {
      await context.close();
    }
  }, 90_000);

  it("opens Details from Manage and calls off only this agent’s repeating wakes (T-1575)", async ({
    web: { api, browser, server, signIn, workspace },
  }) => {
    const channel = `#${workspace.channelName}`;
    const { task } = await api<{ task: { ref: string } }>("POST", "/api/tasks", { title: "Publish the daily snapshot", home: channel });
    const now = Date.now();
    // 00:20 UTC tomorrow: 08:20 in Shanghai.
    const tomorrow = new Date(now + 86_400_000);
    const daily = new Date(Date.UTC(tomorrow.getUTCFullYear(), tomorrow.getUTCMonth(), tomorrow.getUTCDate(), 0, 20)).toISOString();
    const wake = (number: number, agent: string, conversation: WakeDto["conversation"], due_at: string, every: string | null, reason: string): WakeDto => ({
      number,
      agent_handle: agent,
      conversation,
      due_at,
      reason,
      created_at: new Date(now - 60_000).toISOString(),
      every,
    });
    const local = { id: "c-ch", kind: "channel", name: workspace.channelName, target: channel } as const;
    const soon = new Date(now + 42 * 60_000 + 30_000).toISOString();
    const longReason = "Check CI on main. " + "Report any new failures. ".repeat(8);
    const wakes = [
      wake(31, wren.handle, local, soon, "6h", longReason),
      wake(32, wren.handle, { id: "c-task", kind: "task", name: null, target: task.ref }, daily, "day@00:20", "Post the daily snapshot."),
      wake(33, wren.handle, local, soon, null, "Once only."),
      wake(34, workspace.agent.handle, local, soon, "1h", "Check the staging build."),
    ];
    const cancelled: string[] = [];
    const context = await browser.newContext({
      viewport: { width: 375, height: 812 }, isMobile: true, hasTouch: true, timezoneId: "Asia/Shanghai", serviceWorkers: "block",
    });
    try {
      await context.route("**/api/wakes", (route) => route.fulfill({ json: { wakes } }));
      await context.route("**/api/wakes/*/cancel", (route) => {
        const path = new URL(route.request().url()).pathname;
        cancelled.push(path);
        const index = wakes.findIndex((item) => path === `/api/wakes/${item.number}/cancel`);
        if (index < 0) return route.fulfill({ status: 404 });
        return route.fulfill({ json: { wake: wakes.splice(index, 1)[0] } });
      });
      const page = await context.newPage();
      await signIn(page);
      await page.goto(`${server.url}/#/manage?section=repeating-wakes`);
      const agents = page.locator("#manage-agents");
      await agents.getByRole("button", { name: `Edit @${wren.handle}` }).click();
      expect(await page.getByRole("heading", { name: "Repeating wakes" }).count()).toBe(0);
      await agents.getByRole("link", { name: "Open details" }).click();
      const overview = page.getByRole("tabpanel", { name: "Overview" });
      const section = overview.getByRole("region", { name: "Repeating wakes" });
      await section.waitFor();
      expect(await section.locator("li[data-wake]").count()).toBe(2);
      expect(await section.textContent()).toContain("Asia/Shanghai");

      const daily32 = section.locator('li[data-wake="32"]');
      expect(await daily32.textContent()).toContain("Every day at 08:20");
      await expect.poll(() => daily32.locator('[data-wake-place="task"]').textContent()).toBe(`${task.ref}Publish the daily snapshot`);
      const ci = section.locator('li[data-wake="31"]');
      expect(await ci.textContent()).toContain("Every 6 hours");
      expect(await ci.locator("time").textContent()).toMatch(/^in 4[12] min$/);
      const reason = ci.locator("[data-wake-reason]");
      const folded = (await reason.boundingBox())!.height;
      await ci.getByRole("button", { name: "Show all" }).click();
      expect((await reason.boundingBox())!.height).toBeGreaterThan(folded);
      await ci.getByRole("button", { name: "Show less" }).click();
      expect((await reason.boundingBox())!.height).toBe(folded);

      const callOff = ci.getByRole("button", { name: /^Call off wake 31/ });
      await callOff.click();
      expect(await ci.textContent()).toContain(`Only the agent can set this wake for ${channel} again.`);
      await ci.getByRole("button", { name: "Keep it" }).click();
      expect(cancelled).toEqual([]);
      await callOff.click();
      await ci.getByRole("button", { name: "Call it off" }).click();
      await ci.waitFor({ state: "detached" });
      expect(cancelled).toEqual(["/api/wakes/31/cancel"]);
      expect(await section.locator("li[data-wake]").count()).toBe(1);
      await daily32.getByRole("button", { name: /^Call off wake 32/ }).click();
      await daily32.getByRole("button", { name: "Call it off" }).click();
      await section.waitFor({ state: "detached" });
      expect(wakes.map((item) => item.number)).toEqual([33, 34]);

      await page.goto(`${server.url}/#/dm/${workspace.agent.handle}?details=1`);
      await section.getByText("Check the staging build.").waitFor();
      expect(await section.locator("li[data-wake]").count()).toBe(1);
    } finally {
      await context.close();
    }
  }, 45_000);

  it("refreshes an open Manage agent row's channels on healthy foreground resume (T-1743)", async ({
    web: { api, browser, server, signIn, workspace },
  }) => {
    const context = await browser.newContext({ viewport: { width: 1440, height: 990 }, serviceWorkers: "block" });
    try {
      const name = "resume-member-channel";
      const page = await context.newPage();
      await signIn(page);
      await page.goto(`${server.url}/#/manage?section=agents`, { waitUntil: "domcontentloaded" });
      const section = page.locator("#manage-agents");
      await section.getByRole("button", { name: `Edit @${workspace.agent.handle}`, exact: true }).click();
      await section.getByRole("link", { name: `#${workspace.channelName}`, exact: true }).waitFor({ timeout: 5_000 });

      await page.evaluate(`(() => {
        Object.defineProperty(document, "visibilityState", { configurable: true, value: "hidden" });
        document.dispatchEvent(new Event("visibilitychange"));
      })()`);
      await api("POST", "/api/channels", { name, private: false, members: [workspace.agent.handle] });
      await page.waitForTimeout(1_100);

      const agentsResumed = page.waitForResponse(
        (res) => new URL(res.url()).pathname === "/api/agents" && res.request().headers()["x-pier-cause"] === "resume",
        { timeout: 5_000 },
      );
      await page.evaluate(`(() => {
        Object.defineProperty(document, "visibilityState", { configurable: true, value: "visible" });
        document.dispatchEvent(new Event("visibilitychange"));
      })()`);
      await agentsResumed;
      await section.getByRole("link", { name: `#${name}`, exact: true }).waitFor({ timeout: 5_000 });
    } finally {
      await context.close();
    }
  }, 45_000);
});
