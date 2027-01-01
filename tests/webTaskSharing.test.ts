/**
 * Sharing new Tasks between computers, on the page in WebKit (T-2512): the switch in a computer's details changes only
 * once its owner has read what that means, and says what is missing while it does nothing.
 *
 * No daemon is connected here, so which repositories a computer lists, and the other computer, are played by the routes
 * below. The switch itself is the server's own.
 */

import type { Page } from "playwright";
import { expect } from "vitest";

import type { MeResponse, RunnerDto, RunnerResponse, RunnersResponse } from "../packages/shared/src/protocol/index.ts";
import { describeWeb, webTest as it } from "./web/harness.ts";

const NAME = "studio-mini";
const OTHER = "laptop";
const ready = { status: "ok" as const, models: [] };

/** What is listed on the two, and whether the other one shares. */
interface World {
  readonly here: Partial<RunnerDto>;
  readonly other: Partial<RunnerDto>;
}

async function play(page: Page, now: World): Promise<void> {
  const connected = { online: true, accepts_work: true, runtimes: { claude: ready, codex: ready } };
  const as = (runner: RunnerDto): RunnerDto => ({ ...runner, ...connected, ...now.here });
  await page.route((url) => url.pathname === "/api/runners", async (route) => {
    const response = await route.fetch();
    const json = (await response.json()) as RunnersResponse;
    const [first] = json.runners;
    const other = { ...first!, ...connected, id: "5e000000-0000-4000-8000-0000000000cc", name: OTHER, agents: [], ...now.other };
    await route.fulfill({ response, json: { ...json, runners: [...json.runners.map(as), other] } });
  });
  await page.route((url) => /^\/api\/runners\/[^/]+$/.test(url.pathname), async (route) => {
    const response = await route.fetch();
    if (!response.ok()) return route.fulfill({ response });
    await route.fulfill({ response, json: { runner: as(((await response.json()) as RunnerResponse).runner) } });
  });
}

