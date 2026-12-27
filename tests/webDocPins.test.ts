/**
 * End-to-end WebKit verification for personal Doc sidebar pins and foreground `DocPage` read confirmation (T-127):
 *
 * 1. Pure readers can pin a visible Doc from `DocPage` on desktop (`Pin` / `Pinned` header button)
 *    or mobile (`More` menu at 375x812 with >= 44px targets and zero horizontal overflow), while
 *    `Docs` list rows carry no hover pin button; pins sync live across devices in `pinned_at` order
 *    without injecting pure-pinned Docs into `Activity`.
 * 2. Acceptance sequence (`new version -> plain Discussion chat -> new comment`): viewing `DocPage`
 *    clears displayed versions and displayed comments while keeping the unread Discussion count (`1`)
 *    visible even on the currently selected `Pinned` row (`aria-current="page"`), leaving the
 *    Discussion message receipt `pending` until `#/c/D-n` is read, and never confirming a newer `v3`
 *    before `v3`'s body actually renders on screen.
 * 3. Pinned Docs older than both the 200-Doc `GET /api/docs` cap and the 200-entry `GET /api/inbox`
 *    cap stay listed with accurate unread badges on desktop and mobile, and vanish live from both
 *    devices when archived or when private Home membership is revoked.
 */

import { expect } from "vitest";

import * as schema from "../packages/server/src/db/schema.ts";
import {
  createActor,
  createConversation,
  setDocStatus,
  type TestActor,
} from "../packages/server/src/db/testing.ts";
import { seedNewerDocs, seedUnreadTasks } from "../packages/server/src/docs/testing.ts";
import type { ReceiptsResponse } from "../packages/shared/src/protocol/index.ts";

import { describeWeb, webTest as it } from "./web/harness.ts";

