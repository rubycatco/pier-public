/** Signing a computer's Codex or Grok Build in by a one-time code, from its usage card on a phone (T-2266, T-2289). */

import type { BrowserContext, Page } from "playwright";
import { expect } from "vitest";

import type { LimitResetBody, RuntimeCatalogDto, RuntimeLoginDto, RuntimeUsageDto } from "../packages/shared/src/protocol/index.ts";
import { describeWeb, webTest as it } from "./web/harness.ts";

const LINK = "https://auth.openai.com/codex/device";
const NOTE = "Device code sign-in must be allowed in your ChatGPT security settings.";
const SIGNED_OUT: RuntimeUsageDto = { status: "reauth_required", reason: "Codex is not signed in on this computer." };
const on = (account: string, used: number, resets = 0): RuntimeUsageDto => ({
  status: "available",
  account,
  plan: "plus",
  rate_limited: false,
  windows: [{ label: "Codex · 1 week", used_ratio: used }],
  limit_resets: { available: resets },
});

const onGrok = (account: string, used: number): RuntimeUsageDto => ({ status: "available", account, plan: "SuperGrok", rate_limited: false, windows: [{ label: "Grok · 1 week", used_ratio: used }] });

/** A computer whose Codex signs in as the test says: what the server would answer, and what the page asked it. */
class Computer {
  readonly runtime: string;
  /** What its daemon says the runtime offers. */
  offers: RuntimeCatalogDto = { status: "ok", models: [] };
  /** What the runtime says to show beside the code. */
  note: string | undefined = NOTE;
  link = LINK;
  /** When its usage was last read, where that is not now. */
  readAt: string | undefined;
  /** Why the last refresh got no usage: the server goes on answering with the one before. */
  refreshFailed: { readonly status: "reauth_required"; readonly reason: string } | undefined;
  constructor(runtime = "codex") {
    this.runtime = runtime;
  }

  login: RuntimeLoginDto | null = null;
  usage: RuntimeUsageDto = SIGNED_OUT;
  /** What the next request for a code gets. */
  next: () => RuntimeLoginDto = () => this.waiting();
  /** The page does not hear what became of its request for a code: a phone put it to sleep, or the server restarted. */
  lost: "asleep" | "restart" | undefined;
  /** How many reads of the sign-in fail from now on. */
  failing = 0;
  /** Each request to begin a sign-in or cancel one, and each for the accounts magpie keeps. */
  readonly asked: string[] = [];
  /** Each request to spend a limit reset, as it came. */
  readonly attempts: LimitResetBody[] = [];
  /** Names the account its usage is of, as a server does that asks for it with a reset. */
  ref: string | undefined;
  /** Why the server refuses to spend a reset, when it does. */
  refusal: string | undefined;
  /** Its usage cannot be read from now on: the server is away, or answers with the last read and says why. */
  unread: "away" | "kept" | undefined;
  readonly #held = new Map<string, Promise<void>>();
  #count = 0;

  /** The next answer about `what` is as things are when it is asked for, and comes when the test lets it go. */
  hold(what: "usage" | "refresh" | "login" | "spend"): () => void {
    const { promise, resolve } = Promise.withResolvers<void>();
    this.#held.set(what, promise);
    return resolve;
  }

