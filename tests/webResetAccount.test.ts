/**
 * A limit reset is spent only on the account its owner confirmed on (T-2284): the page, the server and a computer's
 * link to it as they are, with the computer's account changed from another device while the request is on its way.
 */

import { join } from "node:path";

import type { Page } from "playwright";
import { expect } from "vitest";

import { connectToServer } from "../packages/daemon/src/link/serverLink.ts";
import { runtimeUsageSnapshots } from "../packages/server/src/db/schema.ts";
import { startServer } from "../packages/server/src/server.ts";
import {
  LIMIT_RESET_FEATURE,
  RUNTIME_LOGIN_FEATURE,
  type RuntimeLoginResponse,
  type RuntimeUsageDto,
  type ServerFrame,
} from "../packages/shared/src/protocol/index.ts";
import { describeWeb, webTest as it } from "./web/harness.ts";

const ADA = "ada@example.com";
const BOB = "bob@example.com";

/** A computer whose Codex is on `account`: it answers what the server asks of it, and keeps each reset it is to spend. */
function computerOn(serverUrl: string, runnerToken: string) {
  const state = { account: ADA, resets: [] as string[], welcomes: 0, login: undefined as string | undefined };
  const usage = (): RuntimeUsageDto => ({
    status: "available",
    account: state.account,
    plan: "plus",
    rate_limited: false,
    windows: [{ label: "Codex · 1 week", used_ratio: 1 }],
    limit_resets: { available: 1 },
  });
  const link = connectToServer({
    serverUrl,
    runnerToken,
    ready: () => ({ type: "runner:ready", runner_version: "test", active_run_ids: [], features: [RUNTIME_LOGIN_FEATURE, LIMIT_RESET_FEATURE] }),
    onFrame: (frame: ServerFrame) => {
      if (frame.type === "runner:welcome") {
        state.welcomes += 1;
        link.send({ type: "runner:models", runtimes: { codex: { status: "ok", models: [] } } });
      } else if (frame.type === "runtime:usage_request") {
        link.send({ type: "runtime:usage", request_id: frame.request_id, runtime: frame.runtime, usage: usage() });
      } else if (frame.type === "runtime:limit_reset") {
        state.resets.push(state.account);
        link.send({ type: "runtime:limit_reset_result", request_id: frame.request_id, runtime: frame.runtime, outcome: "reset" });
      } else if (frame.type === "runtime:login_request" && frame.action === "start") {
        state.login = frame.login_id;
        link.send({ type: "runtime:login", login_id: frame.login_id, runtime: "codex", status: "waiting", verification_url: "https://auth.openai.com/codex/device", user_code: "WXYZ-10001" });
      }
    },
    reconnectBaseMs: 20,
    reconnectMaxMs: 50,
  });
  return {
    state,
    close: () => link.close(),
    /** The owner confirmed the code in ChatGPT, as `email`. */
    confirmed(email: string): void {
      state.account = email;
      link.send({ type: "runtime:login", login_id: state.login!, runtime: "codex", status: "signed_in", email });
    },
  };
}

describeWeb("a limit reset and the account it was confirmed on", () => {
  it("spends none after a code put the computer on another account, and one once confirmed there", async ({ web: { browser, database, tempRoot, webRoot, workspace } }) => {
    // The one database of this file: nothing was read of this computer yet.
    await database.db.delete(runtimeUsageSnapshots);
    const serve = (port: number) =>
      startServer({ db: database.db, port, hostname: "127.0.0.1", webRoot, twoFactorKeyPath: join(tempRoot, "two-factor.key"), orchestrator: { reconcileIntervalMs: 600_000 } });
    let server = await serve(0);
    const { url } = server;
    const computer = computerOn(url, workspace.runnerToken);
    const context = await browser.newContext({ viewport: { width: 375, height: 812 }, isMobile: true, hasTouch: true, serviceWorkers: "block" });
    /** Another device of the owner's. */
    const elsewhere = async <T,>(method: string, path: string): Promise<T> => {
      const response = await fetch(`${url}/api/runners/${workspace.runnerId}/${path}`, {
        method,
        headers: { authorization: `Bearer ${workspace.owner.token}` },
      });
      if (!response.ok) throw new Error(`${path}: ${response.status} ${await response.text()}`);
      return (await response.json()) as T;
    };
    const changeAccount = async (email: string): Promise<void> => {
      expect((await elsewhere<RuntimeLoginResponse>("POST", "runtime-logins/codex")).login).toMatchObject({ status: "waiting" });
      computer.confirmed(email);
      await expect.poll(async () => (await elsewhere<RuntimeLoginResponse>("GET", "runtime-logins/codex")).login?.status).toBe("signed_in");
    };
    const page: Page = await context.newPage();
    page.setDefaultTimeout(10_000);
    /** Set while a request to spend a reset is kept on its way. */
    let way: Promise<void> | undefined;
    const answers: number[] = [];
    await page.route(/\/limit-reset$/, async (route) => {
      await way;
      const response = await route.fetch();
      answers.push(response.status());
      await route.fulfill({ response });
    });
    try {
      await expect.poll(() => computer.state.welcomes).toBe(1);
      await page.goto(url, { waitUntil: "domcontentloaded" });
      await page.getByRole("button", { name: /API token/i }).click();
      await page.fill("input#token", workspace.owner.token);
      await page.getByRole("button", { name: /^Sign in$/i }).click();
      await page.locator('nav[aria-label="Conversations"]:visible, main header:visible').first().waitFor();
      await page.goto(`${url}/#/computers?pane=limits:${workspace.runnerId}`);
      const card = page.locator("[data-side-pane]").getByRole("article", { name: "Codex usage" });
      const use = card.getByRole("button", { name: "Use a reset" });
      const confirm = card.getByRole("button", { name: "Spend a reset" });

      /** The owner confirms on what the card shows, and meanwhile `other` happens. */
      const confirmWhile = async (other: () => Promise<void>): Promise<void> => {
        const { promise, resolve } = Promise.withResolvers<void>();
        way = promise;
        await use.click();
        const sent = page.waitForRequest(/\/limit-reset$/);
        await confirm.click();
        await sent;
        await other();
        resolve();
        way = undefined;
      };

      await card.getByText(ADA).waitFor();
      await confirmWhile(() => changeAccount(BOB));
      await card.getByText(/may be on another Codex account than the one this was confirmed on, so no reset was spent now/).waitFor();
      await card.getByText(BOB).waitFor();
      expect([answers, computer.state.resets]).toEqual([[409], []]);

      // So by a server that started after the change, and was never told of it.
      await confirmWhile(async () => {
        await changeAccount(ADA);
        const port = Number(new URL(url).port);
        await server.close();
        server = await serve(port);
        await expect.poll(() => computer.state.welcomes).toBe(2);
      });
      await expect.poll(() => answers).toEqual([409, 409]);
      await card.getByText(ADA).waitFor();
      expect(computer.state.resets).toEqual([]);

      // Confirmed on the account there is, one is spent.
      await confirmWhile(async () => undefined);
      await card.getByText("one limit reset was spent").waitFor();
      expect([answers, computer.state.resets]).toEqual([[409, 409, 200], [ADA]]);
    } finally {
      await context.close();
      await computer.close();
      await server.close();
    }
  }, 60_000);
});
