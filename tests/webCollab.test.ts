import { expect } from "vitest";

import type { CollabEdgeDto, CollabResponse } from "../packages/shared/src/protocol/index.ts";
import { describeWeb, webTest as it } from "./web/harness.ts";

const edge = (from: string, to: string, mention: number): CollabEdgeDto =>
  ({ from, to, mention, dm: 0, task: 0, ask: 0, ask_open: 0, ask_waited_ms: 0 });
const item = (kind: "mention" | "ask", seq: number) => ({
  kind, at: "2026-12-12T14:00:00.000Z", target: "T-42", seq, ref: `T-42:${seq}`, task: "T-42",
  excerpt: `${kind} number ${seq}`, waited_ms: kind === "ask" ? 60_000 : null, open: false,
});

describeWeb("Collaboration map", () => {
  it("finds a participant on a phone and follows both directions over the same period", async ({ web }) => {
    const context = await web.browser.newContext({
      viewport: { width: 375, height: 812 },
      isMobile: true,
      hasTouch: true,
      colorScheme: "dark",
      serviceWorkers: "block",
    });
    const page = await context.newPage();
    const name = "a-very-long-release-coordinator";
    const actors = ["ada", name, ...Array.from({ length: 28 }, (_, i) => `agent-${i}`)].map((handle) => ({
      handle, display_name: handle, kind: "agent" as const,
    }));
    const data: CollabResponse = {
      since: "2026-12-05T15:00:00.000Z",
      until: "2026-12-12T15:00:00.000Z",
      actors,
      edges: [edge("ada", name, 22), edge(name, "ada", 5), ...actors.slice(2).map(({ handle }) => edge("ada", handle, 1))],
    };
    const requests: URLSearchParams[] = [];
    try {
      await web.signIn(page);
      await page.route("**/api/collab?**", (route) => route.fulfill({ json: data }));
      await page.route("**/api/collab/items?**", (route) => {
        const query = new URL(route.request().url()).searchParams;
        requests.push(query);
        return route.fulfill({ json: { ...Object.fromEntries(query), total: 0, items: [] } });
      });
      await page.goto(`${web.server.url}/#/collab`);
      await page.getByText("8 of 30 participants", { exact: false }).waitFor();
      expect(await page.locator("[data-collab-actor]").count()).toBe(8);
      await page.locator('button[aria-label="Focus on a participant"]').click();
      await page.getByRole("option", { name: `@${name}` }).click();
      const panel = page.getByRole("region", { name: `Dealings of @${name}` });
      await panel.getByRole("button", { name: /@ada/ }).first().click();
      await expect.poll(() => requests.length).toBe(1);
      await page.getByRole("button", { name: /The other way/ }).click();
      await expect.poll(() => requests.length).toBe(2);
      expect(requests.map((query) => Object.fromEntries(query))).toEqual([
        { since: data.since, until: data.until, from: name, to: "ada" },
        { since: data.since, until: data.until, from: "ada", to: name },
      ]);
      const box = await page.getByRole("heading", { name: `@ada → @${name} · 22` }).boundingBox();
      expect(box && box.x + box.width).toBeLessThanOrEqual(375);
      await page.getByRole("button", { name: "All lines" }).click();
      await page.getByRole("heading", { name: /Busiest connections/ }).waitFor();
      await page.route("**/api/collab?**", (route) => route.fulfill({ json: { ...data, actors: [], edges: [] } }));
      await page.getByRole("button", { name: "Today" }).click();
      await page.getByRole("heading", { name: "No visible interactions" }).waitFor();
    } finally {
      await context.close();
    }
  }, 90_000);

  it("orders my waits first and opens the precise direction behind a reply or a hidden line", async ({ web }) => {
    const context = await web.browser.newContext({ viewport: { width: 1440, height: 900 }, serviceWorkers: "block" });
    try {
      const page = await context.newPage();
      await web.signIn(page);
      const me = web.workspace.owner.handle;
      const names = [me, "fox", "ivy", ...Array.from({ length: 20 }, (_, i) => `agent-${i}`)];
      const data: CollabResponse = {
        since: "2026-12-05T15:00:00.000Z",
        until: "2026-12-12T15:00:00.000Z",
        actors: names.map((handle) => ({ handle, display_name: handle, kind: handle === me ? "human" : "agent" })),
        edges: [
          { ...edge("fox", me, 35), ask: 4, replies: { count: 3, median_ms: 42_000 }, ask_open: 1,
            oldest_open_ask: { task: "T-42", at: "2026-12-12T14:43:00.000Z" } },
          edge(me, "fox", 19),
          { ...edge("fox", "ivy", 7), ask: 1, ask_open: 1, oldest_open_ask: { task: "T-24", at: "2026-12-12T13:00:00.000Z" } },
          ...names.slice(3).map((handle) => edge("fox", handle, 1)),
        ],
      };
      await page.route("**/api/collab?**", (route) => route.fulfill({ json: data }));
      await page.route("**/api/collab/items?**", (route) => route.fulfill({ json: { total: 0, items: [] } }));
      await page.goto(`${web.server.url}/#/collab`);
      const waits = page.getByRole("link", { name: /Task is waiting/ });
      await waits.first().waitFor();
      expect(await waits.first().getAttribute("href")).toBe("#/t/T-42");
      expect(await waits.first().textContent()).toContain("17m");
      expect(await waits.last().getAttribute("href")).toBe("#/t/T-24");
      expect(await page.locator("[data-collab-actor]").count()).toBe(18);
      await page.getByRole("button", { name: /replied to 3 asks/ }).click();
      const detail = page.getByRole("region", { name: `@fox → @${me}` });
      await detail.getByText("3 replies · 42s median").waitFor();
      await detail.getByRole("button", { name: "All lines" }).click();
      const hidden = page.locator('[data-collab-edge="fox>agent-19"]');
      expect(await hidden.count()).toBe(0);
      await page.getByRole("button", { name: /@fox → @agent-19/ }).click();
      await hidden.waitFor();
      await page.getByRole("heading", { name: "@fox → @agent-19 · 1" }).waitFor();
    } finally {
      await context.close();
    }
  }, 90_000);

  it("shows an agent's dealings with me in its details, then with everyone, and remembers the choice", async ({ web }) => {
    const context = await web.browser.newContext({ viewport: { width: 1280, height: 800 }, serviceWorkers: "block" });
    try {
      const page = await context.newPage();
      await web.signIn(page);
      const me = web.workspace.owner.handle;
      const agent = web.workspace.agent.handle;
      const data: CollabResponse = {
        since: "2026-12-05T15:00:00.000Z",
        until: "2026-12-12T15:00:00.000Z",
        actors: [me, agent, "fox"].map((handle) => ({ handle, display_name: handle, kind: handle === me ? "human" : "agent" })),
        edges: [
          { ...edge(agent, me, 3), ask: 2, ask_open: 1, oldest_open_ask: { task: "T-42", at: "2026-12-12T14:00:00.000Z" } },
          { ...edge(me, agent, 1), task: 4 },
          edge("fox", agent, 6),
          edge("fox", me, 9),
        ],
      };
      const requests: Record<string, string>[] = [];
      let collab = data;
      await page.route("**/api/collab?**", (route) => route.fulfill({ json: collab }));
      await page.route("**/api/collab/items?**", (route) => {
        const query = Object.fromEntries(new URL(route.request().url()).searchParams);
        requests.push(query);
        const items = query.from === agent ? [item("ask", 9), item("mention", 7), item("ask", 5)] : [];
        return route.fulfill({ json: { ...query, total: items.length, items } });
      });
      await page.goto(`${web.server.url}/#/dm/${agent}?details=1`);
      await page.locator("#agent-tab-collab").click();
      const out = page.getByRole("button", { name: new RegExp(`@${agent} → you`) });
      await out.getByText("3 @ · 2 asks").waitFor();
      expect(await out.getAttribute("aria-pressed")).toBe("true");
      await page.getByRole("button", { name: new RegExp(`you → @${agent}`) }).getByText("1 @ · 4 Tasks").waitFor();
      await page.getByRole("link", { name: "T-42:9" }).waitFor();
      expect(requests).toEqual([{ since: data.since, until: data.until, from: agent, to: me }]);
      await page.getByRole("button", { name: "@ 3" }).click();
      await expect.poll(() => page.getByRole("link", { name: /^T-42:/ }).count()).toBe(1);
      expect(await page.getByRole("link", { name: "T-42:7" }).getAttribute("href")).toContain("T-42");

      await page.getByRole("button", { name: "Everyone" }).click();
      const partners = page.getByRole("region", { name: `Who @${agent} dealt with` });
      await partners.getByText("2 partners").waitFor();
      await partners.getByRole("button", { name: /@fox/ }).click();
      await page.getByRole("button", { name: new RegExp(`@fox → @${agent}`) }).getByText("6 @").waitFor();

      await page.reload();
      await page.locator("#agent-tab-collab").click();
      await partners.getByText("2 partners").waitFor();
      expect(await page.getByRole("button", { name: "Everyone" }).getAttribute("aria-pressed")).toBe("true");

      collab = { ...data, edges: [edge("fox", me, 9)] };
      await page.getByRole("button", { name: "With me" }).click();
      await page.getByRole("button", { name: "Refresh" }).click();
      await page.getByText(`No mentions, DMs, Tasks or asks between @${agent} and you in the last 7 days.`).waitFor();
    } finally {
      await context.close();
    }
  }, 90_000);
});
