/**
 * End-to-end WebKit verification for message receipts on desktop (1280x800, mouse + keyboard)
 * and phone (375x812, coarse-pointer touch, zero horizontal overflow) (T-160):
 *
 * 1. Persistent inline receipt renders only on the signed-in person's latest loaded chat message
 *    that has recipients, stays blank when all recipients are `pending`, omits checkmarks and
 *    partial counts (`"Seen by <read> · Received by <received>"`), and is not displaced by a
 *    plain broadcast without recipients or another person's message.
 * 2. Scenario A: two consecutive own messages mentioning the same actor where the first remains
 *    `pending` and the second is `read` — inline receipt appears only on the second message, and
 *    opening `"⋯ → Receipts"` on each message (including via keyboard) reports that message's own
 *    stored receipt state (`Not received yet` on the first, `Seen` on the second).
 * 3. Scenario B: three recipients on one message in `read`, `received`, and `pending` states —
 *    on `375x812` mobile touch, inline shows `"Seen by <read> · Received by <received>"`, and
 *    tapping `"⋯ → Receipts"` clearly distinguishes all three recipients without horizontal
 *    overflow; sending a newer all-pending continued message clears the inline caption while
 *    keeping `"⋯ → Receipts"` accessible on tap for both messages.
 */

import { expect } from "vitest";

import type { SendMessageResponse } from "../packages/shared/src/protocol/index.ts";
import * as schema from "../packages/server/src/db/schema.ts";
import { createActor, createConversation, type TestActor } from "../packages/server/src/db/testing.ts";
import { markReadMessages, markReceived } from "../packages/server/src/messages/receipts.ts";
import { describeWeb, webTest as it } from "./web/harness.ts";