describeWeb("sharing new Tasks between computers", () => {
  it.beforeAll(async ({ web: { api, workspace } }) => {
    await api("PATCH", `/api/runners/${workspace.runnerId}`, { name: NAME });
  }, 60_000);

  it("turns on once its owner confirmed, says where Tasks can start, and turns off again", async ({ web: { api, browser, server, signIn, workspace } }) => {
    const context = await browser.newContext({ viewport: { width: 390, height: 844 }, serviceWorkers: "block" });
    const page = await context.newPage();
    const open = async () => ((await api("GET", "/api/runners")) as RunnersResponse).runners[0]?.open;
    try {
      await play(page, { here: { repositories: ["pier", "webapp"] }, other: { open: true, repositories: ["pier"], disabled_runtimes: ["claude"] } });
      await signIn(page);
      await page.goto(`${server.url}/#/computers?pane=computer:${workspace.runnerId}`);
      const sharing = page.getByRole("region", { name: `Sharing new Tasks on ${NAME}` });
      await sharing.getByText("Off", { exact: true }).waitFor();
      await sharing.getByText(/do not start here/).waitFor();

      const turnOn = sharing.getByRole("button", { name: `Turn on sharing new Tasks on ${NAME}` });
      const question = sharing.getByRole("group");
      await turnOn.click();
      const asked = await question.textContent();
      expect(asked).toContain("read and change the agent's entire memory");
      expect(asked).toContain("This computer and laptop both list pier.");
      expect(asked).toContain("laptop can run only Codex Tasks. Claude is off there.");
      await question.getByRole("button", { name: "Cancel" }).click();
      await question.waitFor({ state: "detached" });
      expect(await open()).toBe(false);

      await turnOn.click();
      await question.getByRole("button", { name: "Turn on sharing", exact: true }).click();
      await sharing.getByText("On", { exact: true }).waitFor();
      await question.waitFor({ state: "detached" });
      await sharing.getByText("This computer and laptop both list pier.").waitFor();
      expect(await sharing.getByText("No effect yet").count()).toBe(0);
      expect(await open()).toBe(true);
      await expect.poll(() => page.evaluate("document.activeElement?.getAttribute('aria-label')")).toBe(`Turn off sharing new Tasks on ${NAME}`);

      await sharing.getByRole("button", { name: `Turn off sharing new Tasks on ${NAME}` }).click();
      expect(await question.textContent()).toContain("Tasks already begun here still come back here until they are done.");
      await question.getByRole("button", { name: "Turn off sharing", exact: true }).click();
      await sharing.getByText("Off", { exact: true }).waitFor();
      expect(await open()).toBe(false);
    } finally {
      await context.close();
      await api("PATCH", `/api/runners/${workspace.runnerId}`, { open: false });
    }
  }, 45_000);

  it("stays as it was when the change is not saved, and says what is missing while it does nothing", async ({ web: { api, browser, server, signIn, workspace } }) => {
    const context = await browser.newContext({ viewport: { width: 1280, height: 800 }, serviceWorkers: "block" });
    const page = await context.newPage();
    try {
      await play(page, { here: { repositories: ["webapp"] }, other: { open: true, repositories: ["pier"] } });
      let refused = 0;
      await page.route((url) => /^\/api\/runners\/[^/]+$/.test(url.pathname), (route) => {
        if (route.request().method() !== "PATCH" || refused > 0) return route.fallback();
        refused += 1;
        return route.fulfill({ status: 500, json: { error: { code: "INTERNAL", message: "The database is away." } } });
      });
      await signIn(page);
      await page.goto(`${server.url}/#/computers?pane=computer:${workspace.runnerId}`);
      const sharing = page.getByRole("region", { name: `Sharing new Tasks on ${NAME}` });
      const card = page.locator("li.computer-card").filter({ has: page.getByRole("button", { name: `Details of ${NAME}` }) });
      await sharing.getByRole("button", { name: `Turn on sharing new Tasks on ${NAME}` }).click();
      const confirm = sharing.getByRole("group").getByRole("button", { name: "Turn on sharing", exact: true });
      await confirm.click();
      await page.getByText("The database is away.").first().waitFor();
      expect(refused).toBe(1);
      await expect.poll(() => confirm.isEnabled()).toBe(true);
      expect(await sharing.getByText("Off", { exact: true }).count()).toBe(1);
      expect(await card.getByText("Shares new Tasks").count()).toBe(0);

      await confirm.click();
      await sharing.getByText("On", { exact: true }).waitFor();
      await sharing.getByText("No effect yet").waitFor();
      await sharing.getByText("No repository is listed on both this computer and laptop. Here: webapp. On laptop: pier. Add one to ~/.pier/task-repos.json so that both list it.").waitFor();
      await card.getByText("Shares new Tasks").waitFor();
    } finally {
      await context.close();
      await api("PATCH", `/api/runners/${workspace.runnerId}`, { open: false });
    }
  }, 45_000);

  it("has no button for who is not an owner, and shows nothing on a server that does not know it", async ({ web: { browser, server, signIn, workspace } }) => {
    const context = await browser.newContext({ viewport: { width: 390, height: 844 }, serviceWorkers: "block" });
    const page = await context.newPage();
    const now: { here: Partial<RunnerDto>; other: Partial<RunnerDto> } = { here: { open: true, repositories: [] }, other: { open: true, repositories: ["pier"] } };
    try {
      await play(page, now);
      // The server lists computers for nobody else on this page, so the page is told that the owner is a member.
      await page.route((url) => url.pathname === "/api/me", async (route) => {
        const response = await route.fetch();
        const json = (await response.json()) as MeResponse;
        await route.fulfill({ response, json: { ...json, actor: { ...json.actor, role: "member" } } });
      });
      await signIn(page);
      await page.goto(`${server.url}/#/computers?pane=computer:${workspace.runnerId}`);
      const sharing = page.getByRole("region", { name: `Sharing new Tasks on ${NAME}` });
      await sharing.getByText("On", { exact: true }).waitFor();
      await sharing.getByText(/This computer lists no repository that Tasks can start in/).waitFor();
      expect(await sharing.getByRole("button").count()).toBe(0);

      now.here = { open: undefined, repositories: undefined };
      await page.reload();
      await page.getByText("Task slots per runtime").waitFor();
      expect(await sharing.count()).toBe(0);
    } finally {
      await context.close();
    }
  }, 45_000);
});
