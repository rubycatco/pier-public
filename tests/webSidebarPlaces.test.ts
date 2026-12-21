/**
 * Five workspace icons in a row between the desktop sidebar's list and the account (T-1325). While the harbor shows
 * above it, the row sits on the harbor's water and a boat floats over one link at most: the one with keyboard focus,
 * else the one under the pointer, else the current page. With no room for the harbor it is a plain 36px row whose
 * current link is underlined, and it reaches no higher than its own top.
 */
import { expect } from "vitest";

import type { RunsResponse } from "../packages/shared/src/protocol/index.ts";
import { describeWeb, webTest as it } from "./web/harness.ts";

const PLACES = 'nav[aria-label="Workspace tools"]';
// WebKit on a Mac moves focus to links only with Option held, as Safari does.
const NEXT = process.platform === "darwin" ? "Alt+Tab" : "Tab";

interface PlaceState {
  readonly name: string;
  readonly current: boolean;
  readonly boat: boolean;
  readonly underline: boolean;
}

// The boat is a link's ::after and the underline its name's ::after; neither is in the accessibility tree.
const READ_PLACES = `((nav) => {
  const shows = (element) => {
    const style = getComputedStyle(element, "::after");
    return style.content !== "none" && style.display !== "none";
  };
  return [...nav.querySelectorAll(":scope > a")].map((link) => {
    const name = link.querySelector("[data-place-name]");
    return { name: link.getAttribute("href").slice(2), current: link.getAttribute("aria-current") === "page", boat: shows(link), underline: shows(name) };
  });
})(document.querySelector('${PLACES}'))`;

const run = (id: number, handle: string, runnerId: string): RunsResponse["runs"][number] => ({
  id: `00000000-0000-4000-8000-${String(id).padStart(12, "0")}`, agent_handle: handle, runner_id: runnerId,
  runner_name: "harbour", runtime: "claude", for_task: false, status: "running", conversation: null,
  started_at: new Date().toISOString(), side_question: { available: true },
});