describeWeb("Message receipts on desktop and 375px phone in WebKit (T-160)", () => {
  let otherHuman: TestActor;
  let agentAlpha: TestActor;
  let agentBravo: TestActor;
  let agentCharlie: TestActor;
  let channelA = "";
  let channelB = "";

  it.beforeAll(async ({ web: { database, workspace } }) => {
    const seeded = await database.db.transaction(async (tx) => {
      const human = await createActor(tx, "human", { role: "member" });
      const a = await createActor(tx, "agent");
      const b = await createActor(tx, "agent");
      const c = await createActor(tx, "agent");
      const convA = await createConversation(
        tx,
        { kind: "channel", name: "receipts-a" },
        [workspace.ownerId, human.id, a.id, b.id, c.id],
      );
      const convB = await createConversation(
        tx,
        { kind: "channel", name: "receipts-b" },
        [workspace.ownerId, human.id, a.id, b.id, c.id],
      );
      await tx.insert(schema.conversationMembers).values([
        { conversationId: workspace.channelId, actorId: human.id },
        { conversationId: workspace.channelId, actorId: a.id },
        { conversationId: workspace.channelId, actorId: b.id },
        { conversationId: workspace.channelId, actorId: c.id },
      ]);
      return { human, a, b, c, channelA: `#${convA.name!}`, channelB: `#${convB.name!}` };
    });

    otherHuman = seeded.human;
    agentAlpha = seeded.a;
    agentBravo = seeded.b;
    agentCharlie = seeded.c;
    channelA = seeded.channelA;
    channelB = seeded.channelB;
    // Starting the shared server and browser counts toward this hook; the default 10 s is short on a busy machine.
  }, 60_000);

  it(
    "scenario A (desktop + keyboard): shows inline receipt only on the latest own message with recipients and preserves each message's own receipt state in ⋯ -> Receipts",
    async ({ web: { api, browser, database, server, signIn, workspace } }) => {
      const encodedA = encodeURIComponent(channelA);

      // Another human mentions the owner: owner must never see "Seen by <owner>" or a Receipts menu item on someone else's message.
      const otherMsg = (
        await api<SendMessageResponse>(
          "POST",
          `/api/conversations/${encodedA}/messages`,
          { content: `Hey @${workspace.owner.handle}, take a look.` },
          otherHuman.token,
        )
      ).message;

      // Two consecutive own messages mentioning agentAlpha: first stays pending, second is marked read.
      const firstOwn = (
        await api<SendMessageResponse>("POST", `/api/conversations/${encodedA}/messages`, {
          content: `First ask for @${agentAlpha.handle} before reassignment`,
        })
      ).message;

      const secondOwn = (
        await api<SendMessageResponse>("POST", `/api/conversations/${encodedA}/messages`, {
          content: `Second ask for @${agentAlpha.handle}`,
        })
      ).message;

      // Mark ONLY the second message read (e.g. sparse inline mention delivery), leaving the first message pending.
      await database.db.transaction(async (tx) => {
        await markReadMessages(tx, agentAlpha.id, [secondOwn.id], new Set());
      });

      // Plain broadcast without recipients: must not displace secondOwn's inline receipt and must not expose ⋯ -> Receipts.
      const broadcastOwn = (
        await api<SendMessageResponse>("POST", `/api/conversations/${encodedA}/messages`, {
          content: "Ordinary broadcast with no recipients",
        })
      ).message;

      const context = await browser.newContext({
        viewport: { width: 1280, height: 800 },
        serviceWorkers: "block",
      });
      const page = await context.newPage();

      try {
        await signIn(page, workspace.owner.token);
        await page.goto(`${server.url}/#/c/${encodeURIComponent("receipts-a")}`, { waitUntil: "networkidle" });
        await page.locator(`li[data-conv-seq="${broadcastOwn.conv_seq}"]`).waitFor();
        const focusedLabel = async () =>
          (await page.evaluate('document.activeElement?.getAttribute("aria-label") ?? ""')) as string;

        // Exactly one persistent inline receipt in the timeline, on secondOwn, with plain words and no checkmarks.
        const inlineReceipts = page.locator('[data-message-receipts="inline"]');
        expect(await inlineReceipts.count()).toBe(1);
        const secondRowInline = page.locator(`li[data-conv-seq="${secondOwn.conv_seq}"] [data-message-receipts="inline"]`);
        expect(await secondRowInline.textContent()).toBe(`Seen by ${agentAlpha.handle}`);
        expect(await page.locator("ol").textContent()).not.toContain("✓");

        // Plain broadcast and other human's message do NOT offer "Receipts" in their ⋯ menus.
        for (const seq of [otherMsg.conv_seq, broadcastOwn.conv_seq]) {
          await page.locator(`li[data-conv-seq="${seq}"]`).hover();
          await page.getByRole("button", { name: `More actions for message ${seq}` }).click();
          await page.getByRole("menuitem", { name: "Copy text" }).waitFor();
          expect(await page.getByRole("menuitem", { name: "Receipts" }).count()).toBe(0);
          await page.keyboard.press("Escape");
          // The menu gives focus back to its ⋯ button a moment after it closes. Wait for that, or the late
          // return takes focus from the next button and Enter opens this message's menu again.
          await page.getByRole("menu").waitFor({ state: "detached" });
          await expect.poll(focusedLabel, { timeout: 5_000 }).toBe(`More actions for message ${seq}`);
        }

        // Keyboard flow on firstOwn: focus ⋯ button -> Enter -> select "Receipts" -> shows Not received yet -> Escape restores focus to ⋯ button.
        const firstMoreButton = page.getByRole("button", { name: `More actions for message ${firstOwn.conv_seq}` });
        await firstMoreButton.focus();
        await expect.poll(focusedLabel, { timeout: 5_000 }).toBe(`More actions for message ${firstOwn.conv_seq}`);
        await page.keyboard.press("Enter");
        const receiptsMenuItem = page.getByRole("menuitem", { name: "Receipts" });
        await receiptsMenuItem.waitFor();
        await receiptsMenuItem.focus();
        await page.keyboard.press("Enter");

        const dialog = page.getByRole("dialog", { name: "Receipts" });
        await dialog.waitFor();
        const firstActorRow = dialog.locator(`li[data-receipt-actor="${agentAlpha.handle}"]`);
        expect(await firstActorRow.getAttribute("data-receipt-state")).toBe("pending");
        expect(await firstActorRow.textContent()).toContain("Not received yet");

        await page.keyboard.press("Escape");
        await expect.poll(async () => dialog.isVisible(), { timeout: 5_000 }).toBe(false);
        await expect.poll(focusedLabel, { timeout: 5_000 }).toBe(`More actions for message ${firstOwn.conv_seq}`);

        // Inspecting secondOwn via ⋯ -> Receipts shows Seen.
        await page.locator(`li[data-conv-seq="${secondOwn.conv_seq}"]`).hover();
        await page.getByRole("button", { name: `More actions for message ${secondOwn.conv_seq}` }).click();
        await page.getByRole("menuitem", { name: "Receipts" }).click();
        await dialog.waitFor();
        const secondActorRow = dialog.locator(`li[data-receipt-actor="${agentAlpha.handle}"]`);
        expect(await secondActorRow.getAttribute("data-receipt-state")).toBe("read");
        expect(await secondActorRow.textContent()).toContain("Seen");
        await dialog.getByRole("button", { name: "Close" }).click();
      } finally {
        await context.close();
      }
    },
    45_000,
  );

  it(
    "scenario B (375x812 mobile touch): renders Seen/Received inline without partial counts and distinguishes read/received/pending in ⋯ -> Receipts with zero overflow",
    async ({ web: { api, browser, database, server, signIn, workspace } }) => {
      const encodedB = encodeURIComponent(channelB);

      const threeWayMsg = (
        await api<SendMessageResponse>("POST", `/api/conversations/${encodedB}/messages`, {
          content: `Sync check @${agentAlpha.handle} @${agentBravo.handle} @${agentCharlie.handle}`,
        })
      ).message;

      await database.db.transaction(async (tx) => {
        await markReadMessages(tx, agentAlpha.id, [threeWayMsg.id], new Set());
        await markReceived(tx, agentBravo.id, [threeWayMsg.id], new Set());
        // agentCharlie stays pending.
      });

      const context = await browser.newContext({
        viewport: { width: 375, height: 812 },
        deviceScaleFactor: 3,
        isMobile: true,
        hasTouch: true,
        serviceWorkers: "block",
      });
      const page = await context.newPage();

      try {
        await signIn(page, workspace.owner.token);
        await page.goto(`${server.url}/#/c/${encodeURIComponent("receipts-b")}`, { waitUntil: "networkidle" });
        const threeWayRow = page.locator(`li[data-conv-seq="${threeWayMsg.conv_seq}"]`);
        await threeWayRow.waitFor();

        const inline = threeWayRow.locator('[data-message-receipts="inline"]');
        expect(await inline.textContent()).toBe(`Seen by ${agentAlpha.handle} · Received by ${agentBravo.handle}`);
        expect(await inline.textContent()).not.toContain("of 3");

        const streamScrollWidth = (await page.evaluate("document.documentElement.scrollWidth")) as number;
        expect(streamScrollWidth).toBeLessThanOrEqual(375);

        // Open ⋯ -> Receipts on 375px mobile touch and verify all 3 recipients are separated and legible without overflow.
        await page.getByRole("button", { name: `More actions for message ${threeWayMsg.conv_seq}` }).tap();
        await page.getByRole("menuitem", { name: "Receipts" }).tap();

        const dialog = page.getByRole("dialog", { name: "Receipts" });
        await dialog.waitFor();
        expect((await page.evaluate("document.documentElement.scrollWidth")) as number).toBeLessThanOrEqual(375);

        const rowRead = dialog.locator(`li[data-receipt-actor="${agentAlpha.handle}"]`);
        const rowReceived = dialog.locator(`li[data-receipt-actor="${agentBravo.handle}"]`);
        const rowPending = dialog.locator(`li[data-receipt-actor="${agentCharlie.handle}"]`);

        expect(await rowRead.getAttribute("data-receipt-state")).toBe("read");
        expect(await rowRead.textContent()).toContain("Seen");
        expect(await rowReceived.getAttribute("data-receipt-state")).toBe("received");
        expect(await rowReceived.textContent()).toContain("Received");
        expect(await rowPending.getAttribute("data-receipt-state")).toBe("pending");
        expect(await rowPending.textContent()).toContain("Not received yet");

        const boxRead = await rowRead.boundingBox();
        const boxReceived = await rowReceived.boundingBox();
        const boxPending = await rowPending.boundingBox();
        expect(boxRead).not.toBeNull();
        expect(boxReceived).not.toBeNull();
        expect(boxPending).not.toBeNull();
        expect(boxReceived!.y).toBeGreaterThanOrEqual(boxRead!.y + boxRead!.height - 1);
        expect(boxPending!.y).toBeGreaterThanOrEqual(boxReceived!.y + boxReceived!.height - 1);

        await dialog.getByRole("button", { name: "Close" }).tap();
        await expect.poll(async () => dialog.isVisible(), { timeout: 5_000 }).toBe(false);

        // Sending a newer continued own message whose recipient is still pending hides inline receipts completely,
        // while tapping that continued row on 375px reveals its touchBar ⋯ -> Receipts entry.
        const latestPending = (
          await api<SendMessageResponse>("POST", `/api/conversations/${encodedB}/messages`, {
            content: `Follow-up for @${agentCharlie.handle}`,
          })
        ).message;

        const latestRow = page.locator(`li[data-conv-seq="${latestPending.conv_seq}"]`);
        await latestRow.waitFor();
        await expect.poll(async () => page.locator('[data-message-receipts="inline"]').count(), { timeout: 5_000 }).toBe(0);

        // Tap the row outside the clickable @mention link (T-152) to reveal the continued row's touch action bar.
        await latestRow.tap({ position: { x: 24, y: 10 } });
        await page.getByRole("button", { name: `More actions for message ${latestPending.conv_seq}` }).tap();
        await page.getByRole("menuitem", { name: "Receipts" }).tap();
        await dialog.waitFor();
        expect(await dialog.locator("li[data-receipt-actor]").count()).toBe(1);
        expect(await dialog.locator(`li[data-receipt-actor="${agentCharlie.handle}"]`).textContent()).toContain(
          "Not received yet",
        );
        await dialog.getByRole("button", { name: "Close" }).tap();
      } finally {
        await context.close();
      }
    },
    45_000,
  );
});
