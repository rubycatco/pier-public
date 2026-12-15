import type { Page } from "playwright";
import { expect } from "vitest";

import { setPassword } from "../packages/server/src/auth/passwords.ts";
import { base32Decode, stepAt, totpCode } from "../packages/server/src/auth/totp.ts";
import * as schema from "../packages/server/src/db/schema.ts";
import { describeWeb, webTest as it } from "./web/harness.ts";

const PASSWORD = "correct horse battery";
const PHONE = { viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true } as const;

const signedIn = (page: Page) => page.waitForSelector('main header:visible, nav[aria-label="Conversations"]:visible');

/** The code the app would show `steps` steps from now. */
const codeFor = (secret: string, steps = 0): string => totpCode(base32Decode(secret)!, stepAt(new Date()) + steps);

describeWeb("Two-factor sign-in", () => {
  it("turns on in Settings on a phone, then signs in with a code or a recovery code, renews with a code, and turns off", async ({
    web: { browser, database, server, workspace },
  }) => {
    const handle = workspace.owner.handle;
    await database.db.transaction((tx) => setPassword(tx, handle, PASSWORD));
    const signInWithPassword = async (page: Page) => {
      await page.goto(server.url, { waitUntil: "domcontentloaded" });
      await page.fill("input#handle", handle);
      await page.fill("input#password", PASSWORD);
      await page.getByRole("button", { name: /^Sign in$/ }).click();
    };
    const contexts = await Promise.all([browser.newContext(PHONE), browser.newContext(PHONE), browser.newContext(PHONE)]);
    const [phone, other, later] = contexts;
    try {
      // Another device, signed in before: turning it on signs it out.
      const otherPage = await other!.newPage();
      await signInWithPassword(otherPage);
      await signedIn(otherPage);

      const page = await phone!.newPage();
      await signInWithPassword(page);
      await signedIn(page);
      await page.goto(`${server.url}/#/settings`);
      const section = page.getByRole("region", { name: "Sign-in" });
      await section.getByText(/^Off\./).waitFor();
      await section.getByRole("button", { name: "Turn on" }).click();
      await section.getByText(/signs you out of Pier in every other browser/).waitFor();
      await section.getByRole("button", { name: "Continue" }).click();
      await section.getByTestId("two-factor-qr").waitFor();
      const secret = (await section.getByTestId("two-factor-secret").innerText()).replaceAll(" ", "");
      expect(secret).toMatch(/^[A-Z2-7]{32}$/);
      // The panel fits the phone: nothing scrolls sideways.
      expect(await page.evaluate("document.documentElement.scrollWidth - document.documentElement.clientWidth")).toBeLessThanOrEqual(0);

      await section.getByLabel("Code from the app").fill(codeFor(secret));
      await section.getByLabel("Your password").fill("a wrong password");
      await section.getByRole("button", { name: "Turn on" }).click();
      await section.getByRole("alert").filter({ hasText: "Wrong password." }).waitFor();
      await section.getByLabel("Your password").fill(PASSWORD);
      await section.getByRole("button", { name: "Turn on" }).click();
      const list = section.getByTestId("two-factor-recovery-codes");
      await list.waitFor();
      const codes = (await list.locator("li").allInnerTexts()).map((code) => code.trim());
      expect(codes).toHaveLength(10);
      await section.getByRole("button", { name: "I saved them" }).click();
      await section.getByText("10 recovery codes left.", { exact: false }).waitFor();

      await otherPage.reload();
      await otherPage.locator("input#handle").waitFor();

      // A password alone now asks for a code; Back forgets the password.
      const second = await later!.newPage();
      await signInWithPassword(second);
      await second.getByRole("heading", { name: "Two-factor sign-in" }).waitFor();
      await second.getByRole("button", { name: "Back" }).click();
      expect(await second.locator("input#password").inputValue()).toBe("");
      await second.fill("input#password", PASSWORD);
      await second.getByRole("button", { name: /^Sign in$/ }).click();
      await second.locator("input#code").fill("000000" === codeFor(secret, 1) ? "111111" : "000000");
      await second.getByRole("button", { name: "Verify" }).click();
      await second.getByRole("alert").filter({ hasText: "That code is not right." }).waitFor();
      // The step that turned it on is used: the next one signs in.
      await second.locator("input#code").fill(codeFor(secret, 1));
      await second.getByRole("button", { name: "Verify" }).click();
      await signedIn(second);

      // The token is no way around it either; a recovery code does instead of the app.
      await otherPage.getByRole("button", { name: /API token/i }).click();
      await otherPage.fill("input#token", workspace.owner.token);
      await otherPage.getByRole("button", { name: /^Sign in$/ }).click();
      await otherPage.getByRole("heading", { name: "Two-factor sign-in" }).waitFor();
      await otherPage.getByRole("button", { name: "Use a recovery code" }).click();
      await otherPage.locator("input#code").fill(codes[0]!.toLowerCase());
      await otherPage.getByRole("button", { name: "Verify" }).click();
      await signedIn(otherPage);
      await otherPage.goto(`${server.url}/#/settings`);
      await otherPage.getByRole("region", { name: "Sign-in" }).getByText("9 recovery codes left.", { exact: false }).waitFor();

      // Signing in again before the sign-in ends takes a code too; Cancel keeps the current sign-in.
      await database.db.update(schema.webSessions).set({ expiresAt: new Date(Date.now() + 3 * 24 * 60 * 60 * 1_000 - 60_000) });
      await page.goto(`${server.url}/#/c/${workspace.channelName}`);
      const notice = page.getByRole("status").filter({ hasText: "Your sign-in on this device ends in 3 days" });
      await expect.poll(async () => {
        await page.evaluate(`document.dispatchEvent(new Event("visibilitychange", { bubbles: true }))`);
        return notice.count();
      }, { timeout: 15_000, interval: 1_000 }).toBe(1);
      await notice.getByRole("button", { name: "Sign in again" }).click();
      await notice.getByPlaceholder(`Password for @${handle}`).fill(PASSWORD);
      await notice.getByRole("button", { name: /^Sign in$/ }).click();
      await notice.getByLabel("Two-factor code").waitFor();
      await notice.getByRole("button", { name: "Cancel" }).click();
      await notice.getByRole("button", { name: "Sign in again" }).click();
      await notice.getByPlaceholder(`Password for @${handle}`).fill(PASSWORD);
      await notice.getByRole("button", { name: /^Sign in$/ }).click();
      await notice.getByRole("button", { name: "Use a recovery code" }).click();
      await notice.getByLabel("Two-factor code").fill(codes[1]!);
      await notice.getByRole("button", { name: "Verify" }).click();
      await notice.waitFor({ state: "detached" });

      // Turning it off takes a code.
      await page.goto(`${server.url}/#/settings`);
      await section.getByText("8 recovery codes left.", { exact: false }).waitFor();
      await section.getByRole("button", { name: "Turn off" }).click();
      await section.getByRole("button", { name: "Use a recovery code" }).click();
      await section.getByLabel("Code", { exact: true }).fill(codes[2]!);
      await section.getByRole("button", { name: "Turn off" }).click();
      await section.getByText(/^Off\./).waitFor();
    } finally {
      await Promise.all(contexts.map((context) => context.close()));
    }
  }, 120_000);
});
