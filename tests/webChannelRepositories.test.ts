import { expect } from "vitest";

import { conversations } from "../packages/server/src/db/schema.ts";
import { createActor } from "../packages/server/src/db/testing.ts";
import { appendMessage } from "../packages/server/src/messages/appendMessage.ts";
import { BY_SERVER } from "../packages/server/src/messages/byServer.ts";
import { writeChannelPulls } from "../packages/server/src/tasks/repoPulls.ts";
import type { ChannelsResponse } from "../packages/shared/src/protocol/index.ts";
import { describeWeb, webTests } from "./web/harness.ts";

// What a test makes, such as a channel by its name, would fail its second attempt on the same Pier.
const it = webTests({ ownPier: true });

describeWeb("Repositories in Channel Details (T-1346)", () => {
  it("retries an edit, opens adjacent daily threads on a phone and leaves them readable after removing both repositories", { timeout: 30_000 }, async ({
    web: { api, browser, database: { db }, server, signIn, workspace },
  }) => {
    const { channelName, channelId, ownerId, agent } = workspace;
    const url = `${server.url}/#/c/${channelName}`;
    const context = await browser.newContext({ isMobile: true, hasTouch: true, viewport: { width: 375, height: 812 }, serviceWorkers: "block" });
    try {
      const page = await context.newPage();
      await signIn(page);
      await page.goto(`${url}?details=1`);
      const section = page.getByRole("region", { name: "GitHub repositories" });
      await section.locator("summary").click();
      expect(await page.getByRole("region", { name: "Advisors" }).count()).toBe(0);
      const field = section.getByRole("textbox");
      const add = section.getByRole("button", { name: "Add" });
      const remove = (repo: string) => section.getByRole("button", { name: `Remove ${repo}` });
      await section.getByText(/even for private repositories/).waitFor();
      await field.fill("Acme/Shop");
      await section.locator("summary").tap();
      expect(await field.isVisible()).toBe(false);
      await section.locator("summary").tap();
      expect(await field.inputValue()).toBe("Acme/Shop");
      await page.route(`**/api/channels/${channelName}`, (route) => route.fulfill({
        status: 403, json: { error: { code: "FORBIDDEN", message: "Cannot change the repositories." } },
      }), { times: 1 });
      await add.tap();
      await section.getByRole("alert").waitFor();
      expect(await field.inputValue()).toBe("Acme/Shop");
      await add.tap();
      await remove("acme/shop").waitFor();
      await field.fill("acme/docs");
      await add.tap();
      await remove("acme/docs").waitFor();
      await expect.poll(() => field.inputValue()).toBe("");

      // Let the server write both roots and their updates. Neither root has a chat reply.
      const channel = (await db.select().from(conversations)).find((row) => row.id === channelId)!;
      const now = new Date();
      const title = `Quote @${agent.handle} and [a link](https://example.org/)`;
      const closed = { number: 24, title: "Bump rack", author: "bob", merged: false, closed_at: now.toISOString() };
      const merged = { ...closed, number: 21, title, author: "alice", merged: true };
      const oldLine = "Merged #18 Fix rounding, by alice.";
      for (const { repo, since } of channel.githubRepos) {
        const pulls = repo === "acme/shop" ? [merged, closed] : [closed];
        const written = await writeChannelPulls(db, { channelId, repo, since }, { repo, read: "all", pulls }, { now, askedAt: now, senderId: ownerId });
        if (repo === "acme/shop") {
          // A daily thread can contain lines from before and after the server started including URLs.
          const conversationId = written.find((id) => id !== channelId)!;
          await db.transaction((tx) => appendMessage(tx, {
            conversationId, senderId: ownerId, kind: "event", metadata: BY_SERVER, content: oldLine,
            wakeDepth: 0, countsUnread: false, breaksFreshness: false,
          }));
        }
      }
      await page.goto(url);
      await page.reload();
      const root = (repo: string) => page.locator("li[data-conv-seq]").filter({ hasText: `${repo}: pull requests` });
      const shop = root("acme/shop").locator("a[data-thread-trigger]");
      const docs = root("acme/docs").locator("a[data-thread-trigger]");
      expect(await shop.innerText()).toBe("3 updates");
      expect(await docs.innerText()).toBe("1 update");
      await shop.tap();
      const thread = page.locator('section[aria-label^="Thread under"]');
      await thread.locator("[data-thread-root-card]").getByText("Pier server").waitFor();
      const linked = thread.getByRole("link", { name: "#21", exact: true });
      expect(await linked.getAttribute("href")).toBe("https://github.com/acme/shop/pull/21");
      expect(await linked.getAttribute("target")).toBe("_blank");
      expect(await thread.innerText()).toContain(`Merged #21 ${title}, by alice.`);
      expect(await thread.innerText()).toContain(oldLine);
      expect(await thread.getByRole("link", { name: "#18", exact: true }).count()).toBe(0);
      const closedLink = thread.getByRole("link", { name: "#24", exact: true });
      expect(await closedLink.getAttribute("href")).toBe("https://github.com/acme/shop/pull/24");
      expect(await thread.innerText()).toContain("Closed #24 Bump rack without merging");
      expect(await thread.locator('li[data-conv-seq] [data-who], a[href^="https://example.org"]').count()).toBe(0);

      await page.goto(`${url}?details=1`);
      await section.locator("summary").tap();
      await remove("acme/shop").tap();
      await remove("acme/docs").tap();
      await expect.poll(() => section.getByRole("listitem").count()).toBe(0);
      const list = await api<ChannelsResponse>("GET", "/api/channels");
      expect(list.channels.find((each) => each.id === channelId)?.github_repos).toEqual([]);
      await page.goto(url);
      await docs.tap();
      await thread.locator("[data-thread-root-card]").getByText(/acme\/docs: pull requests/).waitFor();
      expect(await closedLink.getAttribute("href")).toBe("https://github.com/acme/docs/pull/24");
    } finally {
      await context.close();
    }
  });

  it("lists repositories without edit controls for a non-owner and hides the section on older servers", async ({
    web: { api, browser, database, server, signIn },
  }) => {
    const reader = await database.db.transaction((tx) => createActor(tx, "human", { role: "member" }));
    await api("POST", "/api/channels", { name: "projects", private: false, members: [reader.handle] });
    await api("PATCH", "/api/channels/projects", { github_repos: ["acme/shop"] });
    const context = await browser.newContext({ serviceWorkers: "block" });
    try {
      const page = await context.newPage();
      await signIn(page, reader.token);
      await page.goto(`${server.url}/#/c/projects?details=1`);
      const section = page.getByRole("region", { name: "GitHub repositories" });
      await section.locator("summary").click();
      await section.getByText("acme/shop").waitFor();
      expect(await section.locator("button,input").count()).toBe(0);
      await page.route("**/api/channels", async (route) => {
        const response = await route.fetch();
        const { channels } = await response.json() as ChannelsResponse;
        await route.fulfill({ response, json: { channels: channels.map(({ github_repos: _repos, ...channel }) => channel) } });
      });
      await page.reload({ waitUntil: "networkidle" });
      await page.getByRole("heading", { name: "Guide" }).waitFor();
      expect(await section.count()).toBe(0);
      expect(await page.getByRole("heading", { name: "Settings" }).count()).toBe(0);
    } finally {
      await context.close();
    }
  });
});