  async #letGo(what: string): Promise<void> {
    const held = this.#held.get(what);
    this.#held.delete(what);
    await held;
  }

  waiting(): RuntimeLoginDto {
    this.#count += 1;
    return {
      id: `login-${this.#count}`,
      status: "waiting",
      verification_url: this.link,
      user_code: `WXYZ-1000${this.#count}`,
      expires_at: new Date(Date.now() + 14.5 * 60_000).toISOString(),
      note: this.note,
    };
  }

  end(login: Omit<RuntimeLoginDto, "id">): void {
    this.login = { id: this.login?.id ?? "", ...login };
  }

  async serve(context: BrowserContext): Promise<void> {
    await context.route((url) => url.pathname === "/api/runners", async (route) => {
      const response = await route.fetch();
      const json = (await response.json()) as { runners: Record<string, unknown>[] };
      const mini = { name: "mini", online: true, accepts_work: true, runtimes: { [this.runtime]: this.offers } };
      await route.fulfill({ response, json: { ...json, runners: json.runners.map((runner) => ({ ...runner, ...mini })) } });
    });
    await context.route((url) => /\/runtime-(usage|accounts|logins)\//.test(url.pathname), async (route) => {
      const method = route.request().method();
      const { pathname, search } = new URL(route.request().url());
      const [, , , runner_id = "", what = "", runtime = "", id] = pathname.split("/");
      const about = { runner_id, runtime: this.runtime };
      if (what === "runtime-usage" && method === "POST") {
        this.attempts.push(route.request().postDataJSON() as LimitResetBody);
        await this.#letGo("spend");
        if (this.refusal !== undefined) return route.fulfill({ status: 409, json: { error: { code: "LIMIT_RESET_REFUSED", message: this.refusal } } });
        return route.fulfill({ json: { outcome: "unknown", settled: false, message: "No answer yet." } });
      }
      if (what === "runtime-usage") {
        const json = { ...about, read_at: this.readAt ?? new Date().toISOString(), can_redeem: true, account_ref: this.ref, usage: this.usage, ...(this.unread === "kept" && { refresh_failed: { status: "unavailable", reason: "Codex was too slow.", at: new Date().toISOString() } }), ...(this.refreshFailed !== undefined && { refresh_failed: { ...this.refreshFailed, at: new Date().toISOString() } }) };
        await this.#letGo(search === "" ? "usage" : "refresh");
        if (this.unread === "away") return route.fulfill({ status: 503, json: { error: { code: "RUNNER_UNAVAILABLE", message: "The computer is not connected." } } });
        return route.fulfill({ json });
      }
      if (what === "runtime-accounts") {
        this.asked.push(`accounts ${runtime}`);
        return route.fulfill({ json: { runner_id, runtime, outcome: "listed", accounts: [] } });
      }
      if (method === "GET" && this.failing > 0) {
        this.failing -= 1;
        return route.fulfill({ status: 503, json: { error: { code: "INTERNAL", message: "Away." } } });
      }
      if (method !== "GET") this.asked.push(id === undefined ? method : `${method} ${id}`);
      if (method === "POST" && this.lost === "asleep") return route.abort();
      if (method === "POST" && this.lost === "restart") {
        return route.fulfill({ status: 503, json: { error: { code: "RUNNER_UNAVAILABLE", message: "The server is restarting. Try again in a moment." } } });
      }
      if (method === "POST") this.login = this.next();
      if (method === "DELETE" && this.login?.id === id && this.login?.status === "waiting") this.end({ status: "cancelled" });
      const json = { ...about, login: this.login };
      if (method === "GET") await this.#letGo("login");
      return route.fulfill({ json });
    });
  }
}

const PHONE = { viewport: { width: 375, height: 812 }, isMobile: true, hasTouch: true, serviceWorkers: "block" } as const;

/** The reader comes back to the page. */
const comeBack = (page: Page) => page.evaluate("document.dispatchEvent(new Event('visibilitychange', { bubbles: true }))");

/** The card in the computer's pane, by its address: a phone that puts the page away opens it by that again. */
async function openCard(page: Page, url: string, runnerId: string, name = "Codex") {
  await page.goto(`${url}/#/computers?pane=limits:${runnerId}`);
  return page.locator("[data-side-pane]").getByRole("article", { name: `${name} usage` });
}

