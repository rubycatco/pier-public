import { expect } from "vitest";

import type { DocResponse } from "../packages/shared/src/protocol/index.ts";
import { describeWeb, webTest as it } from "./web/harness.ts";

const unavailable = { status: 403, json: { error: { code: "FORBIDDEN", message: "Read refused." } } };

describeWeb("Reading more and retrying", () => {
  it("keeps the first page of references when the next page fails", { timeout: 60_000 }, async ({ web: { api, browser, server, signIn } }) => {
    const { doc } = await api<DocResponse>("POST", "/api/docs", { title: "Mentioned", content: "Notes." });
    for (let i = 0; i < 11; i++) await api("POST", "/api/docs", { title: `Mention ${i}`, content: `See ${doc.ref}.` });
    const page = await browser.newPage({ serviceWorkers: "block" });
    try {
      await signIn(page);
      await page.goto(`${server.url}/#/d/${doc.ref}`, { waitUntil: "networkidle" });
      await page.locator("[data-references-entry]").first().click();
      const dialog = page.getByRole("dialog", { name: "Mentioned in" });
      const rows = dialog.locator("[data-ref-source]");
      const more = dialog.getByRole("button", { name: /Show more/ });
      await more.waitFor();
      expect(await rows.count()).toBe(10);
      await page.route(/\/api\/refs/, route => route.fulfill(unavailable), { times: 1 });
      await more.click();
      await dialog.getByText("Read refused.").waitFor();
      expect(await rows.count()).toBe(10);
      await more.click();
      await expect.poll(() => rows.count()).toBe(11);
      expect(await dialog.getByRole("alert").count()).toBe(0);
    } finally {
      await page.context().close();
    }
  });

  it("shows a failed email check and lets the user try again", { timeout: 60_000 }, async ({ web: { browser, server, signIn } }) => {
    const page = await browser.newPage({ serviceWorkers: "block" });
    try {
      await signIn(page);
      await page.route("**/auth/options", route => route.fulfill({ json: { email: true } }));
      let failed = true;
      await page.route("**/api/me/email", route => route.fulfill(failed ? unavailable : { json: { email: null } }));
      const refused = page.waitForResponse("**/api/me/email");
      await page.goto(`${server.url}/#/settings`);
      expect((await refused).status()).toBe(403);
      const region = page.getByRole("region", { name: "Sign-in" });
      await expect.poll(() => region.innerText()).toContain("Read refused.");
      failed = false;
      await region.getByRole("button", { name: "Retry", exact: true }).click();
      await region.getByTestId("email-state").getByText(/^None\./).waitFor();
    } finally {
      await page.context().close();
    }
  });
});
