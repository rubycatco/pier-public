/**
 * A renamed agent's direct conversation in WebKit (T-752): one open across the rename moves to the new handle and
 * keeps its messages, and a link to the old handle, before any message, opens the agent under its handle now
 * rather than "Nobody here is called @old".
 */

import { expect } from "vitest";

import type { MessageDto } from "../packages/shared/src/protocol/index.ts";
import { createActor, joinConversation, legacyDirectReply, type TestActor } from "../packages/server/src/db/testing.ts";
import { hashForTarget, withMessage } from "../packages/web/src/routeHash.ts";

import { describeWeb, webTest as it } from "./web/harness.ts";

describeWeb("a renamed agent's direct conversation (T-752)", () => {
  let talked: TestActor;
  let silent: TestActor;
  let posing: TestActor;

  it.beforeAll(async ({ web: { api, database, workspace } }) => {
    ({ talked, silent, posing } = await database.db.transaction(async (tx) => {
      const made = {
        talked: await createActor(tx, "agent", { defaultRunnerId: workspace.runnerId, runtime: "claude" }),
        silent: await createActor(tx, "agent", { defaultRunnerId: workspace.runnerId, runtime: "claude" }),
        posing: await createActor(tx, "agent", { defaultRunnerId: workspace.runnerId, runtime: "claude" }),
      };
      for (const agent of Object.values(made)) await joinConversation(tx, workspace.channelId, agent.id);
      return made;
    }));
    await api("POST", `/api/conversations/${encodeURIComponent(`@${talked.handle}`)}/messages`, { content: "said before the rename", force: true });
    const channel = `/api/conversations/%23${workspace.channelName}/messages`;
    await api("GET", channel, undefined, posing.token);
    await api("POST", channel, { content: "posing for its portrait", force: true }, posing.token);
  });

  it("follows a rename while open, its draft along, and opens an old handle's link under the new one", async ({ web: { api, browser, server, signIn } }) => {
    const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
    const page = await context.newPage();
    try {
      await signIn(page);
      await page.goto(`${server.url}/#/dm/${talked.handle}`, { waitUntil: "networkidle" });
      await expect.poll(() => page.getByText("said before the rename").count()).toBeGreaterThan(0);

      // Half written when the agent is renamed: it comes along.
      await page.getByPlaceholder(`Message @${talked.handle}`).fill("half a thought");
      const renamed = `${talked.handle}-now`;
      await api("PATCH", `/api/agents/${talked.handle}`, { handle: renamed });
      await expect.poll(() => new URL(page.url()).hash).toBe(`#/dm/${renamed}`);
      await expect.poll(() => page.getByText("said before the rename").count()).toBeGreaterThan(0);
      await expect.poll(() => page.getByPlaceholder(`Message @${renamed}`).inputValue()).toBe("half a thought");
      expect(await page.getByText("Nobody here is called").count()).toBe(0);

      const quiet = `${silent.handle}-now`;
      await api("PATCH", `/api/agents/${silent.handle}`, { handle: quiet });
      await page.goto(`${server.url}/#/dm/${silent.handle}`, { waitUntil: "networkidle" });
      await expect.poll(() => new URL(page.url()).hash).toBe(`#/dm/${quiet}`);
      expect(await page.getByText("Nobody here is called").count()).toBe(0);
      await expect.poll(() => page.getByPlaceholder(`Message @${quiet}`).count()).toBe(1);
    } finally {
      await context.close();
    }
  });

  it("draws it as before, in both themes, from the handle it had first; a cat picked for it wins until reset", async ({
    web: { api, browser, server, signIn, workspace },
  }) => {
    const looks = async (theme: string, handle: string): Promise<string | null> => {
      const context = await browser.newContext({ viewport: { width: 1280, height: 800 }, serviceWorkers: "block" });
      await context.addInitScript((value) => localStorage.setItem("pier.theme", value), theme);
      const page = await context.newPage();
      try {
        await signIn(page);
        await page.goto(`${server.url}/#/c/${workspace.channelName}`, { waitUntil: "networkidle" });
        const face = page.locator(`[data-finger-avatar-trigger="${handle}"]`).first();
        await face.locator(theme === "pixel-pier" ? "[data-portrait]" : "[data-avatar-species]").waitFor();
        return theme === "pixel-pier"
          ? await face.locator("[data-portrait]").getAttribute("data-portrait")
          : `${await face.locator("[data-avatar-species]").getAttribute("data-avatar-species")}/${await face.locator("[data-avatar-palette]").getAttribute("data-avatar-palette")}`;
      } finally {
        await context.close();
      }
    };
    const before = [await looks("pixel-pier", posing.handle), await looks("letterpress", posing.handle)];
    const renamed = `${posing.handle}-now`;
    await api("PATCH", `/api/agents/${posing.handle}`, { handle: renamed });
    expect([await looks("pixel-pier", renamed), await looks("letterpress", renamed)]).toEqual(before);

    const picked = before[0] === "pier:calico" ? "pier:bell" : "pier:calico";
    await api("PATCH", `/api/agents/${posing.handle}`, { avatar_seed: picked });
    expect(await looks("pixel-pier", renamed)).toBe(picked);
    await api("PATCH", `/api/agents/${renamed}`, { avatar_seed: null });
    expect(await looks("pixel-pier", renamed)).toBe(before[0]);
  }, 60_000);

  it("keeps a direct conversation's old thread open, with its reply in view, under the new handle", async ({
    web: { api, browser, database, server, signIn, workspace },
  }) => {
    const threaded = await database.db.transaction((tx) => createActor(tx, "agent", { defaultRunnerId: workspace.runnerId, runtime: "claude" }));
    const sent = await api<{ message: MessageDto }>("POST", `/api/conversations/${encodeURIComponent(`@${threaded.handle}`)}/messages`, { content: "Two things.", force: true });
    const root = sent.message;
    // Answered in a thread before direct messages lost theirs (T-669).
    const reply = await database.db.transaction((tx) => legacyDirectReply(tx, root.conversation_id, root.conv_seq, { senderId: threaded.id, content: "Answered in the thread." }));
    const renamed = `${threaded.handle}-now`;
    await api("PATCH", `/api/agents/${threaded.handle}`, { handle: renamed });

    const context = await browser.newContext({ viewport: { width: 1280, height: 800 }, serviceWorkers: "block" });
    const page = await context.newPage();
    try {
      await signIn(page);
      await page.goto(`${server.url}/#/dm/${threaded.handle}:${root.conv_seq}?m=${reply.convSeq}`, { waitUntil: "networkidle" });
      await expect.poll(() => new URL(page.url()).hash).toBe(withMessage(hashForTarget(`@${renamed}:${root.conv_seq}`), reply.convSeq));
      await page.locator(`section[aria-label^="Thread under message ${root.conv_seq}"]`).getByText("Answered in the thread.").waitFor();
    } finally {
      await context.close();
    }
  });
});