describeWeb("Desktop sidebar places", () => {
  it("floats one boat over focus, pointer or the current page, and falls back to a plain row with no harbor", async ({ web }) => {
    const { browser, server, signIn, workspace } = web;
    const context = await browser.newContext({ viewport: { width: 1366, height: 900 }, serviceWorkers: "block" });
    try {
      const page = await context.newPage();
      let runs: RunsResponse["runs"] = [];
      await page.route("**/api/runs", (route) => route.fulfill({ json: { runs, limits: [], queued: [], background: [] } satisfies RunsResponse }));
      await signIn(page);
      await page.goto(`${server.url}/#/c/${workspace.channelName}`);
      const places = page.locator(PLACES);
      const read = () => page.evaluate(READ_PLACES) as Promise<PlaceState[]>;
      const boats = async () => (await read()).filter((place) => place.boat).map((place) => place.name);
      const link = (name: string) => places.getByRole("link", { name: new RegExp(`^${name}\\b`) });

      await expect.poll(() => places.getAttribute("class")).toContain("sidebar-wharf");
      expect((await places.boundingBox())?.height).toBe(42);
      expect(await places.locator("[data-pier-icon]").evaluateAll((icons) => icons.map((icon) => icon.getAttribute("data-pier-icon"))))
        .toEqual(["runs", "computers", "usage", "manage", "settings"]);
      expect(await places.getByRole("link").allInnerTexts()).toEqual(["", "", "", "", ""]);
      for (const label of ["Runs", "Computers", "Token usage", "Manage", "Settings"]) {
        expect(await places.getByRole("link", { name: label, exact: true }).count()).toBe(1);
      }
      expect(await boats()).toEqual([]);

      // A count of Runs at work shows only above zero, two digits included.
      runs = Array.from({ length: 12 }, (_, index) => run(index + 1, workspace.agent.handle, workspace.runnerId));
      await page.reload();
      await expect.poll(() => places.getByRole("link", { name: "Runs, 12 at work" }).count()).toBe(1);
      expect(await link("Runs").innerText()).toBe("12");

      // The pointer brings the boat; keyboard focus takes it away from the pointer.
      await link("Settings").hover();
      await page.getByText("Settings", { exact: true }).waitFor();
      expect(await boats()).toEqual(["settings"]);
      await link("Runs").focus();
      await page.keyboard.press(NEXT);
      await expect.poll(boats).toEqual(["computers"]);
      await page.getByText("Computers", { exact: true }).waitFor();
      await page.keyboard.press(NEXT);
      await expect.poll(boats).toEqual(["usage"]);
      await page.getByText("Token usage", { exact: true }).waitFor();
      await page.keyboard.press(NEXT);
      await expect.poll(boats).toEqual(["manage"]);
      await page.mouse.move(900, 400);
      expect(await boats()).toEqual(["manage"]);
      await page.keyboard.press("Enter");
      await expect.poll(() => new URL(page.url()).hash).toBe("#/manage");
      await expect.poll(() => link("Manage").getAttribute("aria-current")).toBe("page");

      // With focus and pointer gone, the boat stays over the current page instead of its underline.
      await page.evaluate("document.activeElement.blur()");
      await expect.poll(read).toEqual([
        { name: "runs", current: false, boat: false, underline: false },
        { name: "computers", current: false, boat: false, underline: false },
        { name: "usage", current: false, boat: false, underline: false },
        { name: "manage", current: true, boat: true, underline: false },
        { name: "settings", current: false, boat: false, underline: false },
      ]);
      await link("Settings").hover();
      expect(await read()).toEqual([
        { name: "runs", current: false, boat: false, underline: false },
        { name: "computers", current: false, boat: false, underline: false },
        { name: "usage", current: false, boat: false, underline: false },
        { name: "manage", current: true, boat: false, underline: true },
        { name: "settings", current: false, boat: true, underline: false },
      ]);
      await page.mouse.move(900, 400);

      // The account row no longer repeats the place, and its menu keeps only account actions.
      const account = page.locator('nav[aria-label="Conversations"]').getByRole("button", { name: `@${workspace.owner.handle}` });
      expect(await account.innerText()).not.toContain("Manage");
      await account.click();
      const menu = page.getByRole("menu");
      await menu.waitFor();
      expect(await menu.getByRole("menuitem").allInnerTexts()).toEqual(expect.arrayContaining(["Download CLI", "Sign out"]));
      expect(await menu.getByRole("menuitem", { name: /^(Runs|Computers|Token usage|Manage|Settings)\b/ }).count()).toBe(0);
      expect(await page.evaluate("document.querySelector('[role=menu]').firstElementChild?.getAttribute('role')")).not.toBe("separator");
      await page.keyboard.press("Escape");
      await menu.waitFor({ state: "detached" });

      // The row goes on the water exactly when the theme draws the harbor (80px), and keeps 36px in the layout either way.
      const harbor = page.locator(".sidebar-harbor");
      const scene = () => page.evaluate("getComputedStyle(document.querySelector('.sidebar-harbor'), '::after').content !== 'none'");
      const spare = (await harbor.boundingBox())!.height - 80;
      await page.setViewportSize({ width: 1366, height: 900 - spare });
      await expect.poll(async () => (await harbor.boundingBox())?.height).toBe(80);
      await expect.poll(() => places.getAttribute("class")).toContain("sidebar-wharf");
      expect(await scene()).toBe(true);

      // A window 1px shorter leaves no room for the harbor: a plain row, the underline back, no boat, no reach above it.
      await page.setViewportSize({ width: 1366, height: 899 - spare });
      await expect.poll(() => places.getAttribute("class")).not.toContain("sidebar-wharf");
      expect((await harbor.boundingBox())?.height).toBe(79);
      expect(await scene()).toBe(false);
      const box = (await places.boundingBox())!;
      expect(box.height).toBe(36);
      await link("Settings").hover();
      expect(await read()).toEqual([
        { name: "runs", current: false, boat: false, underline: false },
        { name: "computers", current: false, boat: false, underline: false },
        { name: "usage", current: false, boat: false, underline: false },
        { name: "manage", current: true, boat: false, underline: true },
        { name: "settings", current: false, boat: false, underline: false },
      ]);
      const above = `document.elementFromPoint(${box.x + box.width / 2}, ${box.y - 4})?.closest('${PLACES}') === null`;
      expect(await page.evaluate(above)).toBe(true);

      // The narrowest sidebar keeps every icon and the count on one line.
      await page.setViewportSize({ width: 1366, height: 900 });
      await page.evaluate("localStorage.setItem('pier.sidebarWidth', '200')");
      await page.reload();
      await expect.poll(() => places.getAttribute("class")).toContain("sidebar-wharf");
      const fits = `[...document.querySelectorAll("${PLACES.replaceAll('"', '\\"')} > a")].map((a) => {
        const name = a.querySelector("[data-place-name]");
        return name.getBoundingClientRect().width <= a.getBoundingClientRect().width && name.scrollWidth <= a.clientWidth;
      })`;
      expect(await page.evaluate(fits)).toEqual([true, true, true, true, true]);
    } finally {
      await context.close();
    }
  }, 60_000);

  it("holds the harbor and the row still across frames near the edge, at a root font size other than 16px", async ({ web }) => {
    const { browser, server, signIn } = web;
    const context = await browser.newContext({ viewport: { width: 1366, height: 900 }, serviceWorkers: "block" });
    try {
      const page = await context.newPage();
      await signIn(page);
      await page.goto(`${server.url}/#/manage`);
      const places = page.locator(PLACES);
      const harbor = page.locator(".sidebar-harbor");
      await expect.poll(() => places.getAttribute("class")).toContain("sidebar-wharf");
      await page.evaluate("document.documentElement.style.fontSize = '14px'");
      await expect.poll(async () => (await places.boundingBox())?.height).toBe(42);
      const height = (await harbor.boundingBox())!.height;
      // 25 frames of the harbor's height and the row's mode, read before each paint.
      const frames = `new Promise((resolve) => {
        const seen = [];
        const step = () => {
          const row = document.querySelector('${PLACES}');
          seen.push([document.querySelector(".sidebar-harbor").getBoundingClientRect().height, row.classList.contains("sidebar-wharf")]);
          if (seen.length < 25) requestAnimationFrame(step); else resolve(seen);
        };
        requestAnimationFrame(step);
      })`;
      // At 14px the harbor's height has a fraction; each window puts it within half a pixel of the target.
      for (const target of [77, 79, 80, 81, 83]) {
        const window = 900 - Math.round(height - target);
        const expected = height - (900 - window);
        await page.setViewportSize({ width: 1366, height: window });
        await expect.poll(async () => (await harbor.boundingBox())?.height).toBe(expected);
        const seen = (await page.evaluate(frames)) as [number, boolean][];
        expect(new Set(seen.map(String))).toEqual(new Set([String([expected, expected >= 80])]));
      }
    } finally {
      await context.close();
    }
  }, 60_000);
});