describeWeb("signing Codex in by a code", () => {
  it("signs in a computer with one press, over a page that was reloaded meanwhile", async ({ web: { browser, server, signIn, workspace } }) => {
    const context = await browser.newContext(PHONE);
    const computer = new Computer();
    await computer.serve(context);
    const page = await context.newPage();
    await page.addInitScript("Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: async (text) => { window.copied = text; } } })");
    try {
      await signIn(page);
      const card = await openCard(page, server.url, workspace.runnerId);
      await card.getByText("Codex is not signed in on this computer.").waitFor();
      expect(await page.getByRole("article", { name: "Codex usage" }).count()).toBe(1);

      // An attempt to spend a reset of the account before, whose outcome this tab did not see.
      const pendingKey = `pier.limitReset.${workspace.runnerId}.codex`;
      await page.evaluate(`sessionStorage.setItem("${pendingKey}", "11111111-1111-4111-8111-111111111111")`);

      await card.getByRole("button", { name: "How this works" }).click();
      await card.getByText(/^To sign in to another account, Codex on mini asks for a one-time code/).waitFor();
      expect(await card.getByText(/magpie/).count()).toBe(0);
      expect(computer.asked).toEqual([]);
      await card.getByRole("button", { name: "Sign in", exact: true }).click();

      const step = card.getByRole("region", { name: "Sign in to Codex" });
      await step.getByText("WXYZ-10001").waitFor();
      await step.getByText("Sign in to Codex on mini").waitFor();
      await step.getByText("The code works for another 14 minutes.").waitFor();
      await step.getByText(`${NOTE} In ChatGPT, open Settings → Security.`).waitFor();
      expect(await step.getByRole("link", { name: "Open ChatGPT" }).getAttribute("href")).toBe(LINK);
      await step.getByRole("button", { name: "Copy code" }).click();
      await step.getByRole("button", { name: "Copied" }).waitFor();
      expect(await page.evaluate("window.copied")).toBe("WXYZ-10001");

      // Back from the browser, where a phone may have put the page away: the same code, without asking for one.
      await page.reload();
      await step.getByText("WXYZ-10001").waitFor();
      expect(computer.asked).toEqual(["POST"]);
      expect(await page.evaluate("JSON.stringify([location.href, { ...localStorage }, { ...sessionStorage }])")).not.toMatch(/WXYZ|codex\/device/);

      computer.usage = on("bob@example.com", 0.04);
      computer.end({ status: "signed_in", email: "bob@example.com", plan: "plus" });
      await card.getByText("Codex on mini is signed in to bob@example.com.").waitFor();
      // The card reads the account there is now by itself.
      await card.getByText("4%").waitFor();
      await card.getByText("bob@example.com", { exact: true }).waitFor();
      expect(await page.getByRole("article", { name: "Codex usage" }).count()).toBe(1);
      // It is not tried again on the new account.
      expect(await page.evaluate(`sessionStorage.getItem("${pendingKey}")`)).toBeNull();
      await card.getByRole("button", { name: "Close" }).click();
      await card.getByRole("button", { name: "Sign in to another account" }).waitFor();
      expect(computer.asked).toEqual(["POST"]);

      // How it ended was told once: a page opened later has nothing to say of it.
      await page.reload();
      await card.getByText("4%").waitFor();
      expect(await card.getByText(/is signed in to/).count()).toBe(0);
    } finally {
      await context.close();
    }
  }, 60_000);

  it("gives the reason of a failure and another code, and cancels the one it shows", async ({ web: { browser, server, signIn, workspace } }) => {
    const context = await browser.newContext(PHONE);
    const computer = new Computer();
    computer.usage = on("ada@example.com", 0.27, 1);
    await computer.serve(context);
    const page = await context.newPage();
    try {
      await signIn(page);
      const card = await openCard(page, server.url, workspace.runnerId);
      await card.getByText("27%").waitFor();

      // Refused before there was a code.
      computer.next = () => ({ id: "refused", status: "failed", message: "It is not installed on this machine." });
      await card.getByRole("button", { name: "Sign in to another account" }).click();
      await card.getByText("It is not installed on this machine.").waitFor();

      computer.next = () => computer.waiting();
      await card.getByRole("button", { name: "Get a new code" }).click();
      const step = card.getByRole("region", { name: "Sign in to Codex" });
      await step.getByText("WXYZ-10001").waitFor();
      await step.getByText(/in place of ada@example\.com/).waitFor();
      // Whose reset it would be is not known until this is over.
      const reset = card.getByRole("button", { name: "Use a reset" });
      expect(await reset.isDisabled()).toBe(true);
      await card.getByText("Not while Codex is being signed in.").waitFor();
      computer.end({ status: "failed", message: "Nobody confirmed the code in time." });
      await card.getByText("Nobody confirmed the code in time.").waitFor();
      await expect.poll(() => reset.isEnabled()).toBe(true);

      await card.getByRole("button", { name: "Get a new code" }).click();
      await step.getByText("WXYZ-10002").waitFor();
      await step.getByRole("button", { name: "Cancel" }).click();
      await card.getByText("Sign-in cancelled.").waitFor();
      expect(computer.asked).toEqual(["POST", "POST", "POST", "DELETE login-2"]);
      await card.getByRole("button", { name: "Sign in to another account" }).waitFor();
    } finally {
      await context.close();
    }
  }, 60_000);

  it("finds a code whose request got no answer, and how one ended that it first saw expired", async ({ web: { browser, server, signIn, workspace } }) => {
    const context = await browser.newContext(PHONE);
    const computer = new Computer();
    computer.usage = on("ada@example.com", 0.27);
    await computer.serve(context);
    const page = await context.newPage();
    try {
      await signIn(page);
      const card = await openCard(page, server.url, workspace.runnerId);
      await card.getByText("27%").waitFor();
      computer.lost = "asleep";
      await card.getByRole("button", { name: "Sign in to another account" }).click();
      await expect.poll(() => computer.asked).toEqual(["POST"]);
      // The server says that there is none until the computer has its code.
      await card.getByText("Asking Codex on mini for a code…").waitFor();
      await page.waitForTimeout(500);
      computer.login = computer.waiting();
      await card.getByText("WXYZ-10001").waitFor();
      expect(computer.asked).toEqual(["POST"]);

      // Opened anew after the code has expired, and before the computer has said how it ended.
      computer.login = { id: "login-9", status: "waiting", message: "The code has expired. Waiting for the computer." };
      await page.evaluate("sessionStorage.clear()");
      await page.reload();
      await card.getByText("The code has expired. Waiting for the computer.").waitFor();
      computer.usage = on("bob@example.com", 0.04);
      computer.end({ status: "signed_in", email: "bob@example.com" });
      await card.getByText("Codex on mini is signed in to bob@example.com.").waitFor();
      await card.getByText("4%").waitFor();
      await card.getByRole("button", { name: "Close" }).click();

      // A server that goes away says so, and the computer keeps the sign-in: its code comes from the next server.
      computer.lost = "restart";
      await card.getByRole("button", { name: "Sign in to another account" }).click();
      await card.getByText("The server is restarting. Try again in a moment.").waitFor();
      computer.failing = 1;
      computer.login = computer.waiting();
      await card.getByText("WXYZ-10002").waitFor();
      expect(await card.getByText(/The server is restarting/).count()).toBe(0);
      expect(computer.asked).toEqual(["POST", "POST"]);
    } finally {
      await context.close();
    }
  }, 60_000);

  it("spends no reset on an account signed in elsewhere, and follows its own through a server that is away", async ({ web: { browser, server, signIn, workspace } }) => {
    const context = await browser.newContext(PHONE);
    const computer = new Computer();
    computer.usage = on("ada@example.com", 0.27, 1);
    await computer.serve(context);
    const page = await context.newPage();
    try {
      await signIn(page);
      const card = await openCard(page, server.url, workspace.runnerId);
      await card.getByText("27%").waitFor();
      await card.getByRole("button", { name: "Use a reset" }).click();

      // Another device signed Codex in to Bob meanwhile, which this page has not heard of.
      computer.login = { id: "elsewhere", status: "signed_in", email: "bob@example.com" };
      computer.usage = on("bob@example.com", 0.04, 1);
      await card.getByRole("button", { name: "Spend a reset" }).click();
      await page.getByText(/^Codex on mini may be on another account now/).first().waitFor();
      await card.getByText("4%").waitFor();
      expect(await card.getByRole("button", { name: "Spend a reset" }).count()).toBe(0);
      expect(await card.getByText(/is signed in to/).count()).toBe(0);
      expect(computer.attempts).toEqual([]);

      // Nor does what was begun on one account go on when the page is come back to on another; what is begun on the
      // account shown does, however often the same end is read.
      const reset = card.getByRole("button", { name: "Use a reset" });
      const spend = card.getByRole("button", { name: "Spend a reset" });
      await reset.click();
      await spend.waitFor();
      computer.login = { id: "elsewhere-2", status: "signed_in", email: "dan@example.com" };
      computer.usage = on("dan@example.com", 0.06, 1);
      await comeBack(page);
      await card.getByText("6%").waitFor();
      expect(await spend.count()).toBe(0);
      await reset.click();
      for (let time = 0; time < 2; time += 1) {
        const read = page.waitForResponse(/runtime-logins/);
        await comeBack(page);
        await read;
      }
      await page.waitForTimeout(300);
      expect(await spend.isEnabled()).toBe(true);

      // One that waits is found again, however often the server fails to say so first.
      computer.login = computer.waiting();
      await comeBack(page);
      await card.getByText("WXYZ-10001").waitFor();
      computer.failing = 3;
      await page.reload();
      await card.getByText("Asking Pier how the sign-in stands…").waitFor();
      expect(await reset.isDisabled()).toBe(true);
      await card.getByText("WXYZ-10001").waitFor();

      // Once it has ended, a server that restarted and knows nothing of it does not bring its code back.
      computer.usage = on("cleo@example.com", 0.08, 1);
      computer.end({ status: "signed_in", email: "cleo@example.com" });
      await card.getByText("Codex on mini is signed in to cleo@example.com.").waitFor();
      await card.getByText("8%").waitFor();
      computer.login = null;
      const read = page.waitForResponse(/runtime-logins/);
      await comeBack(page);
      await read;
      await page.waitForTimeout(300);
      expect(await card.getByText("WXYZ-10001").count()).toBe(0);
      expect(await card.getByText("Codex on mini is signed in to cleo@example.com.").count()).toBe(1);
      expect(await reset.isEnabled()).toBe(true);
    } finally {
      await context.close();
    }
  }, 60_000);

  it("spends no reset on a late word that nobody signed in", async ({ web: { browser, server, signIn, workspace } }) => {
    const context = await browser.newContext(PHONE);
    const computer = new Computer();
    computer.usage = on("ada@example.com", 0.27, 1);
    await computer.serve(context);
    const page = await context.newPage();
    try {
      await signIn(page);
      const card = await openCard(page, server.url, workspace.runnerId);
      const reset = card.getByRole("button", { name: "Use a reset" });
      const spend = card.getByRole("button", { name: "Spend a reset" });
      const asksFirst = async (): Promise<() => Promise<void>> => {
        const letGo = computer.hold("login");
        const asking = page.waitForRequest(/runtime-logins/);
        await spend.click();
        await asking;
        return async () => {
          const late = page.waitForResponse(/runtime-logins/);
          letGo();
          await late;
          await page.waitForTimeout(500);
        };
      };

      // The page hears of another account before it hears that there was none.
      await reset.click();
      const old = await asksFirst();
      computer.login = { id: "elsewhere", status: "signed_in", email: "bob@example.com" };
      computer.usage = on("bob@example.com", 0.04, 1);
      await comeBack(page);
      await card.getByText("4%").waitFor();
      await page.getByText("No reset was spent").first().waitFor();
      await expect.poll(() => reset.isEnabled()).toBe(true);
      await old();
      expect(computer.attempts).toEqual([]);
      expect(await card.getByText("bob@example.com").count()).toBe(1);
      expect(await reset.isEnabled()).toBe(true);

      // The card is closed meanwhile, and another attempt made in the next one: only that one is ever sent.
      await reset.click();
      const older = await asksFirst();
      await page.evaluate("location.hash = '#/computers'");
      await expect.poll(() => card.count()).toBe(0);
      await page.evaluate(`location.hash = '#/computers?pane=limits:${workspace.runnerId}'`);
      await reset.click();
      await spend.click();
      await card.getByText("No answer yet.").waitFor();
      await older();
      expect(computer.attempts).toHaveLength(1);
      await card.getByRole("button", { name: "Try that attempt again" }).click();
      await expect.poll(() => computer.attempts.length).toBe(2);
      expect(computer.attempts[1]).toEqual(computer.attempts[0]);
      // Its server names no account, and would refuse a request that does.
      expect(Object.keys(computer.attempts[0]!)).toEqual(["idempotency_key"]);
    } finally {
      await context.close();
    }
  }, 60_000);

  it("spends a reset only on the account it was confirmed on, also when tried again", async ({ web: { browser, server, signIn, workspace } }) => {
    const context = await browser.newContext(PHONE);
    const computer = new Computer();
    computer.usage = on("ada@example.com", 0.27, 1);
    computer.ref = "ref-ada";
    await computer.serve(context);
    const page = await context.newPage();
    try {
      await signIn(page);
      const card = await openCard(page, server.url, workspace.runnerId);
      const reset = card.getByRole("button", { name: "Use a reset" });
      const spend = card.getByRole("button", { name: "Spend a reset" });
      const again = card.getByRole("button", { name: "Try that attempt again" });
      const shows = async (account: string, percent: number): Promise<void> => {
        computer.usage = on(`${account}@example.com`, percent / 100, 1);
        computer.ref = `ref-${account}`;
        await card.getByRole("button", { name: "Refresh" }).click();
        await card.getByText(`${percent}%`).waitFor();
      };

      // Read again on the same account, the question stands; on another it is withdrawn.
      await reset.click();
      await shows("ada", 28);
      expect(await spend.count()).toBe(1);
      await shows("bob", 4);
      expect(await spend.count()).toBe(0);
      expect(computer.attempts).toEqual([]);

      // No answer: the same attempt, whatever account the card shows since, also in a page that was loaded anew.
      await reset.click();
      await spend.click();
      await card.getByText("No answer yet.").waitFor();
      await shows("cleo", 8);
      await again.click();
      await expect.poll(() => computer.attempts.length).toBe(2);
      await page.reload();
      await again.click();
      await expect.poll(() => computer.attempts.length).toBe(3);
      const [first] = computer.attempts;
      expect(first?.account_ref).toBe("ref-bob");
      expect(computer.attempts).toEqual([first, first, first]);

      // One that an earlier version of the page kept has only its key, and is not given the account shown now.
      const old = "0b5cf1f6-3a52-4c1e-9d0a-5a1f8f1c2d3e";
      await page.evaluate(`sessionStorage.setItem("pier.limitReset.${workspace.runnerId}.codex", "${old}")`);
      await page.reload();
      await again.click();
      await expect.poll(() => computer.attempts.length).toBe(4);
      expect(computer.attempts[3]).toEqual({ idempotency_key: old });
    } finally {
      await context.close();
    }
  }, 60_000);

  it("asks anew, on the account there is now, after the server refused a reset", async ({ web: { browser, server, signIn, workspace } }) => {
    const context = await browser.newContext(PHONE);
    context.setDefaultTimeout(10_000);
    const computer = new Computer();
    computer.usage = on("ada@example.com", 0.27, 1);
    computer.ref = "ref-ada";
    await computer.serve(context);
    const page = await context.newPage();
    try {
      await signIn(page);
      const card = await openCard(page, server.url, workspace.runnerId);
      const reset = card.getByRole("button", { name: "Use a reset" });
      const spend = card.getByRole("button", { name: "Spend a reset" });
      const kept = () => page.evaluate(`sessionStorage.getItem("pier.limitReset.${workspace.runnerId}.codex")`);
      await reset.click();

      // Another device signs Codex in to Bob while the request is on its way. The page hears of it with the refusal, and
      // drops the read of the usage it has begun, which here never ends.
      const letGo = computer.hold("spend");
      await spend.click();
      await expect.poll(() => computer.attempts.length).toBe(1);
      computer.refusal = "Codex on mini is on another account now. Nothing was spent.";
      computer.usage = on("bob@example.com", 0.04, 1);
      computer.ref = "ref-bob";
      computer.login = { id: "elsewhere", status: "signed_in", email: "bob@example.com" };
      computer.hold("usage");
      letGo();
      await card.getByText("4%").waitFor();
      await card.getByText(`${computer.refusal} Check the account shown above before you spend a reset.`).waitFor();
      expect(await spend.count()).toBe(0);
      expect(await kept()).toBeNull();

      // Confirmed anew, it is sent: that sign-in does not call it off as well. The account there is now may be signed
      // out: why nothing was spent is still told, and no account to check.
      await reset.click();
      expect(await card.getByText(computer.refusal).count()).toBe(0);
      computer.usage = SIGNED_OUT;
      await spend.click();
      await card.getByText("Codex is not signed in on this computer.").waitFor();
      expect(await card.getByText(computer.refusal, { exact: true }).count()).toBe(1);
      computer.usage = on("cleo@example.com", 0.08, 1);
      computer.ref = "ref-cleo";
      await card.getByRole("button", { name: "Refresh" }).click();
      await expect.poll(() => reset.isEnabled()).toBe(true);

      computer.refusal = undefined;
      await reset.click();
      await spend.click();
      await card.getByText("No answer yet.").waitFor();
      expect(computer.attempts.map((attempt) => attempt.account_ref)).toEqual(["ref-ada", "ref-bob", "ref-cleo"]);
      expect(new Set(computer.attempts.map((attempt) => attempt.idempotency_key)).size).toBe(3);
      expect(await kept()).toBe(`${computer.attempts[2]!.idempotency_key} ref-cleo`);
    } finally {
      await context.close();
    }
  }, 60_000);

  it("spends no reset on what was read before a refusal, however often that is shown again", async ({ web: { browser, server, signIn, workspace } }) => {
    const context = await browser.newContext(PHONE);
    context.setDefaultTimeout(10_000);
    const computer = new Computer();
    computer.usage = on("ada@example.com", 0.27, 1);
    computer.ref = "ref-ada";
    await computer.serve(context);
    const page = await context.newPage();
    try {
      await signIn(page);
      const card = await openCard(page, server.url, workspace.runnerId);
      const reset = card.getByRole("button", { name: "Use a reset" });
      const spend = card.getByRole("button", { name: "Spend a reset" });
      const refresh = card.getByRole("button", { name: "Refresh" });
      const refusal = (computer.refusal = "Codex on mini is on another account now. Nothing was spent.");
      const held = async (says: string): Promise<void> => {
        await card.getByText(`${refusal} ${says}`).waitFor();
        expect(await card.getByText("27%").count()).toBe(1);
        expect(await reset.isDisabled()).toBe(true);
      };
      const reopen = async (): Promise<void> => {
        await page.evaluate("location.hash = '#/computers'");
        await expect.poll(() => card.count()).toBe(0);
        await page.evaluate(`location.hash = '#/computers?pane=limits:${workspace.runnerId}'`);
        await card.getByText("27%").waitFor();
      };
      const unread = "Couldn't read the current Codex account. Select Refresh to try again.";

      // The card is closed and opened again while it is read, and once that has failed.
      await reset.click();
      const letGo = computer.hold("usage");
      await spend.click();
      await held("Reading Codex's account again…");
      await reopen();
      await held("Reading Codex's account again…");
      computer.unread = "away";
      letGo();
      await held(unread);
      await reopen();
      await held(unread);

      // A refresh that reads nothing is answered with the last read, which says that a reset can be spent.
      computer.unread = "kept";
      await refresh.click();
      await card.getByText(/read nothing new: Codex was too slow\./).waitFor();
      await held(unread);
      await reopen();
      await held(unread);

      computer.unread = undefined;
      computer.usage = on("bob@example.com", 0.04, 1);
      computer.ref = "ref-bob";
      await refresh.click();
      await card.getByText(`${refusal} Check the account shown above before you spend a reset.`).waitFor();
      expect(await card.getByText("bob@example.com", { exact: true }).count()).toBe(1);
      computer.refusal = undefined;
      await reset.click();
      await spend.click();
      await card.getByText("No answer yet.").waitFor();
      expect(computer.attempts.map((attempt) => attempt.account_ref)).toEqual(["ref-ada", "ref-bob"]);
    } finally {
      await context.close();
    }
  }, 60_000);

  it("shows no usage read before a sign-in over that of the account there is now", async ({ web: { browser, server, signIn, workspace } }) => {
    const context = await browser.newContext(PHONE);
    const computer = new Computer();
    computer.usage = on("ada@example.com", 0.27, 1);
    computer.login = computer.waiting();
    await computer.serve(context);
    const page = await context.newPage();
    try {
      await signIn(page);
      const card = await openCard(page, server.url, workspace.runnerId);
      await card.getByText("WXYZ-10001").waitFor();
      const letGo = computer.hold("refresh");
      await card.getByRole("button", { name: "Refresh" }).click();
      await card.getByRole("button", { name: "Reading…" }).waitFor();
      // Also when the card was closed meanwhile, and another one hears how it ended.
      await page.evaluate("location.hash = '#/computers'");
      await expect.poll(() => card.count()).toBe(0);
      await page.evaluate(`location.hash = '#/computers?pane=limits:${workspace.runnerId}'`);
      await card.getByText("WXYZ-10001").waitFor();
      computer.usage = on("bob@example.com", 0.04, 1);
      computer.end({ status: "signed_in", email: "bob@example.com" });
      await card.getByText("Codex on mini is signed in to bob@example.com.").waitFor();
      await card.getByText("4%").waitFor();
      letGo();
      await page.waitForTimeout(1_000);
      expect(await card.getByText("27%").count()).toBe(0);
      expect(await card.getByText("4%").count()).toBe(1);

      // And in the card that asked for it.
      computer.login = computer.waiting();
      await comeBack(page);
      await card.getByText("WXYZ-10002").waitFor();
      const letGoToo = computer.hold("refresh");
      await card.getByRole("button", { name: "Refresh" }).click();
      await card.getByRole("button", { name: "Reading…" }).waitFor();
      computer.usage = on("cleo@example.com", 0.08, 1);
      computer.end({ status: "signed_in", email: "cleo@example.com" });
      await card.getByText("8%").waitFor();
      await card.getByRole("button", { name: "Refresh" }).waitFor();
      letGoToo();
      await page.waitForTimeout(1_000);
      expect(await card.getByText("4%").count()).toBe(0);
      expect(await card.getByText("8%").count()).toBe(1);
      expect(await card.getByText(/was not read again/).count()).toBe(0);
    } finally {
      await context.close();
    }
  }, 60_000);

  it("asks magpie for the accounts of Claude alone", async ({ web: { browser, server, signIn, workspace } }) => {
    const context = await browser.newContext(PHONE);
    const computer = new Computer();
    computer.usage = on("ada@example.com", 0.27);
    await computer.serve(context);
    const page = await context.newPage();
    try {
      await signIn(page);
      const card = await openCard(page, server.url, workspace.runnerId);
      await card.getByText("27%").waitFor();
      await page.getByRole("button", { name: "All accounts" }).click();
      const dialog = page.getByRole("dialog", { name: "All accounts" });
      await dialog.getByText("magpie keeps no Claude Code account on mini.").waitFor();
      expect(await dialog.getByText(/Codex/).count()).toBe(0);
      expect(computer.asked).toEqual(["accounts claude"]);
    } finally {
      await context.close();
    }
  }, 60_000);

  it("signs in a Grok Build that was signed in nowhere, with one press", async ({ web: { browser, server, signIn, workspace } }) => {
    const context = await browser.newContext(PHONE);
    const computer = new Computer("grok");
    // As its daemon says it: no work is given to it, and the card is there all the same.
    computer.offers = { status: "unavailable", reason: "It is not logged in on this machine.", signed_out: true };
    computer.usage = { status: "reauth_required", reason: "Log in to grok again on this machine (not authenticated)." };
    computer.link = "https://accounts.x.ai/oauth2/device?user_code=WXYZ-10001";
    computer.note = undefined;
    await computer.serve(context);
    const page = await context.newPage();
    try {
      await signIn(page);
      const card = await openCard(page, server.url, workspace.runnerId, "Grok Build");
      await card.getByText("Log in to grok again on this machine (not authenticated).").waitFor();

      // There are no accounts to choose from, so nothing stands between the button and the code.
      await card.getByRole("button", { name: "Sign in", exact: true }).click();
      const step = card.getByRole("region", { name: "Sign in to Grok Build" });
      await step.getByText("WXYZ-10001").waitFor();
      expect(await step.getByRole("link", { name: "Open xAI" }).getAttribute("href")).toBe(computer.link);
      await step.getByText("Confirm the code there with the account you want. Every Grok Build agent on mini, and your own grok there, then works on that account.").waitFor();
      await step.getByText("On a Mac, Grok also opens this page in that computer's own browser. You can leave it there.").waitFor();
      expect(await step.getByText(/ChatGPT/).count()).toBe(0);
      // Nor does the card go on asking for what is under way.
      expect(await card.getByText(/^Log in to grok again/).count()).toBe(0);

      // Called off, it can be begun again from where it was.
      await step.getByRole("button", { name: "Cancel" }).click();
      await card.getByText("Sign-in cancelled.").waitFor();
      await card.getByRole("button", { name: "Sign in with a code" }).click();
      await step.getByText("WXYZ-10002").waitFor();

      // Grok does not say to which account: its usage does.
      computer.usage = onGrok("bob@example.com", 0.04);
      computer.offers = { status: "ok", models: [] };
      computer.end({ status: "signed_in" });
      await card.getByText("Grok Build on mini is signed in.").waitFor();
      await card.getByText("4%").waitFor();
      await card.getByText("bob@example.com", { exact: true }).waitFor();
      await card.getByRole("button", { name: "Close" }).click();
      await card.getByRole("button", { name: "Sign in to another account" }).waitFor();
      expect(await card.getByRole("button", { name: "Switch account" }).count()).toBe(0);
      expect(computer.asked).toEqual(["POST", "DELETE login-1", "POST"]);
    } finally {
      await context.close();
    }
  }, 60_000);

  it("does not take usage read before a sign-out for the account there is now, nor newer usage for old", async ({ web: { browser, server, signIn, workspace } }) => {
    const context = await browser.newContext(PHONE);
    const computer = new Computer("grok");
    // Signed out in a terminal since: its daemon says so, and the server has the usage of three hours ago.
    computer.offers = { status: "unavailable", reason: "It is not logged in on this machine.", signed_out: true };
    computer.usage = onGrok("previous@example.com", 0.62);
    computer.readAt = new Date(Date.now() - 3 * 3_600_000).toISOString();
    computer.note = undefined;
    await computer.serve(context);
    const page = await context.newPage();
    try {
      await signIn(page);
      const card = await openCard(page, server.url, workspace.runnerId, "Grok Build");
      const previous = card.getByText(/previous@example\.com/);
      await card.getByText("62%").waitFor();
      expect(await card.getByRole("button", { name: "Sign in to another account" }).count()).toBe(0);
      await card.getByRole("button", { name: "Sign in", exact: true }).click();
      const step = card.getByRole("region", { name: "Sign in to Grok Build" });
      await step.getByText("WXYZ-10001").waitFor();
      expect(await previous.count()).toBe(0);
      expect(await step.getByText(/in place of/).count()).toBe(0);

      // A refresh says that the usage shown is old, and asks for the sign-in only once none is under way.
      computer.refreshFailed = { status: "reauth_required", reason: "Log in to grok again on this machine." };
      await card.getByRole("button", { name: "Refresh" }).click();
      await card.getByText(/^The last refresh \(.*\) read nothing new\.$/).waitFor();
      expect(await card.getByText(/Log in to grok again/).count()).toBe(0);
      await step.getByRole("button", { name: "Cancel" }).click();
      await card.getByText(/read nothing new: Log in to grok again on this machine\.$/).waitFor();

      // Signed in, the new account's usage comes before the daemon's next list, which still says that there is none.
      await card.getByRole("button", { name: "Sign in with a code" }).click();
      await step.getByText("WXYZ-10002").waitFor();
      computer.usage = onGrok("bob@example.com", 0.04);
      computer.readAt = undefined;
      computer.refreshFailed = undefined;
      computer.end({ status: "signed_in" });
      await card.getByText("4%").waitFor();
      await card.getByText("bob@example.com", { exact: true }).waitFor();
      await card.getByRole("button", { name: "Close" }).click();
      await card.getByRole("button", { name: "Sign in to another account" }).waitFor();
      expect(await previous.count()).toBe(0);
    } finally {
      await context.close();
    }
  }, 60_000);
});
