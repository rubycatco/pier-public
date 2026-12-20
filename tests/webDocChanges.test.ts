import type { Locator, Request } from "playwright";
import { expect } from "vitest";

import { SEEN_DOC_VERSION_HEADER, type DocResponse } from "../packages/shared/src/protocol/index.ts";
import { describeWeb, webTest as it } from "./web/harness.ts";

const unchanged = Array.from({ length: 6 }, (_, index) => `Unchanged paragraph ${index + 1}.`).join("\n\n");

describeWeb("A Doc's changes since an earlier version", () => {
  for (const phone of [false, true]) {
    it(`compares versions on ${phone ? "a phone" : "desktop"}, counts a new version seen only once its changes show, and returns to the text`, async ({ web }) => {
      const { api, browser, server, signIn, workspace } = web;
      const { doc } = await api<DocResponse>("POST", "/api/docs", {
        title: "Release", content: `## Timing\n\nShip on Monday.\n\n${unchanged}\n\n## Checks\n\nRun the tests.\n`,
      });
      const { doc: single } = await api<DocResponse>("POST", "/api/docs", { title: "Notes", content: "One version only.\n" });
      const path = `/api/docs/${doc.ref}`;
      const agent = workspace.agent.token;
      await api("POST", `${path}/edits`, { edits: [{ old_text: "Monday", new_text: "Friday" }] }, agent);
      await api("POST", `${path}/edits`, { edits: [{ old_text: "Run the tests.", new_text: "Run the tests.\n\nThen tag the release." }] });

      const context = await browser.newContext({
        serviceWorkers: "block",
        viewport: phone ? { width: 375, height: 812 } : { width: 1280, height: 800 },
        isMobile: phone,
        hasTouch: phone,
      });
      try {
        const page = await context.newPage();
        const press = (target: Locator) => phone ? target.tap() : target.click();
        await signIn(page);
        // Versions the page said it showed, by either path that moves the Doc's read cursor.
        const seen: number[] = [];
        page.on("request", (request: Request) => {
          if (request.url().endsWith(`${path}/read`)) seen.push((request.postDataJSON() as { version?: number }).version ?? 0);
          const header = request.headers()[SEEN_DOC_VERSION_HEADER];
          if (request.url().includes(`${path}/comments`) && header !== undefined) seen.push(Number(header));
        });
        let failing = true;
        await page.route((url) => url.pathname === path && url.searchParams.has("version"), async (route) => {
          if (failing) await route.fulfill({ status: 500, json: { error: { code: "INTERNAL", message: "Try again." } } });
          else await route.continue();
        });

        await page.goto(`${server.url}/#/d/${single.ref}`, { waitUntil: "networkidle" });
        await page.getByText("One version only.").waitFor();
        expect(await page.getByRole("group", { name: /what changed in it/ }).count()).toBe(0);

        await page.goto(`${server.url}/#/d/${doc.ref}`, { waitUntil: "networkidle" });
        const views = page.getByRole("group", { name: `Show ${doc.ref}'s text or what changed in it` });
        const text = views.getByRole("button", { name: "Text" });
        const changes = views.getByRole("button", { name: "Changes" });
        await page.getByText("Then tag the release.").waitFor();
        expect(await text.getAttribute("aria-pressed")).toBe("true");
        await expect.poll(() => seen.includes(3)).toBe(true);

        // The earlier version fails to load: a new version arriving meanwhile is not counted as seen.
        await press(changes);
        const section = page.locator("[data-doc-changes]");
        await section.getByText("Could not load v2: Try again.").waitFor();
        seen.length = 0;
        await api("POST", `${path}/edits`, { edits: [{ old_text: "Then tag", new_text: "Then sign and tag" }] }, agent);
        await section.getByText("Changes to v4 since").waitFor();
        await page.waitForTimeout(500);
        expect(seen.filter((version) => version >= 4)).toEqual([]);

        failing = false;
        await press(section.getByRole("button", { name: "Try again" }));
        // Still since v2, the version before the one shown when Changes opened.
        await section.getByText("1 change", { exact: true }).waitFor();
        expect(await section.locator("ins").allTextContents()).toEqual(["Then sign and tag the release."]);
        await expect.poll(() => seen.includes(4)).toBe(true);

        // Against the first version: each change under its section, unchanged blocks between them folded.
        await press(section.getByRole("combobox", { name: "Compare with version" }));
        await press(page.getByRole("option", { name: "v1" }));
        await section.getByText("2 changes").waitFor();
        expect(await section.locator("del").allTextContents()).toEqual(["Monday"]);
        expect(await section.locator("ins").allTextContents()).toEqual(["Friday", "Then sign and tag the release."]);
        const hunks = section.locator("[data-doc-change]");
        expect(await hunks.count()).toBe(2);
        expect(await hunks.nth(0).getByText("Timing", { exact: true }).isVisible()).toBe(true);
        expect(await hunks.nth(1).getByText("Checks", { exact: true }).isVisible()).toBe(true);
        const folded = section.getByRole("button", { name: "Show 6 unchanged blocks" });
        await press(folded);
        await section.getByText("Unchanged paragraph 3.").waitFor();
        expect(await page.evaluate("document.documentElement.scrollWidth <= window.innerWidth")).toBe(true);

        // Back in the text at the change, with the text's own marks and headings.
        await press(hunks.nth(1).getByRole("button", { name: "Show in text" }));
        await page.locator("[data-doc-highlighted='true']", { hasText: "Then sign and tag the release." }).waitFor();
        expect(await text.getAttribute("aria-pressed")).toBe("true");
        expect(await section.count()).toBe(0);
        expect(await page.getByRole("heading", { name: "Checks" }).isVisible()).toBe(true);
      } finally {
        await context.close();
      }
    }, 90_000);
  }

  it("places a removal in its own section and leaves Changes for a section link", async ({ web }) => {
    const { api, browser, server, signIn } = web;
    const releases = Array.from({ length: 16 }, (_, index) => `## Release ${index + 1}\n\nEntry ${index + 1}.\n\n${"This release passed its checks. ".repeat(30)}`);
    const { doc } = await api<DocResponse>("POST", "/api/docs", {
      title: "Release log", content: `## First\n\nDrop this.\n\n## Last\n\n${releases.join("\n\n")}\n`,
    });
    await api("POST", `/api/docs/${doc.ref}/edits`, { edits: [{ old_text: "Drop this.\n\n## Last", new_text: "## Last" }] });
    const context = await browser.newContext({ viewport: { width: 1280, height: 800 }, serviceWorkers: "block" });
    try {
      const page = await context.newPage();
      await signIn(page);
      await page.goto(`${server.url}/#/d/${doc.ref}`, { waitUntil: "networkidle" });
      const views = page.getByRole("group", { name: `Show ${doc.ref}'s text or what changed in it` });
      const text = views.getByRole("button", { name: "Text" });
      const section = page.locator("[data-doc-changes]");
      const prose = page.locator(".doc-prose");

      // Only the paragraph under First went: the change belongs to First, and the text opens there.
      await views.getByRole("button", { name: "Changes" }).click();
      const hunk = section.locator("[data-doc-change]");
      await hunk.getByText("First", { exact: true }).waitFor();
      expect(await hunk.locator("del").allTextContents()).toEqual(["Drop this."]);
      await hunk.getByRole("button", { name: "Show in text" }).click();
      await prose.locator("[data-doc-highlighted='true']", { hasText: "First" }).waitFor();
      expect(await prose.locator("[data-doc-highlighted='true']", { hasText: "Last" }).count()).toBe(0);

      // A link to a section, followed while Changes show, opens the text at that section.
      await views.getByRole("button", { name: "Changes" }).click();
      await hunk.waitFor();
      await page.evaluate(`location.hash = "#/d/${doc.ref}?section=release-12"`);
      const heading = prose.getByRole("heading", { name: "Release 12" });
      await heading.waitFor();
      expect(await text.getAttribute("aria-pressed")).toBe("true");
      expect(await section.count()).toBe(0);
      await expect.poll(async () => (await heading.boundingBox())!.y).toBeLessThan(100);
      expect((await heading.boundingBox())!.y).toBeGreaterThan(0);
    } finally {
      await context.close();
    }
  }, 90_000);
});
