import type { Page } from "playwright";
import { expect } from "vitest";

import { createActor } from "../packages/server/src/db/testing.ts";
import { describeWeb, webTest as it } from "./web/harness.ts";

const refused = { status: 401, json: { error: { code: "UNAUTHENTICATED", message: "Session expired." } } };
/** The last two are the Doc drafts of now, each on its own; the two before them, those of a page from before. */
const keys = (id: string) => [...["drafts", "taskFormDrafts", "docEditDrafts", "docCommentDrafts"].map(name => `pier.${name}.${id}`), ...["EDIT", "COMMENT"].map(kind => `pier.newDocDrafts.${id}:${kind}:D-2`)];
const stored = (page: Page, id: string) => page.evaluate(
  `JSON.stringify(${JSON.stringify(keys(id))}.map(key => localStorage.getItem(key)))`,
);
const empty = JSON.stringify(keys("").map(() => null));
const signInAgain = async (page: Page, token: string) => {
  await page.getByRole("button", { name: /API token/i }).click();
  await page.fill("input#token", token);
  await page.getByRole("button", { name: /^Sign in$/i }).click();
  await page.locator('nav[aria-label="Conversations"]').waitFor();
};

describeWeb("Local drafts when a sign-in ends", () => {
  it("keeps all four kinds on refusal, hides them offline and restores them only to their author", async ({ web }) => {
    const { browser, workspace: { owner, channelName }, server, signIn } = web;
    const context = await browser.newContext({ serviceWorkers: "block" });
    try {
      const page = await context.newPage();
      await signIn(page);
      await page.goto(`${server.url}/#/c/${channelName}`);
      const box = page.locator(`textarea[aria-label="Message #${channelName}"]`);
      await box.fill("Still writing");
      await page.evaluate(`(() => {
        const [, task, edit, comment, oneEdit, oneComment] = ${JSON.stringify(keys(owner.id))};
        localStorage.setItem(task, JSON.stringify({"T-1": {note:"answer"}}));
        localStorage.setItem(edit, JSON.stringify({"D-1": {base_version:1, content:"edit"}}));
        localStorage.setItem(comment, JSON.stringify({"D-1": {body:"comment"}}));
        localStorage.setItem(oneEdit, JSON.stringify({"D-2": {base_version:1, content:"edit"}}));
        localStorage.setItem(oneComment, JSON.stringify({"D-2": {body:"comment"}}));
      })()`);
      const before = await stored(page, owner.id);
      await page.route("**/api/me", route => route.fulfill(refused));
      await page.reload();
      const login = page.getByRole("button", { name: /API token/i });
      await login.waitFor();
      expect(await page.evaluate('[localStorage.getItem("pier.sessionKey"), localStorage.getItem("pier.sessionActor")]')).toEqual([null, null]);
      expect(await stored(page, owner.id)).toBe(before);

      await page.unroute("**/api/me");
      await page.route("**/api/me", route => route.abort());
      await page.reload();
      await login.waitFor();
      expect(await box.count()).toBe(0);
      expect(await page.getByRole("button", { name: "Send" }).count()).toBe(0);
      await page.unroute("**/api/me");
      await signInAgain(page, owner.token);
      expect(await box.inputValue()).toBe("Still writing");
      expect(await stored(page, owner.id)).toBe(before);

      await page.route("**/api/me", route => route.abort());
      await page.reload();
      await page.getByRole("button", { name: "Reconnect" }).waitFor();
      expect(await box.inputValue()).toBe("Still writing");
      await page.getByRole("button", { name: "Sign out" }).click();
      await login.waitFor();
      expect(await stored(page, owner.id)).toBe(empty);
    } finally {
      await context.close();
    }
  }, 45_000);

  it("keeps drafts after a live refusal and hides a known expired sign-in on offline startup", async ({ web }) => {
    const { browser, workspace: { owner, channelName }, server, signIn } = web;
    const context = await browser.newContext({ serviceWorkers: "block" });
    try {
      const page = await context.newPage();
      await signIn(page);
      await page.goto(`${server.url}/#/c/${channelName}`);
      const box = page.locator(`textarea[aria-label="Message #${channelName}"]`);
      await box.fill("A live refusal");
      await page.route("**/messages", route => route.request().method() === "POST" ? route.fulfill(refused) : route.continue());
      await page.getByRole("button", { name: "Send", exact: true }).click();
      const login = page.getByRole("button", { name: /API token/i });
      await login.waitFor();
      expect(await stored(page, owner.id)).toContain("A live refusal");
      expect(await page.evaluate('localStorage.getItem("pier.sessionKey")')).toBeNull();
      await signInAgain(page, owner.token);
      await box.waitFor();
      await page.waitForLoadState("networkidle");
      await page.route("**/api/me", route => route.abort());
      await page.evaluate(`(() => {
        const hint = JSON.parse(localStorage.getItem("pier.sessionActor"));
        hint.actor.expiresAt = "2020-01-01T00:00:00Z";
        localStorage.setItem("pier.sessionActor", JSON.stringify(hint));
      })()`);
      await page.reload();
      await login.waitFor();
      expect(await box.count()).toBe(0);
      expect(await page.evaluate('localStorage.getItem("pier.sessionKey")')).toBeNull();
      expect(await stored(page, owner.id)).toContain("A live refusal");
    } finally {
      await context.close();
    }
  }, 45_000);

  it("allows offline editing without a recorded deadline and hides the draft on resuming past a known deadline", async ({ web }) => {
    const { browser, workspace: { owner, channelName }, server, signIn } = web;
    const context = await browser.newContext({ serviceWorkers: "block" });
    try {
      const page = await context.newPage();
      await signIn(page);
      await page.goto(`${server.url}/#/c/${channelName}`, { waitUntil: "networkidle" });
      const box = page.locator(`textarea[aria-label="Message #${channelName}"]`);
      await box.fill("Back soon");
      await page.route("**/api/me", route => route.abort());
      await page.evaluate(`(() => {
        const hint = JSON.parse(localStorage.getItem("pier.sessionActor"));
        delete hint.actor.expiresAt;
        localStorage.setItem("pier.sessionActor", JSON.stringify(hint));
      })()`);
      await page.reload();
      await page.getByRole("button", { name: "Reconnect" }).waitFor();
      expect(await box.inputValue()).toBe("Back soon");
      await box.fill("Back tomorrow");
      await page.evaluate(`(() => {
        const hint = JSON.parse(localStorage.getItem("pier.sessionActor"));
        hint.actor.expiresAt = "2020-01-01T00:00:00Z";
        localStorage.setItem("pier.sessionActor", JSON.stringify(hint));
        window.dispatchEvent(new Event("pageshow"));
      })()`);
      await page.getByRole("button", { name: /API token/i }).waitFor();
      expect(await box.count()).toBe(0);
      expect(await stored(page, owner.id)).toContain("Back tomorrow");
      expect(await page.evaluate('localStorage.getItem("pier.sessionKey")')).toBeNull();
    } finally {
      await context.close();
    }
  }, 45_000);

  it("sends nothing from an old composer before its tab receives the storage event", async ({ web }) => {
    const { browser, database, workspace: { channelName }, server, signIn } = web;
    const other = await database.db.transaction(tx => createActor(tx, "human"));
    const context = await browser.newContext({ serviceWorkers: "block" });
    try {
      const page = await context.newPage();
      await signIn(page);
      await page.goto(`${server.url}/#/c/${channelName}`, { waitUntil: "networkidle" });
      const sibling = await context.newPage();
      await sibling.goto(`${server.url}/healthz`);
      const box = page.locator(`textarea[aria-label="Message #${channelName}"]`);
      await box.fill("Only Alice can send this.");
      const send = page.getByRole("button", { name: "Send", exact: true });
      await expect.poll(() => send.isEnabled()).toBe(true);
      // Click in capture, before the page's storage listener. Waiting for another Playwright action
      // would let a socket heartbeat or another request replace the old editor first.
      await send.evaluate(button => {
        const doc = button.ownerDocument;
        button.addEventListener("click", () => {
          if (button.isConnected) doc.documentElement.dataset.clickedSend = "yes";
        }, { once: true });
        doc.defaultView!.addEventListener("storage", (event: { key: string | null }) => {
          if (event.key === "pier.sessionKey") button.click();
        }, true);
      });
      const sent: string[] = [];
      page.on("request", request => {
        if (request.method() === "POST" && request.url().endsWith("/messages")) sent.push(request.url());
      });
      await sibling.evaluate(`(async () => {
        const answer = await fetch("/auth/login", {
          method: "POST", headers: { "content-type": "application/json" },
          body: JSON.stringify({ token: ${JSON.stringify(other.token)} }),
        });
        if (!answer.ok) throw Error("Could not sign in.");
        const { actor, session_key: sessionKey } = await answer.json();
        localStorage.setItem("pier.sessionKey", sessionKey);
        localStorage.setItem("pier.sessionActor", JSON.stringify({ actor, sessionKey }));
      })()`);
      await expect.poll(() => page.evaluate("document.documentElement.dataset.clickedSend")).toBe("yes");
      await expect.poll(() => box.inputValue()).toBe("");
      expect(sent).toEqual([]);
    } finally {
      await context.close();
    }
  }, 45_000);

  it("keeps a valid sign-in on a server error and retries the check", async ({ web }) => {
    const { browser, signIn } = web;
    const context = await browser.newContext({ serviceWorkers: "block" });
    try {
      const page = await context.newPage();
      await signIn(page);
      await page.route("**/api/me", route => route.fulfill({ status: 500, body: "Unavailable" }));
      await page.reload({ waitUntil: "networkidle" });
      expect(await page.getByRole("button", { name: /API token/i }).count()).toBe(0);
      await page.unroute("**/api/me");
      await page.getByRole("button", { name: "Try again" }).click();
      await page.locator('nav[aria-label="Conversations"]').waitFor();
    } finally {
      await context.close();
    }
  }, 30_000);

  it("hides the old page on an unverified key change and ignores the old refusal after another person signs in", async ({ web }) => {
    const { browser, database, workspace: { owner, channelName }, server, signIn } = web;
    const other = await database.db.transaction(tx => createActor(tx, "human"));
    const context = await browser.newContext({ serviceWorkers: "block" });
    try {
      const page = await context.newPage();
      await signIn(page);
      await page.goto(`${server.url}/#/c/${channelName}`, { waitUntil: "networkidle" });
      const box = page.locator(`textarea[aria-label="Message #${channelName}"]`);
      await box.fill("Only mine");
      const sibling = await context.newPage();
      await sibling.goto(`${server.url}/healthz`);
      const key = await sibling.evaluate('localStorage.getItem("pier.sessionKey")');
      let logout = false;
      page.on("request", req => { if (req.url().endsWith("/auth/logout")) logout = true; });
      await page.route("**/api/me", route => route.abort());
      await sibling.evaluate('localStorage.setItem("pier.sessionKey", "unverified")');
      await page.getByRole("button", { name: "Try again" }).waitFor({ timeout: 8_000 });
      expect(await box.count()).toBe(0);
      expect(await stored(page, owner.id)).toContain("Only mine");
      expect(await page.evaluate('localStorage.getItem("pier.sessionActor")')).not.toContain("unverified");

      await page.unroute("**/api/me");
      await sibling.evaluate(`localStorage.setItem("pier.sessionKey", ${JSON.stringify(key)})`);
      await expect.poll(() => box.inputValue()).toBe("Only mine");
      const blocked = Promise.withResolvers<void>();
      const requested = Promise.withResolvers<void>();
      await page.route("**/api/me", async route => {
        requested.resolve();
        await blocked.promise;
        await route.fulfill(refused);
      }, { times: 1 });
      await page.reload({ waitUntil: "domcontentloaded" });
      await requested.promise;
      await sibling.evaluate('localStorage.removeItem("pier.sessionKey")');
      await web.signInThroughForm(sibling, other.token);
      const next = await sibling.evaluate('localStorage.getItem("pier.sessionKey")');
      await sibling.evaluate(`localStorage.setItem("pier.docCommentDrafts.${other.id}", "new text")`);
      const answer = page.waitForResponse(response => response.url().endsWith("/api/me") && response.status() === 401);
      blocked.resolve();
      await answer;
      await page.waitForLoadState("networkidle");
      expect(await page.evaluate('localStorage.getItem("pier.sessionKey")')).toBe(next);
      expect(await stored(page, other.id)).toContain("new text");
      expect(await stored(page, owner.id)).toBe(empty);
      expect(logout).toBe(false);
    } finally {
      await context.close();
    }
  }, 45_000);
});
