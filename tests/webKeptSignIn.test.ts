import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";

import { expect } from "vitest";

import { createActor } from "../packages/server/src/db/testing.ts";
import { describeWeb, webTest as it } from "./web/harness.ts";
import { DESK, kept, keptIn, loginButton, namesIn, putAway, refused, signInAndReload, textIn } from "./web/kept.ts";

describeWeb("What the browser keeps, and whose it is (T-2117)", () => {
  it("keeps the text of no direct conversation and of no request, in the database or anywhere on the disk", { timeout: 60_000 }, async ({ web }) => {
    const { api, database, newContextOnDisk, server, signIn, tempRoot, workspace: { agent, owner, runnerId } } = web;
    const preview = "Harbourpreviewword", told = "Lighthousesecretword", asked = "Breakwaterrequestword";
    const other = await database.db.transaction((tx) => createActor(tx, "agent", { role: "admin", defaultRunnerId: runnerId, runtime: "claude" }));
    const toOwner = `/api/conversations/${encodeURIComponent(`@${owner.handle}`)}`;
    await api("POST", `${toOwner}/messages`, { content: `TL;DR: ${preview}, please look.\n\n${"and more of it ".repeat(60)}${told}.`, force: true }, agent.token);
    await api("POST", `${toOwner}/requests`, {
      action: { kind: "create_agent", handle: "harbour-review", runtime: "claude", runner: `laptop-${owner.handle}` },
      reason: `Review the harbour. ${"There is more to say. ".repeat(20)}${asked}.`,
    }, other.token);
    const before = new Set(await readdir(tempRoot));
    const context = await newContextOnDisk(DESK);
    try {
      const page = await context.newPage();
      await signInAndReload(page, signIn);
      await page.goto(`${server.url}/#/activity`);
      await page.locator("main").getByText("harbour-review").first().waitFor();
      await expect.poll(() => textIn(page), { timeout: 10_000 }).toContain(preview);
      // The conversation itself has been on the page too, and what came with it was written.
      await page.goto(`${server.url}/#/dm/${agent.handle}`);
      await page.getByText(told).first().waitFor();
      await expect.poll(() => textIn(page), { timeout: 10_000 }).not.toContain(preview);
      const all = JSON.stringify(await keptIn(page));
      for (const word of [told, asked]) expect(all).not.toContain(word);
    } finally {
      await context.close();
    }
    const holding = new Map([[agent.handle, 0], [told, 0], [asked, 0]]);
    const [made] = (await readdir(tempRoot)).filter((name) => !before.has(name));
    for (const file of await readdir(join(tempRoot, made!), { recursive: true, withFileTypes: true })) {
      if (!file.isFile() || !/indexeddb/i.test(file.parentPath)) continue;
      const bytes = await readFile(join(file.parentPath, file.name));
      for (const word of holding.keys()) if (bytes.includes(word) || bytes.includes(Buffer.from(word, "utf16le"))) holding.set(word, holding.get(word)! + 1);
    }
    // The list of people is there, which shows that the search finds what is.
    expect(holding.get(agent.handle)).toBeGreaterThan(0);
    expect([holding.get(told), holding.get(asked)]).toEqual([0, 0]);
  });

  it("deletes it on signing out, on a refused and on an expired sign-in, and when another person signs in", { timeout: 90_000 }, async ({ web }) => {
    const { database, newContextOnDisk, server, signInThroughForm, workspace: { owner, channelName } } = web;
    const other = await database.db.transaction((tx) => createActor(tx, "human"));
    const context = await newContextOnDisk(DESK);
    try {
      const page = await context.newPage();
      const keep = async (token?: string): Promise<void> => {
        await signInAndReload(page, signInThroughForm, token);
        await page.goto(`${server.url}/#/c/${channelName}`);
        await kept(page, '["inbox"]');
      };
      const ownerOf = async () => (await keptIn(page))?.find(({ name }) => name === "owner")?.actorId;

      await keep();
      expect(await ownerOf()).toBe(owner.id);
      await page.getByRole("button", { name: `@${owner.handle}, `, exact: false }).click();
      await page.getByRole("menuitem", { name: "Sign out" }).click();
      await loginButton(page).waitFor();
      await expect.poll(() => keptIn(page)).toBeNull();

      // Refused as the page opens: what was kept may show until then, and is gone with the answer.
      await keep();
      await page.route("**/api/me", (route) => route.fulfill(refused));
      await page.reload();
      await loginButton(page).waitFor();
      await expect.poll(() => keptIn(page)).toBeNull();
      await page.unroute("**/api/me");

      // Known to have run out: nothing is shown, also without the server.
      await keep();
      await page.route("**/api/**", (route) => route.abort());
      await page.evaluate(`(() => {
        const hint = JSON.parse(localStorage.getItem("pier.sessionActor"));
        hint.actor.expiresAt = "2020-01-01T00:00:00Z";
        localStorage.setItem("pier.sessionActor", JSON.stringify(hint));
      })()`);
      await page.addInitScript(`new MutationObserver(() => { if (document.querySelector("main header")) globalThis.drewWorkspace = true; }).observe(document, { subtree: true, childList: true })`);
      await page.reload();
      await loginButton(page).waitFor();
      expect(await page.evaluate("globalThis.drewWorkspace === true")).toBe(false);
      await expect.poll(() => keptIn(page)).toBeNull();
      await page.unroute("**/api/**");

      // Someone else signs in without the first signing out: a new key over the old one.
      await keep();
      await page.evaluate(`fetch("/auth/login", { method: "POST", headers: { "content-type": "application/json" }, body: ${JSON.stringify(JSON.stringify({ token: other.token }))} })
        .then((answer) => answer.json()).then(({ session_key }) => localStorage.setItem("pier.sessionKey", session_key))`);
      await page.reload();
      await expect.poll(ownerOf, { timeout: 10_000 }).toBe(other.id);
      expect(JSON.stringify(await keptIn(page))).not.toContain(`"actorId":"${owner.id}"`);
    } finally {
      await context.close();
    }
  });

  it("lets a tab left open write nothing after its reader signed out and in again elsewhere", { timeout: 60_000 }, async ({ web }) => {
    const { api, newContextOnDisk, server, signIn, workspace: { agent, owner, channelName } } = web;
    const context = await newContextOnDisk(DESK);
    try {
      const old = await context.newPage();
      await signInAndReload(old, signIn);
      await old.goto(`${server.url}/#/c/${channelName}`);
      await kept(old, '["inbox"]');
      const late = "Written late by the old tab";
      const key = await old.evaluate(`localStorage.getItem("pier.sessionKey")`);
      // The old tab does not hear that the sign-in changed, and has a list to write as it is put away.
      await old.evaluate(`window.addEventListener("storage", (event) => event.stopImmediatePropagation(), true)`);
      await api("POST", `/api/conversations/%23${channelName}/messages`, { content: late }, agent.token);
      await old.getByText(late).first().waitFor();
      const fresh = await context.newPage();
      await fresh.goto(`${server.url}/healthz`);
      await fresh.evaluate(`(async () => {
        const headers = { "content-type": "application/json" };
        const { session_key, actor } = await (await fetch("/auth/login", { method: "POST", headers, body: ${JSON.stringify(JSON.stringify({ token: owner.token }))} })).json();
        await new Promise((resolve) => { const gone = indexedDB.deleteDatabase("pier.kept"); gone.onsuccess = gone.onerror = resolve; });
        localStorage.setItem("pier.sessionKey", session_key);
        localStorage.setItem("pier.sessionActor", JSON.stringify({ sessionKey: session_key, actor }));
        await new Promise((resolve, reject) => {
          const opening = indexedDB.open("pier.kept");
          opening.onupgradeneeded = () => opening.result.createObjectStore("lists", { keyPath: "name" });
          opening.onerror = reject;
          opening.onsuccess = () => {
            const put = opening.result.transaction("lists", "readwrite").objectStore("lists").put({ name: "owner", sessionKey: session_key, actorId: actor.id });
            put.onsuccess = () => { opening.result.close(); resolve(); };
          };
        });
      })()`);
      expect(await fresh.evaluate(`localStorage.getItem("pier.sessionKey")`)).not.toBe(key);
      await putAway(old);
      await old.waitForTimeout(600);
      expect(await namesIn(fresh)).toEqual(["owner"]);
    } finally {
      await context.close();
    }
  });

  it("opens and signs out as before where the browser has no storage for it, or never answers", { timeout: 60_000 }, async ({ web }) => {
    const { newContextOnDisk, server, signIn, workspace: { channelName, owner } } = web;
    for (const open of ["throw new Error('no storage')", "return new EventTarget()"]) {
      const context = await newContextOnDisk(DESK);
      try {
        await context.addInitScript(`IDBFactory.prototype.open = IDBFactory.prototype.deleteDatabase = function () { globalThis.asked = (globalThis.asked ?? 0) + 1; ${open}; }`);
        const page = await context.newPage();
        await signInAndReload(page, signIn);
        for (let round = 0; round < 2; round += 1) {
          await page.goto(`${server.url}/#/c/${channelName}`);
          await page.reload();
          await page.locator(`textarea[aria-label="Message #${channelName}"]`).waitFor();
        }
        // A write that never ends must not keep the sign-in from ending.
        await expect.poll(() => page.evaluate("globalThis.asked"), { timeout: 10_000 }).toBeGreaterThan(1);
        await page.getByRole("button", { name: `@${owner.handle}, `, exact: false }).click();
        await page.getByRole("menuitem", { name: "Sign out" }).click();
        await loginButton(page).waitFor({ timeout: 10_000 });
      } finally {
        await context.close();
      }
    }
  });
});
