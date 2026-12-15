import type { Page } from "playwright";
import { expect } from "vitest";

import { setPassword } from "../packages/server/src/auth/passwords.ts";
import type { Email } from "../packages/server/src/email/sender.ts";
import { describeWeb, webTests } from "./web/harness.ts";

const PASSWORD = "correct horse battery";
const NEW_PASSWORD = "a brand new passphrase";

const sent: Email[] = [];
const it = webTests({ emailSender: { send: async (email) => void sent.push(email) } });

const signedIn = (page: Page) => page.waitForSelector('main header:visible, nav[aria-label="Conversations"]:visible');

/** The link in the newest email, once one arrives. */
async function newestLink(count: number): Promise<string> {
  await expect.poll(() => sent.length, { timeout: 10_000 }).toBe(count);
  const link = /https?:\/\/\S+/.exec(sent.at(-1)!.text)?.[0];
  if (link === undefined) throw new Error("no link in the email");
  return link;
}

describeWeb("Email and a forgotten password", () => {
  it("adds an address in Settings by its link, then sets a new password from the sign-in page by email", async ({
    web: { browser, database, server, workspace },
  }) => {
    const handle = workspace.owner.handle;
    await database.db.transaction((tx) => setPassword(tx, handle, PASSWORD));
    const signInWith = async (page: Page, password: string) => {
      await page.goto(server.url, { waitUntil: "domcontentloaded" });
      await page.fill("input#handle", handle);
      await page.fill("input#password", password);
      await page.getByRole("button", { name: /^Sign in$/ }).click();
    };
    const [desk, other] = await Promise.all([browser.newContext(), browser.newContext()]);
    try {
      const page = await desk.newPage();
      await signInWith(page, PASSWORD);
      await signedIn(page);
      await page.goto(`${server.url}/#/settings`);
      const section = page.getByRole("region", { name: "Sign-in" });
      await section.getByTestId("email-state").getByText(/^None\./).waitFor();
      await section.getByRole("button", { name: "Add" }).click();
      await section.getByLabel("Email address").fill("ada@example.com");
      await section.getByLabel("Your password").fill(PASSWORD);
      await section.getByRole("button", { name: "Send link" }).click();
      await section.getByTestId("email-sent").waitFor();
      expect(sent.at(-1)!.to).toBe("ada@example.com");

      const verifyLink = await newestLink(1);
      await page.goto(verifyLink);
      await page.getByRole("heading", { name: "Email address confirmed" }).waitFor();
      await page.getByRole("button", { name: "Continue to Pier" }).click();
      await signedIn(page);
      await page.goto(`${server.url}/#/settings`);
      await section.getByTestId("email-state").getByText("ada@example.com").waitFor();

      // Signed out elsewhere: forgot the password.
      const second = await other.newPage();
      await second.goto(server.url, { waitUntil: "domcontentloaded" });
      await second.getByRole("button", { name: "Forgot password?" }).click();
      await second.getByLabel("Handle or email address").fill(handle);
      await second.getByRole("button", { name: "Send link" }).click();
      await second.getByTestId("forgot-sent").waitFor();

      // A used link shows why; a newer link opened in the same tab replaces it.
      await second.goto(verifyLink);
      await second.getByRole("heading", { name: "Not confirmed" }).waitFor();
      await second.goto(await newestLink(2));
      await second.getByRole("heading", { name: "Set a new password" }).waitFor();
      await second.getByLabel("New password").fill(NEW_PASSWORD);
      await second.getByLabel("Type it again").fill(NEW_PASSWORD);
      await second.getByRole("button", { name: "Set password" }).click();
      await second.getByRole("heading", { name: "Password set" }).waitFor();
      await second.getByRole("button", { name: "Go to sign in" }).click();
      await signInWith(second, NEW_PASSWORD);
      await signedIn(second);

      // The first browser was signed out by the reset.
      await page.reload();
      await page.locator("input#handle").waitFor();
    } finally {
      await Promise.all([desk.close(), other.close()]);
    }
  }, 120_000);
});
