import { expect } from "vitest";

import { describeWeb, webTest } from "./web/harness.ts";

describeWeb("the errors a page throws (T-1604)", () => {
  webTest("are kept with their words, but for a request that failed and was handled", async ({ web: { browser, pageErrors, signIn } }) => {
    const context = await browser.newContext({ serviceWorkers: "block" });
    try {
      const page = await context.newPage();
      await signIn(page);
      expect(pageErrors.take()).toEqual([]);

      await page.route("**/api/probe", (route) => route.abort());
      await page.evaluate("fetch('/api/probe').catch(() => undefined)");
      await page.evaluate("setTimeout(() => { throw new Error('thrown later') }, 0); undefined");
      await page.evaluate("void Promise.reject(new Error('rejected')); undefined");
      await page.evaluate("void fetch('/api/probe'); undefined");
      const seen: string[] = [];
      await expect
        .poll(() => {
          seen.push(...pageErrors.take());
          return seen.length;
        })
        .toBe(3);
      expect(seen.map((error) => error.split("\n")[0]).toSorted()).toEqual([
        "Error: thrown later",
        "Unhandled Promise Rejection: Error: rejected",
        "Unhandled Promise Rejection: TypeError: Load failed",
      ]);
    } finally {
      await context.close();
    }
  }, 60_000);

  webTest("do not fail a test that said to expect them", async ({ web: { browser, pageErrors, signIn } }) => {
    pageErrors.expect(/on purpose/);
    const page = await browser.newPage();
    await signIn(page);
    await page.evaluate("setTimeout(() => { throw new Error('on purpose') }, 0); undefined");
    await page.evaluate("new Promise((done) => setTimeout(done, 100))");
    await page.close();
  }, 60_000);

  webTest.fails("fail any other test, though the page still shows what it looked for", async ({ web: { browser, signIn } }) => {
    const page = await browser.newPage();
    await signIn(page);
    await page.evaluate("setTimeout(() => { throw new Error('nobody expected this') }, 0); undefined");
    await page.evaluate("new Promise((done) => setTimeout(done, 100))");
    await page.close();
  }, 60_000);

  // Without `takeRoutesDownOnClose` it passes too, but the run fails: vitest counts the handler's error against all of it.
  webTest("do not come from a request still in its route as the page closes (T-1609)", async ({ web: { browser, server } }) => {
    const context = await browser.newContext({ serviceWorkers: "block" });
    const page = await context.newPage();
    const asked = Promise.withResolvers<void>();
    const closed = Promise.withResolvers<void>();
    let error: unknown;
    await page.route("**/api/version", async (route) => {
      const response = await route.fetch();
      asked.resolve();
      await closed.promise;
      try {
        await response.json();
      } catch (thrown) {
        error = thrown;
        throw thrown;
      }
    });
    await page.goto(server.url, { waitUntil: "domcontentloaded" });
    await page.evaluate("void fetch('/api/version').catch(() => undefined); undefined");
    await asked.promise;
    await context.close();
    closed.resolve();
    await expect.poll(() => String(error)).toContain("disposed");
  }, 60_000);
});
