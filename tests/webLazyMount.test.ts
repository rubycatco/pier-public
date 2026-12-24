import { expect } from "vitest";

import { describeWeb, webTest as it } from "./web/harness.ts";

describeWeb("A lazy page in WebKit (T-1644)", () => {
  it("keeps focus and local state when its parent renders again after loading", { timeout: 60_000 }, async ({
    web: { browser, signIn },
  }) => {
    const context = await browser.newContext({ serviceWorkers: "block", viewport: { width: 390, height: 844 } });
    try {
      const page = await context.newPage();
      // The import can finish after the wrapper checks the cache but before React renders its child.
      // Hide the synchronous shortcut until the Board mounts so React takes that path on every machine.
      let patched = false;
      await page.route(/\/assets\/shared-ui-[^/]+\.js$/, async (route) => {
        const response = await route.fetch();
        const source = await response.text();
        const body = source.replace(/[$\w]+\.getLoaded\(\)/, "(window.hideLoaded ? undefined : $&)");
        patched = body !== source;
        await route.fulfill({ response, body });
      });
      await signIn(page);
      expect(patched).toBe(true);
      await page.evaluate('window.hideLoaded = true; location.hash = "#/board"');
      const header = page.locator("main header");
      const filters = header.getByRole("button", { name: "Filters" });
      await filters.click();
      expect(await filters.getAttribute("aria-expanded")).toBe("true");
      await header.getByRole("button", { name: "New Task" }).focus();

      // Changing the view passes new props through the same LazySlot.
      await page.evaluate('window.hideLoaded = false; location.hash = "#/board?view=decisions"');
      await header.getByRole("button", { name: "Decisions", pressed: true }).waitFor();
      expect(await page.evaluate("document.activeElement?.title")).toBe("New Task");
      // Decisions with nothing waiting has nothing to filter (T-1750). The open filters are back with the Overview.
      await page.evaluate('location.hash = "#/board"');
      expect(await filters.getAttribute("aria-expanded")).toBe("true");
    } finally {
      await context.close();
    }
  });
});
