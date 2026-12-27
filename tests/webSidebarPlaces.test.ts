/** The desktop rail keeps all destinations in reach even when the conversation list has no room for a harbor. */
import { expect } from "vitest";

import type { RunsResponse } from "../packages/shared/src/protocol/index.ts";
import { describeWeb, webTest as it } from "./web/harness.ts";

const PLACES = 'nav[aria-label="Workspace tools"]';
// WebKit on a Mac moves focus to links only with Option held, as Safari does.
const NEXT = process.platform === "darwin" ? "Alt+Tab" : "Tab";

const run = (id: number, handle: string, runnerId: string): RunsResponse["runs"][number] => ({
  id: `00000000-0000-4000-8000-${String(id).padStart(12, "0")}`, agent_handle: handle, runner_id: runnerId,
  runner_name: "harbour", runtime: "claude", for_task: false, status: "running", conversation: null,
  started_at: new Date().toISOString(), side_question: { available: true },
});

describeWeb("Desktop sidebar places", () => {
  it("keeps the workspace tools on the rail with labels, focus, counts and a current page", async ({ web }) => {
    const { browser, server, signIn, workspace } = web;
    const context = await browser.newContext({ viewport: { width: 1366, height: 900 }, serviceWorkers: "block" });
    try {
      const page = await context.newPage();
      let runs: RunsResponse["runs"] = [];
      await page.route("**/api/runs", (route) => route.fulfill({ json: { runs, limits: [], queued: [], background: [] } satisfies RunsResponse }));
      await signIn(page);
      await page.goto(`${server.url}/#/c/${workspace.channelName}`);
      const places = page.locator(PLACES);
      const link = (name: string) => places.getByRole("link", { name: new RegExp(`^${name}\\b`) });

      await places.waitFor();
      const rail = page.locator(".sidebar-rail");
      const jump = page.getByRole("button", { name: "Jump to…" });
      const box = (await rail.boundingBox())!;
      expect(box.width).toBe(57);
      expect((await jump.boundingBox())!.x).toBeGreaterThanOrEqual(box.x + box.width);
      const bounds = await places.getByRole("link").evaluateAll((links) => links.map((el) => el.getBoundingClientRect().y));
      expect(bounds).toHaveLength(7);
      for (const [index, y] of bounds.entries()) expect(y).toBe(bounds[0]! + 38 * index);
      expect(await places.locator("[data-pier-icon]").evaluateAll((icons) => icons.map((icon) => icon.getAttribute("data-pier-icon"))))
        .toEqual(["runs", "scheduled", "computers", "usage", "recap", "manage", "settings"]);
      expect(await places.getByRole("link").allInnerTexts()).toEqual(["", "", "", "", "", "", ""]);
      for (const label of ["Runs", "Scheduled", "Computers", "Token usage", "Day recap", "Manage", "Settings"]) {
        expect(await places.getByRole("link", { name: label, exact: true }).count()).toBe(1);
      }

      // A count of Runs at work shows only above zero, two digits included.
      runs = Array.from({ length: 12 }, (_, index) => run(index + 1, workspace.agent.handle, workspace.runnerId));
      await page.reload();
      await expect.poll(() => places.getByRole("link", { name: "Runs, 12 at work" }).count()).toBe(1);
      expect(await link("Runs").innerText()).toBe("12");

      // Both hover and keyboard focus show the tool name.
      await link("Settings").hover();
      await page.getByText("Settings", { exact: true }).waitFor();
      await link("Runs").focus();
      await page.keyboard.press(NEXT);
      await page.getByText("Scheduled", { exact: true }).waitFor();
      await page.keyboard.press(NEXT);
      await page.getByText("Computers", { exact: true }).waitFor();
      await page.keyboard.press(NEXT);
      await page.getByText("Token usage", { exact: true }).waitFor();
      await page.keyboard.press(NEXT);
      await page.getByText("Day recap", { exact: true }).waitFor();
      await page.keyboard.press(NEXT);
      await page.mouse.move(900, 400);
      await page.keyboard.press("Enter");
      await expect.poll(() => new URL(page.url()).hash).toBe("#/manage");
      await expect.poll(() => link("Manage").getAttribute("aria-current")).toBe("page");

      await page.evaluate("document.activeElement.blur()");
      await link("Settings").hover();
      expect(await link("Manage").getAttribute("aria-current")).toBe("page");
      const underline = link("Manage").locator("[data-place-name]");
      expect(await underline.evaluate((el) => el.ownerDocument.defaultView?.getComputedStyle(el, "::after").content)).not.toBe("none");
      await page.mouse.move(900, 400);

      // The account row no longer repeats the place, and its menu keeps only account actions.
      const account = page.locator('nav[aria-label="Conversations"]').getByRole("button", { name: `@${workspace.owner.handle}` });
      expect(await account.innerText()).not.toContain("Manage");
      await account.click();
      const menu = page.getByRole("menu");
      await menu.waitFor();
      expect(await menu.getByRole("menuitem").allInnerTexts()).toEqual(expect.arrayContaining(["Download CLI", "Sign out"]));
      expect(await menu.getByRole("menuitem", { name: /^(Runs|Scheduled|Computers|Token usage|Manage|Settings)\b/ }).count()).toBe(0);
      expect(await page.evaluate("document.querySelector('[role=menu]').firstElementChild?.getAttribute('role')")).not.toBe("separator");
      await page.keyboard.press("Escape");
      await menu.waitFor({ state: "detached" });

      const harbor = page.locator(".sidebar-harbor");
      const scene = () => page.evaluate("getComputedStyle(document.querySelector('.sidebar-harbor'), '::after').content !== 'none'");
      const spare = (await harbor.boundingBox())!.height - 80;
      for (const [height, visible] of [[80, true], [79, false]] as const) {
        await page.setViewportSize({ width: 1366, height: 900 - spare - 80 + height });
        await expect.poll(async () => (await harbor.boundingBox())?.height).toBe(height);
        await expect.poll(scene).toBe(visible);
        await link("Settings").scrollIntoViewIfNeeded();
        expect(await link("Settings").isVisible()).toBe(true);
        expect(await rail.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);
        expect(await link("Manage").getAttribute("aria-current")).toBe("page");
      }
      // At a larger font size and the narrowest saved sidebar, both the tools and the account remain reachable.
      await page.evaluate("localStorage.setItem('pier.sidebarWidth', '200')");
      await page.reload();
      await page.evaluate("document.documentElement.style.fontSize = '18px'");
      await link("Runs").scrollIntoViewIfNeeded();
      await account.click();
      await menu.waitFor();
      expect(await rail.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);
    } finally {
      await context.close();
    }
  }, 60_000);
});
