/**
 * Manage › GitHub (T-887): the owner makes the webhook secret, registers the App from a link filled in with this
 * server's address, and sees when a delivery passes the check.
 */

import { createHmac } from "node:crypto";

import { expect } from "vitest";

import { describeWeb, webTest as it } from "./web/harness.ts";

const sign = (body: string, secret: string): string => "sha256=" + createHmac("sha256", secret).update(body).digest("hex");

describeWeb("Manage › GitHub", () => {
  it("makes a secret shown once, builds the registration link, shows a verified delivery, and disconnects", async ({ web: { browser, server, signIn } }) => {
    const context = await browser.newContext({ timezoneId: "UTC", viewport: { width: 1280, height: 900 }, serviceWorkers: "block" });
    const page = await context.newPage();
    try {
      await signIn(page);
      await page.goto(`${server.url}/#/manage?section=github`);
      const section = page.getByRole("region", { name: "GitHub" });
      await section.getByTestId("github-state").getByText("Not set up").waitFor();
      // The test server is on 127.0.0.1, which GitHub cannot reach.
      await section.getByTestId("github-unreachable").waitFor();
      await section.getByRole("button", { name: "Show the steps anyway" }).click();

      await section.getByRole("button", { name: "Make a secret" }).click();
      const secret = (await section.getByTestId("github-secret-value").textContent()) ?? "";
      expect(secret).toMatch(/^[0-9a-f]{64}$/);
      await section.getByTestId("github-state").getByText("Waiting").waitFor();

      await section.getByLabel("the organization").check();
      await expect.poll(() => section.getByTestId("github-register").count()).toBe(0);
      await section.getByRole("textbox", { name: "Organization name" }).fill("acme");
      const link = new URL((await section.getByTestId("github-register").getAttribute("href")) ?? "");
      expect(link.pathname).toBe("/organizations/acme/settings/apps/new");
      expect(link.searchParams.get("webhook_url")).toBe(`${server.url}/api/github/webhook`);
      expect(link.searchParams.get("public")).toBe("false");

      // GitHub's ping, signed with the secret, then a request signed with another.
      const body = JSON.stringify({ zen: "Design for failure." });
      const ping = await fetch(`${server.url}/api/github/webhook`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-github-event": "ping", "x-hub-signature-256": sign(body, secret) },
        body,
      });
      expect(ping.status).toBe(202);
      await section.getByRole("button", { name: "Check again" }).click();
      await section.getByTestId("github-state").getByText("Working").waitFor();
      await section.getByTestId("github-status").getByText("Last verified delivery just now.").waitFor();
      const forged = await fetch(`${server.url}/api/github/webhook`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-github-event": "ping", "x-hub-signature-256": sign(body, "another secret that is long") },
        body,
      });
      expect(forged.status).toBe(401);
      await section.getByRole("button", { name: "Check again" }).click();
      await section.getByTestId("github-rejected").waitFor();
      await section.getByTestId("github-state").getByText("Working").waitFor();

      // Switching sections keeps agent edits, but must discard the one-time secret and pending confirmation.
      await section.getByRole("button", { name: "Disconnect" }).click();
      await section.getByTestId("github-confirm").waitFor();
      await page.getByRole("navigation", { name: "Manage sections" }).getByRole("link", { name: "Agents" }).click();
      await section.getByRole("link", { name: "GitHub settings" }).click();
      await section.getByRole("button", { name: "Disconnect" }).waitFor();
      expect(await section.getByTestId("github-confirm").count()).toBe(0);
      expect(await section.getByTestId("github-secret-value").count()).toBe(0);

      // Shown once: not after the page is opened again.
      await page.reload();
      await section.getByTestId("github-state").getByText("Working").waitFor();
      expect(await section.getByTestId("github-secret-value").count()).toBe(0);

      await section.getByRole("button", { name: "Disconnect" }).click();
      await section.getByTestId("github-confirm").waitFor();
      await section.getByRole("button", { name: "Remove the secret" }).click();
      await section.getByTestId("github-state").getByText("Not set up").waitFor();
      const refused = await fetch(`${server.url}/api/github/webhook`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-github-event": "ping", "x-hub-signature-256": sign(body, secret) },
        body,
      });
      expect(refused.status).toBe(401);
    } finally {
      await context.close();
    }
  }, 45_000);
});