describeWeb("Personal Doc sidebar pins and foreground DocPage read confirmation in WebKit", () => {
  let reader: TestActor;
  let writer: TestActor;
  let publicChannel = "";
  let secretChannelName = "";

  it.beforeAll(async ({ web }) => {
    const { database, workspace } = web;
    const actors = await database.db.transaction(async (tx) => {
      const r = await createActor(tx, "human", { role: "member" });
      const w = await createActor(tx, "human", { role: "member" });
      await tx.insert(schema.conversationMembers).values([
        { conversationId: workspace.channelId, actorId: r.id },
        { conversationId: workspace.channelId, actorId: w.id },
      ]);
      const secret = await createConversation(
        tx,
        { kind: "private", name: `priv-${workspace.channelName}` },
        [workspace.ownerId, r.id, w.id],
      );
      return { r, w, secretName: secret.name! };
    });
    reader = actors.r;
    writer = actors.w;
    secretChannelName = actors.secretName;
    publicChannel = `#${workspace.channelName}`;
  }, 60_000);

  it("syncs Doc pins across desktop and mobile, clears only displayed versions/comments while keeping selected Discussion unreads visible, and survives >200 caps and revocation", async ({ web }) => {
    const { api, browser, database, server, signIn, workspace } = web;
    const dailyDoc = (
      await api<{ doc: { id: string; ref: string; conversation_id: string } }>(
        "POST",
        "/api/docs",
        {
          title: "Pier 日志：每天发生了什么",
          home: publicChannel,
          content: "第一期：早间进展。",
        },
        writer.token,
      )
    ).doc;

    const privateDoc = (
      await api<{ doc: { id: string; ref: string; conversation_id: string } }>(
        "POST",
        "/api/docs",
        {
          title: "私密项目日报",
          home: `#${secretChannelName}`,
          content: "私密第一期。",
        },
        writer.token,
      )
    ).doc;

    const desktopContext = await browser.newContext({
      viewport: { width: 1280, height: 800 },
      serviceWorkers: "block",
    });
    const mobileContext = await browser.newContext({
      viewport: { width: 375, height: 812 },
      deviceScaleFactor: 3,
      isMobile: true,
      hasTouch: true,
      serviceWorkers: "block",
    });

    const dPage = await desktopContext.newPage();
    const mPage = await mobileContext.newPage();
    try {
      await signIn(dPage, reader.token);
      await signIn(mPage, reader.token);

      const dNav = dPage.locator('nav[aria-label="Conversations"]');
      const mNav = mPage.locator('nav[aria-label="Conversations"]');

      // 1) Docs list has NO hover pin controls on rows.
      await dNav.locator('a[href="#/docs"]').click();
      await dPage.getByRole("heading", { name: "Docs", exact: true }).waitFor();
      expect(await dPage.locator("main button[data-doc-pin], button[aria-label^='Pin D-']").count()).toBe(0);

      // 2) Mobile pins `dailyDoc` from DocPage -> MoreMenu (`Pin`), zero horizontal overflow, >= 44px row on `#/`.
      await mPage.goto(`${server.url}/#/d/${dailyDoc.ref}`, { waitUntil: "networkidle" });
      await mPage.getByRole("heading", { name: "Pier 日志：每天发生了什么" }).waitFor();
      const mobileDocWidth = (await mPage.evaluate("document.documentElement.scrollWidth")) as number;
      expect(mobileDocWidth).toBeLessThanOrEqual(375);

      await mPage.getByRole("button", { name: `More actions for ${dailyDoc.ref}` }).click();
      await mPage.getByRole("menuitem", { name: "Pin", exact: true }).click();

      // Desktop receives live `doc:updated` and renders `dailyDoc` in `Pinned` without reader ever reloading.
      const dPinnedDaily = dNav.locator(`a[href="#/d/${dailyDoc.ref}"]`);
      await dPinnedDaily.waitFor();
      expect((await dPinnedDaily.textContent()) ?? "").toContain(dailyDoc.ref);
      expect((await dPinnedDaily.textContent()) ?? "").toContain("Pier 日志：每天发生了什么");

      // Mobile home `#/` also lists `dailyDoc` in `Pinned` with room for the latest discussion message.
      await mPage.getByRole("link", { name: "Back to all Docs" }).click();
      await mPage.getByRole("link", { name: "Back to all conversations" }).click();
      const mPinnedDaily = mNav.locator(`a[href="#/d/${dailyDoc.ref}"]`);
      await mPinnedDaily.waitFor();
      const mPinnedHeight = (await mPinnedDaily.boundingBox())?.height;
      expect(mPinnedHeight).toBe(56);
      expect((await mPage.evaluate("document.documentElement.scrollWidth")) as number).toBeLessThanOrEqual(375);

      // Pure-pinned Doc stays out of `Activity`, which the desktop opens by address or `G A` since T-1206.
      await dPage.evaluate('location.hash = "#/activity"');
      await dPage.getByRole("heading", { name: "Activity", exact: true }).waitFor();
      expect(await dPage.locator(`a[data-activity-target="${dailyDoc.ref}"]`).count()).toBe(0);

      // Desktop also pins `privateDoc` directly from DocPage header `Pin` button.
      await dPage.goto(`${server.url}/#/d/${privateDoc.ref}`, { waitUntil: "networkidle" });
      await dPage.locator("main").getByRole("button", { name: `Pin ${privateDoc.ref}` }).click();
      await expect
        .poll(async () => await dPage.locator("main").getByRole("button", { name: `Unpin ${privateDoc.ref}` }).getAttribute("aria-pressed"))
        .toBe("true");
      await mNav.locator(`a[href="#/d/${privateDoc.ref}"]`).waitFor();

      // Navigate away from `dailyDoc` on both devices, then run acceptance sequence: new version -> Discussion chat -> new comment.
      await dNav.locator('a[href="#/docs"]').click();
      await new Promise((resolve) => setTimeout(resolve, 5));

      await api(
        "POST",
        `/api/docs/${dailyDoc.ref}/edits`,
        { edits: [{ old_text: "第一期：早间进展。", new_text: "第一期：早间进展。\n\n第二期：午间更新。" }] },
        writer.token,
      );
      const discussionChat = (
        await api<{ message: { id: string; conv_seq: number } }>(
          "POST",
          `/api/conversations/${encodeURIComponent(dailyDoc.ref)}/messages`,
          { content: `@${reader.handle} 讨论区补充一条` },
          writer.token,
        )
      ).message;
      await api(
        "POST",
        `/api/docs/${dailyDoc.ref}/comments`,
        { quote: "第二期：午间更新。", body: "这一节很清楚。" },
        writer.token,
      );

      // Both Desktop and Mobile `Pinned` rows show `@ 3` unread before opening `dailyDoc`.
      await expect
        .poll(async () => (await dPinnedDaily.locator('[aria-label*="unread"]').textContent())?.trim())
        .toBe("@ 3");
      await expect
        .poll(async () => (await mPinnedDaily.locator('[aria-label*="unread"]').textContent())?.trim())
        .toBe("@ 3");

      // Reader clicks `dailyDoc` in Desktop `Pinned`: `v2` and the comment clear, leaving `@ 1` visible EVEN WHILE SELECTED,
      // top `Docs` nav does not duplicate `aria-current="page"`, `#/docs` also shows `@ 1`, and writer's receipt stays `pending`.
      await dPinnedDaily.click();
      await dPage.locator(`article[aria-label="Text of ${dailyDoc.ref}"]`).getByText("第二期：午间更新。").waitFor();
      await expect.poll(async () => await dPinnedDaily.getAttribute("aria-current")).toBe("page");
      expect(await dNav.locator('a[href="#/docs"]').getAttribute("aria-current")).toBeNull();

      await expect
        .poll(async () => (await dPinnedDaily.locator('[aria-label*="unread"]').textContent())?.trim())
        .toBe("@ 1");
      await expect
        .poll(async () => (await mPinnedDaily.locator('[aria-label*="unread"]').textContent())?.trim())
        .toBe("@ 1");

      const receiptsAfterDocPage = await api<ReceiptsResponse>(
        "GET",
        `/api/conversations/${encodeURIComponent(dailyDoc.ref)}/receipts?from_seq=1&to_seq=${discussionChat.conv_seq + 5}`,
        undefined,
        writer.token,
      );
      expect(receiptsAfterDocPage.receipts[discussionChat.id]?.find((r) => r.actor_id === reader.id)?.state).toBe("pending");

      await dNav.locator('a[href="#/docs"]').click();
      const docsPageDailyRow = dPage.locator(`main a[href="#/d/${dailyDoc.ref}"]`);
      // The list can render cached counts while its Doc inbox query refreshes.
      await expect
        .poll(async () => (await docsPageDailyRow.locator('[aria-label*="unread"]').textContent())?.trim())
        .toBe("@ 1");

      // Clear the Discussion chat by opening Discussion (`#/c/D-n`), then verify raced `v3` body stays unread while `v2` is on screen.
      await dPinnedDaily.click();
      // The toolbar's link: the foot offers the unread mention there too (T-2172).
      await dPage.locator("[data-doc-toolbar]").getByRole("link", { name: "Discussion" }).click();
      await expect.poll(async () => await dPinnedDaily.locator('[aria-label*="unread"]').count()).toBe(0);
      await dPinnedDaily.click();
      await dPage.locator(`article[aria-label="Text of ${dailyDoc.ref}"]`).getByText("第二期：午间更新。").waitFor();

      let releaseV3Body: (() => void) | undefined;
      await dPage.route(`**/api/docs/${dailyDoc.ref}`, async (route) => {
        if (route.request().method() !== "GET") {
          await route.continue();
          return;
        }
        const upstream = await route.fetch();
        const body = await upstream.body();
        const status = upstream.status();
        const headers = upstream.headers();
        await new Promise<void>((release) => {
          releaseV3Body = release;
        });
        await route.fulfill({ status, headers, body });
      });

      await api(
        "POST",
        `/api/docs/${dailyDoc.ref}/edits`,
        { edits: [{ old_text: "第二期：午间更新。", new_text: "第二期：午间更新。\n\n第三期：晚间汇总。" }] },
        writer.token,
      );

      // While `v3` GET is held in flight and browser still displays `v2`, `v3` must stay unread (`1`).
      await expect.poll(async () => releaseV3Body !== undefined).toBe(true);
      await expect
        .poll(async () => (await dPinnedDaily.locator('[aria-label*="unread"]').textContent())?.trim())
        .toBe("1");

      // Releasing `v3` renders it on screen and immediately clears the unread badge to `0`.
      releaseV3Body?.();
      await dPage.locator(`article[aria-label="Text of ${dailyDoc.ref}"]`).getByText("第三期：晚间汇总。").waitFor();
      await expect.poll(async () => await dPinnedDaily.locator('[aria-label*="unread"]').count()).toBe(0);
      await dPage.unroute(`**/api/docs/${dailyDoc.ref}`);

      // 3) Push both pinned Docs past 200 newer Docs AND 200 newer unread Tasks, then update both from `writer`:
      //    both Desktop and Mobile still list them in `Pinned` and display `1` unread.
      await dNav.locator('a[href="#/docs"]').click();
      await seedNewerDocs(database.db, writer.id, 201);
      // Publish the last filler Doc through the API so connected clients refresh the over-limit list.
      await api("POST", "/api/docs", { title: "Filler Doc 201", content: "Filler." }, writer.token);
      await api(
        "POST",
        `/api/docs/${dailyDoc.ref}/edits`,
        { edits: [{ old_text: "第三期：晚间汇总。", new_text: "第四期：破 200 窗口更新。" }] },
        writer.token,
      );
      await api(
        "POST",
        `/api/docs/${privateDoc.ref}/edits`,
        { edits: [{ old_text: "私密第一期。", new_text: "私密第二期。" }] },
        writer.token,
      );
      await new Promise((resolve) => setTimeout(resolve, 5));
      await seedUnreadTasks(database.db, reader.id, workspace.agentId, 202);

      // Both devices receive the live update past both 200-item windows WITHOUT needing a reload,
      // and a full cold reload also preserves both pinned Docs and their unread counts.
      await expect
        .poll(async () => (await dNav.locator(`a[href="#/d/${dailyDoc.ref}"] [aria-label*="unread"]`).textContent())?.trim())
        .toBe("1");
      await expect
        .poll(async () => (await mNav.locator(`a[href="#/d/${dailyDoc.ref}"] [aria-label*="unread"]`).textContent())?.trim())
        .toBe("1");

      await dPage.reload({ waitUntil: "networkidle" });
      await mPage.reload({ waitUntil: "networkidle" });
      await expect
        .poll(async () => (await dNav.locator(`a[href="#/d/${dailyDoc.ref}"] [aria-label*="unread"]`).textContent())?.trim())
        .toBe("1");
      await expect
        .poll(async () => (await mNav.locator(`a[href="#/d/${dailyDoc.ref}"] [aria-label*="unread"]`).textContent())?.trim())
        .toBe("1");
      await expect
        .poll(async () => (await dNav.locator(`a[href="#/d/${privateDoc.ref}"] [aria-label*="unread"]`).textContent())?.trim())
        .toBe("1");
      await expect
        .poll(async () => (await mNav.locator(`a[href="#/d/${privateDoc.ref}"] [aria-label*="unread"]`).textContent())?.trim())
        .toBe("1");

      // 4) Revoking `reader` from the private Home channel live-removes `privateDoc` from both Desktop and Mobile `Pinned`.
      await api(
        "DELETE",
        `/api/channels/${encodeURIComponent(secretChannelName)}/members/${encodeURIComponent(reader.handle)}`,
        undefined,
        workspace.owner.token,
      );
      await expect.poll(async () => await dNav.locator(`a[href="#/d/${privateDoc.ref}"]`).count()).toBe(0);
      await expect.poll(async () => await mNav.locator(`a[href="#/d/${privateDoc.ref}"]`).count()).toBe(0);

      // 5) Keyboard-unpinning the last remaining pinned Doc on Desktop moves focus cleanly to the `Docs` nav link,
      //    and re-pinning then archiving removes it from both devices.
      const unpinButton = dNav.locator(`button[data-doc-pin="${dailyDoc.conversation_id}"]`);
      await unpinButton.focus();
      await dPage.keyboard.press("Enter");
      await expect.poll(async () => await dNav.locator(`a[href="#/d/${dailyDoc.ref}"]`).count()).toBe(0);
      await expect.poll(async () => await mNav.locator(`a[href="#/d/${dailyDoc.ref}"]`).count()).toBe(0);
      expect(await dPage.evaluate('document.activeElement?.getAttribute("href")')).toBe("#/docs");

      await api("POST", `/api/conversations/${encodeURIComponent(dailyDoc.ref)}/pin`, { pinned: true }, reader.token);
      await expect.poll(async () => await dNav.locator(`a[href="#/d/${dailyDoc.ref}"]`).count()).toBe(1);
      await expect.poll(async () => await mNav.locator(`a[href="#/d/${dailyDoc.ref}"]`).count()).toBe(1);

      await setDocStatus(database.db, dailyDoc.id, "archived");
      // Trigger a Doc update broadcast (e.g. creating another Doc) and verify both devices drop the archived Doc.
      await api("POST", "/api/docs", { title: "Post-archive trigger", content: "Ok." }, writer.token);
      await expect.poll(async () => await dNav.locator(`a[href="#/d/${dailyDoc.ref}"]`).count()).toBe(0);
      await expect.poll(async () => await mNav.locator(`a[href="#/d/${dailyDoc.ref}"]`).count()).toBe(0);
    } finally {
      await desktopContext.close();
      await mobileContext.close();
    }
  }, 60_000);
});
