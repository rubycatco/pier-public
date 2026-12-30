/**
 * End-to-end WebKit verification for message receipts on desktop (1280x800, mouse + keyboard)
 * and phone (375x812, coarse-pointer touch, zero horizontal overflow) (T-160):
 *
 * 1. The signed-in person's latest channel message with recipients gives a delivery count.
 *    Only agents at work keep a separate avatar to open their transcript. A confirmed broadcast
 *    replaces all but the thinking avatars with a hint on the new message (T-1101).
 * 2. Scenario A: two consecutive own messages mentioning the same actor where the first remains
 *    `pending` and the second is `read` — inline receipt appears only on the second message, and
 *    opening `"⋯ → Receipts"` on each message (including via keyboard) reports that message's own
 *    stored receipt state (`Not received yet` on the first, `Seen` on the second).
 * 3. Scenario B: three recipients on one message in `read`, `received`, and `pending` states —
 *    tapping the count on a phone distinguishes all three recipients without horizontal
 *    overflow. Sending a follow-up moves the summary to it and keeps the menu accessible.
 * 4. Scenario C (T-929): an agent whose Run at work was given the message in a turn that has not ended shows a
 *    spinner (T-934), and hovering it opens its live transcript; an agent whose turn given the message ended
 *    counts as received, though its Run is at work again.
 * 5. Scenario D (T-948): a called agent at work in the message's thread shows that on its avatar, so the working line
 *    under the message leaves it out and names only agents the avatars do not cover; another person, who sees no
 *    avatars on the owner's message, still sees everyone on the working line.
 * 6. Scenario E (T-1101): a phone shows the hint on a new Doc Discussion message until someone answers it.
 * 7. Scenario F (T-1174): the live transcript says how full the Run's context is, and opening a step's output keeps
 *    that step in view rather than following the transcript to its end, until the reader scrolls back there.
 * 8. Scenario G (T-1756): beside a message its one recipient has not received stands what the agent is busy with, on
 *    one line at 375px, and the details say it in full. It goes back to `Pending` once the queue gives no reason.
 */

import { expect } from "vitest";

import type { QueuedWakeDto, RunDto, RunLogsResponse, SendMessageResponse } from "../packages/shared/src/protocol/index.ts";
import * as schema from "../packages/server/src/db/schema.ts";
import { createActor, createConversation, type TestActor } from "../packages/server/src/db/testing.ts";
import { markReadMessages, markReceived } from "../packages/server/src/messages/receipts.ts";
import { describeWeb, webTest as it } from "./web/harness.ts";

/** Run in the page: whether an element's text is cut short. */
const cut = (node: { readonly scrollWidth: number; readonly clientWidth: number }) => node.scrollWidth > node.clientWidth;

/** Antigravity's command number `n` in a transcript, printing 30 + n lines, so each output's button is named apart. */
function antigravityStep(n: number): RunLogsResponse["entries"][number] {
  return {
    at: new Date().toISOString(),
    kind: "tool",
    tool: "run_command",
    input: JSON.stringify({ CommandLine: `pier usage --step ${n}`, WaitMsBeforeAsync: 5000, toolSummary: `Step ${n}` }),
    output: `Command exited with code 0.\n\nCommand output:\n${Array.from({ length: 30 + n }, (_, line) => `step ${n} line ${line + 1}`).join("\n")}`,
    ok: true,
    exit_code: 0,
  };
}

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
    "scenario A (desktop + keyboard): replaces the last receipt after a confirmed broadcast and preserves each message's own receipt state in ⋯ -> Receipts",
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

      // No recipients: wait for the trace before displacing secondOwn's inline receipt.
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
      let recorded = false;
      let requests = 0;
      let announceTrace: () => void;
      await page.routeWebSocket("**/ws/web", (ws) => {
        ws.connectToServer();
        announceTrace = () => ws.send(JSON.stringify({ type: "trace:new" }));
      });
      await page.route(`**/api/debug/messages/${broadcastOwn.id}/trace`, (route) => {
        requests++;
        if (recorded) return route.continue();
        const { id, conversation_id, conv_seq } = broadcastOwn;
        return route.fulfill({ json: { message: { id, conversation_id, conv_seq }, traces: [] } });
      });

      try {
        await signIn(page, workspace.owner.token);
        await page.goto(`${server.url}/#/c/${encodeURIComponent("receipts-a")}`, { waitUntil: "networkidle" });
        await page.locator(`li[data-conv-seq="${broadcastOwn.conv_seq}"]`).waitFor();
        const focusedLabel = async () =>
          (await page.evaluate('document.activeElement?.getAttribute("aria-label") ?? ""')) as string;

        // Only secondOwn has a summary, with the reader named in its accessible description.
        const inlineReceipts = page.locator('[data-message-receipts="inline"]');
        expect(await inlineReceipts.count()).toBe(1);
        const secondRowInline = page.locator(`li[data-conv-seq="${secondOwn.conv_seq}"] [data-message-receipts="inline"]`);
        expect(await secondRowInline.getAttribute("aria-label")).toBe(`Receipts: @${agentAlpha.handle} has read it`);
        expect(await secondRowInline.locator("[data-receipt-summary]").innerText()).toContain("Received");
        expect(await secondRowInline.locator("[data-receipt-avatar]").count()).toBe(0);
        expect(await page.locator("ol").textContent()).not.toContain("✓");

        const hint = page.locator(`li[data-conv-seq="${broadcastOwn.conv_seq}"]`).getByText("No agent was woken. Mention one with @.");
        expect(requests).toBeGreaterThan(0);
        expect(await hint.count()).toBe(0);
        recorded = true;
        announceTrace!();
        await hint.waitFor();
        expect(await inlineReceipts.count()).toBe(0);
        const confirmed = requests;
        announceTrace!();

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
        expect(requests).toBe(confirmed);

        const next = (await api<SendMessageResponse>("POST", `/api/conversations/${encodedA}/messages`, {
          content: `@${agentAlpha.handle} please take a look.`,
        })).message;
        await page.locator(`li[data-conv-seq="${next.conv_seq}"] [data-receipt-summary]`).waitFor();
        expect(await hint.count()).toBe(0);
      } finally {
        await context.close();
      }
    },
    45_000,
  );

  it(
    "scenario B (375x812 mobile touch): opens all three states from the delivery count, including on a continued row via the menu",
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
        const summary = inline.locator("[data-receipt-summary]");
        expect(await summary.innerText()).toContain("2/3 received");
        expect(await inline.locator("[data-receipt-avatar]").count()).toBe(0);
        expect(await inline.getAttribute("aria-label")).toContain(`@${agentCharlie.handle} has not received it yet`);
        expect(await inline.evaluate((node) => !!node.parentElement?.querySelector("[data-seq-anchor]"))).toBe(true);

        const streamScrollWidth = (await page.evaluate("document.documentElement.scrollWidth")) as number;
        expect(streamScrollWidth).toBeLessThanOrEqual(375);

        await summary.tap();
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

        // The pending summary moves to the follow-up,
        // while tapping that continued row on 375px reveals its touchBar ⋯ -> Receipts entry.
        const latestPending = (
          await api<SendMessageResponse>("POST", `/api/conversations/${encodedB}/messages`, {
            content: `Follow-up for @${agentCharlie.handle}`,
          })
        ).message;

        const latestRow = page.locator(`li[data-conv-seq="${latestPending.conv_seq}"]`);
        await latestRow.waitFor();
        // The agent has no machine to run on, and that is what the message waits for (T-1756).
        await latestRow.locator("[data-receipt-summary]").getByText(`${agentCharlie.handle} · No computer set`).waitFor();
        expect(await page.locator('[data-message-receipts="inline"]').count()).toBe(1);

        // Tap the row outside the clickable @mention link (T-152) to reveal the continued row's touch action bar.
        await latestRow.tap({ position: { x: 24, y: 10 } });
        await page.getByRole("button", { name: `More actions for message ${latestPending.conv_seq}` }).tap();
        await page.getByRole("menuitem", { name: "Receipts" }).tap();
        await dialog.waitFor();
        expect(await dialog.locator("li[data-receipt-actor]").count()).toBe(1);
        expect(await dialog.locator(`li[data-receipt-actor="${agentCharlie.handle}"]`).textContent()).toContain(
          "Not received yet",
        );
        await dialog.getByText("the agent has no runtime or computer set, so it cannot be woken").waitFor();
        await dialog.getByRole("button", { name: "Close" }).tap();
      } finally {
        await context.close();
      }
    },
    45_000,
  );

  it(
    "scenario C (desktop, T-929): shows a spinner only on the agent whose turn given the message is still at work, and hovering it opens its live transcript",
    async ({ web: { api, browser, database, server, signIn, workspace } }) => {
      const conversation = await database.db.transaction((tx) =>
        createConversation(tx, { kind: "channel", name: "receipts-c" }, [workspace.ownerId, agentBravo.id, agentCharlie.id]),
      );
      const asked = (
        await api<SendMessageResponse>("POST", `/api/conversations/${encodeURIComponent("#receipts-c")}/messages`, {
          content: `@${agentBravo.handle} @${agentCharlie.handle} what do you think?`,
        })
      ).message;

      const runIds = await database.db.transaction(async (tx) => {
        await markReceived(tx, agentBravo.id, [asked.id], new Set());
        await markReceived(tx, agentCharlie.id, [asked.id], new Set());
        const live = (agentId: string) => ({
          agentId,
          targetConversationId: conversation.id,
          runnerId: workspace.runnerId,
          runtime: "claude",
          status: "running" as const,
          startedAt: new Date(Date.now() - 60_000),
          leaseExpiresAt: new Date(Date.now() + 10 * 60_000),
        });
        const runs = await tx
          .insert(schema.runs)
          .values([live(agentBravo.id), live(agentCharlie.id)])
          .returning({ id: schema.runs.id, agentId: schema.runs.agentId });
        const bravoRun = runs.find((run) => run.agentId === agentBravo.id)!.id;
        const charlieRun = runs.find((run) => run.agentId === agentCharlie.id)!.id;
        const delivered = (agentId: string, runId: string) => ({
          at: new Date(Date.now() - 50_000),
          step: "delivered",
          reason: "mention",
          agentId,
          conversationId: conversation.id,
          runId,
          deliverySeq: 1,
        });
        const traces = await tx
          .insert(schema.wakeTraces)
          .values([
            delivered(agentBravo.id, bravoRun),
            delivered(agentCharlie.id, charlieRun),
            // Charlie's turn given the message ended; its Run is at work again on something else.
            { at: new Date(Date.now() - 40_000), step: "turn_end", reason: "ok", agentId: agentCharlie.id, conversationId: conversation.id, runId: charlieRun, deliverySeq: 1 },
          ])
          .returning({ id: schema.wakeTraces.id, step: schema.wakeTraces.step });
        await tx
          .insert(schema.wakeTraceSources)
          .values(traces.filter((trace) => trace.step === "delivered").map((trace) => ({ traceId: trace.id, messageId: asked.id })));
        return { bravoRun };
      });

      const context = await browser.newContext({ viewport: { width: 1280, height: 800 }, serviceWorkers: "block" });
      const page = await context.newPage();
      const logs: RunLogsResponse = {
        run_id: runIds.bravoRun,
        first: 0,
        total: 1,
        entries: [{ at: new Date().toISOString(), kind: "text", text: "Reading the thread before I answer." }],
      };
      await page.route(`**/api/runs/${runIds.bravoRun}/logs*`, (route) => route.fulfill({ json: logs }));

      try {
        await signIn(page, workspace.owner.token);
        await page.goto(`${server.url}/#/c/${encodeURIComponent("receipts-c")}`, { waitUntil: "networkidle" });
        const row = page.locator(`li[data-conv-seq="${asked.conv_seq}"] [data-message-receipts="inline"]`);
        const bravo = row.locator(`[data-receipt-avatar="${agentBravo.handle}"]`);
        await expect.poll(async () => bravo.getAttribute("data-receipt-state"), { timeout: 10_000 }).toBe("thinking");
        expect(await row.locator("[data-receipt-summary]").innerText()).toContain("2/2 received");
        expect(await row.locator("[data-receipt-avatar]").count()).toBe(1);
        expect(await bravo.locator("[data-receipt-spinner]").count()).toBe(1);
        expect(await row.locator("[data-receipt-spinner]").count()).toBe(1);

        await bravo.hover();
        const card = page.getByRole("dialog", { name: `Live transcript of @${agentBravo.handle}` });
        await card.getByText("Reading the thread before I answer.").waitFor({ timeout: 10_000 });
        expect(await card.textContent()).toContain(`@${agentBravo.handle} is thinking`);
        await page.mouse.move(0, 0);
        await api("POST", `/api/conversations/${encodeURIComponent("#receipts-c")}/messages`, { content: "One more thing." });
        await page.getByText("No agent was woken. Mention one with @.").waitFor();
        expect(await bravo.getAttribute("data-receipt-state")).toBe("thinking");
        expect(await row.locator("[data-receipt-avatar]").count()).toBe(1);
      } finally {
        await context.close();
      }
    },
    45_000,
  );

  it(
    "scenario D (desktop, T-948): a called agent at work in the message's thread spins on its avatar instead of on the working line",
    async ({ web: { api, browser, database, server, signIn, workspace } }) => {
      // Agents of their own: an agent has one channel Run at a time, and scenario C left Runs at work.
      const { conversation, delta, echo, foxtrot } = await database.db.transaction(async (tx) => {
        const [d, e, f] = [await createActor(tx, "agent"), await createActor(tx, "agent"), await createActor(tx, "agent")];
        const channel = await createConversation(tx, { kind: "channel", name: "receipts-d" }, [
          workspace.ownerId,
          otherHuman.id,
          d.id,
          e.id,
          f.id,
        ]);
        return { conversation: channel, delta: d, echo: e, foxtrot: f };
      });
      const asked = (
        await api<SendMessageResponse>("POST", `/api/conversations/${encodeURIComponent("#receipts-d")}/messages`, {
          content: `@${delta.handle} @${echo.handle} please look into this`,
        })
      ).message;
      const thread = `#receipts-d:${asked.conv_seq}`;
      const reply = (
        await api<SendMessageResponse>("POST", `/api/conversations/${encodeURIComponent(thread)}/messages`, {
          content: "More detail in the thread.",
        })
      ).message;
      expect(reply.conversation_id).not.toBe(conversation.id);

      // Delta was called and works in the thread; later foxtrot, not called, works there too.
      const inThread = (agentId: string) => ({
        agentId,
        targetConversationId: reply.conversation_id,
        runnerId: workspace.runnerId,
        runtime: "claude",
        status: "running" as const,
        startedAt: new Date(Date.now() - 60_000),
        leaseExpiresAt: new Date(Date.now() + 10 * 60_000),
      });
      const deltaRun = await database.db.transaction(async (tx) => {
        await markReceived(tx, delta.id, [asked.id], new Set());
        await markReceived(tx, echo.id, [asked.id], new Set());
        const [run] = await tx.insert(schema.runs).values(inThread(delta.id)).returning({ id: schema.runs.id });
        return run!.id;
      });

      const context = await browser.newContext({ viewport: { width: 1280, height: 800 }, serviceWorkers: "block" });
      const page = await context.newPage();
      const logs: RunLogsResponse = {
        run_id: deltaRun,
        first: 0,
        total: 1,
        entries: [{ at: new Date().toISOString(), kind: "text", text: "Answering in the thread." }],
      };
      await page.route(`**/api/runs/${deltaRun}/logs*`, (route) => route.fulfill({ json: logs }));
      const message = page.locator(`li[data-conv-seq="${asked.conv_seq}"]`);
      const working = message.locator(`a[data-thread-working="${asked.conv_seq}"]`);
      const deltaAvatar = message.locator(`[data-receipt-avatar="${delta.handle}"]`);

      try {
        await signIn(page, workspace.owner.token);
        await page.goto(`${server.url}/#/c/${encodeURIComponent("receipts-d")}`, { waitUntil: "networkidle" });
        await expect.poll(async () => deltaAvatar.getAttribute("data-receipt-state"), { timeout: 10_000 }).toBe("thinking");
        expect(await message.locator("[data-receipt-summary]").innerText()).toContain("2/2 received");
        expect(await message.locator("[data-receipt-avatar]").count()).toBe(1);
        // Only the avatar says delta is at work: no working line under the message, though the thread link stays.
        expect(await working.count()).toBe(0);
        expect(await message.locator(`a[data-thread-trigger="${asked.conv_seq}"]`).count()).toBe(1);

        await deltaAvatar.hover();
        const card = page.getByRole("dialog", { name: `Live transcript of @${delta.handle}` });
        await card.getByText("Answering in the thread.").waitFor({ timeout: 10_000 });

        await database.db.insert(schema.runs).values(inThread(foxtrot.id));
        await page.reload({ waitUntil: "networkidle" });
        await expect.poll(async () => (await working.textContent())?.trim(), { timeout: 10_000 }).toBe(`@${foxtrot.handle}`);
        expect(await working.getAttribute("title")).toBe(`@${foxtrot.handle} is working in ${thread}`);
        expect(await deltaAvatar.getAttribute("data-receipt-state")).toBe("thinking");
      } finally {
        await context.close();
      }

      const otherContext = await browser.newContext({ viewport: { width: 1280, height: 800 }, serviceWorkers: "block" });
      const otherPage = await otherContext.newPage();
      try {
        await signIn(otherPage, otherHuman.token);
        await otherPage.goto(`${server.url}/#/c/${encodeURIComponent("receipts-d")}`, { waitUntil: "networkidle" });
        const otherWorking = otherPage.locator(`li[data-conv-seq="${asked.conv_seq}"] a[data-thread-working="${asked.conv_seq}"]`);
        await expect
          .poll(async () => (await otherWorking.textContent())?.trim(), { timeout: 10_000 })
          .toBe(`@${delta.handle}, @${foxtrot.handle}`);
        expect(await otherPage.locator('[data-message-receipts="inline"]').count()).toBe(0);
      } finally {
        await otherContext.close();
      }
    },
    60_000,
  );

  it(
    "scenario G (desktop and phone, T-1756): says beside a pending message where its recipient is busy, with a link there",
    async ({ web: { api, browser, database, server, signIn, workspace } }) => {
      // Short names that a second attempt on the same database does not repeat.
      const name = `g${Date.now() % 100_000}`;
      const { conversation, golf } = await database.db.transaction(async (tx) => {
        const agent = await createActor(tx, "agent", { handle: name });
        return { golf: agent, conversation: await createConversation(tx, { kind: "channel", name }, [workspace.ownerId, agent.id]) };
      });
      const send = async (content: string) =>
        (await api<SendMessageResponse>("POST", `/api/conversations/${encodeURIComponent(`#${name}`)}/messages`, { content })).message;
      const topic = await send("Draw the header of this page.");
      const asked = await send(`@${golf.handle} and what about the footer?`);

      let target = `#${name}:${topic.conv_seq}`;
      let waiting = true;
      const live = () => {
        const run = {
          id: "run-busy", agent_handle: golf.handle, runner_id: workspace.runnerId, runner_name: "laptop", runtime: "claude", for_task: false, status: "running",
          conversation: { id: "conv-busy", kind: "thread", name: null, target }, started_at: asked.created_at, activity: null, last_activity_at: null, last_said: null,
        } as RunDto;
        const wake: QueuedWakeDto = {
          agent_handle: golf.handle, runner_id: workspace.runnerId, runner_name: "laptop", runtime: "claude", for_task: false,
          conversation: { id: conversation.id, kind: "channel", name, target: `#${name}` },
          reason: "busy", since: asked.created_at, until: null, held_by: [run.id],
        };
        return { runs: [run], limits: [], queued: waiting ? [wake] : [] };
      };

      for (const phone of [false, true]) {
        const context = await browser.newContext({
          viewport: phone ? { width: 375, height: 812 } : { width: 1280, height: 800 }, isMobile: phone, hasTouch: phone, serviceWorkers: "block",
        });
        try {
          const page = await context.newPage();
          let announceRuns: () => void;
          await page.routeWebSocket("**/ws/web", (ws) => {
            ws.connectToServer();
            announceRuns = () => ws.send(JSON.stringify({ type: "run:status" }));
          });
          await page.route("**/api/runs", (route) => route.fulfill({ json: live() }));
          await signIn(page, workspace.owner.token);
          await page.goto(`${server.url}/#/c/${name}`);
          const inline = page.locator(`li[data-conv-seq="${asked.conv_seq}"] [data-message-receipts="inline"]`);
          const summary = inline.locator("[data-receipt-summary]");
          const words = summary.getByText(`${golf.handle} is busy in`, { exact: true });
          await words.waitFor();
          const reason = `its Run is at work in ${target} and comes here when that turn ends`;
          expect(await inline.getAttribute("title")).toBe(`@${golf.handle}: Not received yet, ${reason}`);

          // The details say it in full. Their link leads there and closes them.
          await summary.click();
          const dialog = page.getByRole("dialog", { name: "Receipts" });
          await dialog.getByText(reason).waitFor();
          await dialog.getByRole("link", { name: target }).click();
          await dialog.waitFor({ state: "detached" });
          await page.locator(`[data-thread-root-card="${topic.conv_seq}"]`).waitFor();
          await page.goto(`${server.url}/#/c/${name}`);
          await inline.getByRole("link", { name: `#${topic.conv_seq}`, exact: true }).click();
          await page.locator(`[data-thread-root-card="${topic.conv_seq}"]`).waitFor();
          await page.goto(`${server.url}/#/c/${name}`);

          if (phone) {
            // A long name is cut short: the line neither wraps nor widens the page. The words before it stay whole while they fit.
            target = "#a-channel-whose-name-does-not-fit-beside-the-time:839";
            announceRuns!();
            await inline.getByRole("link", { name: target }).waitFor();
            expect((await inline.boundingBox())!.height).toBeLessThan(24);
            expect((await page.evaluate("document.documentElement.scrollWidth")) as number).toBeLessThanOrEqual(375);
            await page.setViewportSize({ width: 430, height: 812 });
            await expect.poll(async () => [await words.evaluate(cut), await inline.getByRole("link").evaluate(cut)]).toEqual([false, true]);
            waiting = false;
            announceRuns!();
            await summary.getByText("Pending", { exact: true }).waitFor();
            expect(await inline.getByRole("link").count()).toBe(0);
          }
        } finally {
          await context.close();
        }
      }
    },
    60_000,
  );

  it(
    "scenario F (desktop, T-1174): shows the context's fill, and opening a step's output keeps it in view instead of following to the end",
    async ({ web: { api, browser, database, server, signIn, workspace } }) => {
      const { conversation, golf } = await database.db.transaction(async (tx) => {
        const g = await createActor(tx, "agent");
        const channel = await createConversation(tx, { kind: "channel", name: "receipts-f" }, [workspace.ownerId, g.id]);
        return { conversation: channel, golf: g };
      });
      const asked = (
        await api<SendMessageResponse>("POST", `/api/conversations/${encodeURIComponent("#receipts-f")}/messages`, {
          content: `@${golf.handle} what did the agents spend this fortnight?`,
        })
      ).message;
      const runId = await database.db.transaction(async (tx) => {
        await markReceived(tx, golf.id, [asked.id], new Set());
        const [run] = await tx
          .insert(schema.runs)
          .values({
            agentId: golf.id,
            targetConversationId: conversation.id,
            runnerId: workspace.runnerId,
            runtime: "antigravity",
            status: "running",
            startedAt: new Date(Date.now() - 60_000),
            leaseExpiresAt: new Date(Date.now() + 10 * 60_000),
          })
          .returning({ id: schema.runs.id });
        const [trace] = await tx
          .insert(schema.wakeTraces)
          .values({ at: new Date(Date.now() - 50_000), step: "delivered", reason: "mention", agentId: golf.id, conversationId: conversation.id, runId: run!.id, deliverySeq: 1 })
          .returning({ id: schema.wakeTraces.id });
        await tx.insert(schema.wakeTraceSources).values({ traceId: trace!.id, messageId: asked.id });
        return run!.id;
      });

      const entries = [1, 2, 3, 4, 5, 6].map(antigravityStep);
      let logs: RunLogsResponse = {
        run_id: runId,
        first: 0,
        total: entries.length,
        entries,
        context: { tokens: 84_846, window: 1_048_576, at: new Date().toISOString(), this_turn: true },
      };
      const context = await browser.newContext({ viewport: { width: 1280, height: 800 }, serviceWorkers: "block" });
      const page = await context.newPage();
      await page.route(`**/api/runs/${runId}/logs*`, (route) => route.fulfill({ json: logs }));

      try {
        await signIn(page, workspace.owner.token);
        await page.goto(`${server.url}/#/c/${encodeURIComponent("receipts-f")}`, { waitUntil: "networkidle" });
        const avatar = page.locator(`li[data-conv-seq="${asked.conv_seq}"] [data-receipt-avatar="${golf.handle}"]`);
        await expect.poll(async () => avatar.getAttribute("data-receipt-state"), { timeout: 10_000 }).toBe("thinking");
        await avatar.hover();
        const card = page.getByRole("dialog", { name: `Live transcript of @${golf.handle}` });
        await card.getByText("Step 6", { exact: true }).waitFor({ timeout: 10_000 });
        expect(await card.locator("[data-run-context]").textContent()).toMatch(/Context.*8% · 84\.8K of 1\.05M.*This turn · \d\d:\d\d/);
        // The runtime's wrapping and the command's leftover arguments are not shown.
        expect(await card.textContent()).not.toContain("Command exited with code");
        expect(await card.textContent()).not.toContain("WaitMsBeforeAsync");

        const scroller = card.locator("[data-run-transcript]");
        const gap = () => scroller.evaluate((el) => {
          const box = el.closest(".overflow-y-auto")!;
          return Math.round(box.scrollHeight - box.scrollTop - box.clientHeight);
        });
        // Whether the first line of `target` shows in the transcript's scrolling box.
        const startInView = (target: ReturnType<typeof card.locator>) =>
          target.evaluate((el) => {
            const box = el.closest(".overflow-y-auto")!.getBoundingClientRect();
            const rect = el.getBoundingClientRect();
            return rect.top >= box.top - 1 && rect.top + 16 <= box.bottom + 1;
          });
        const outputOf = (n: number) => card.getByText(new RegExp(`^step ${n} line 1\\n`));
        const toEnd = () => scroller.evaluate((el) => {
          const box = el.closest(".overflow-y-auto")!;
          box.scrollTop = box.scrollHeight;
        });
        await expect.poll(gap).toBeLessThan(2);

        // A step in the middle: its output opens where it is, and its first line stays in view.
        await card.getByRole("button", { name: "Output · 33 lines" }).click();
        await outputOf(3).waitFor();
        await page.waitForTimeout(300);
        expect(await startInView(outputOf(3))).toBe(true);
        expect(await gap()).toBeGreaterThan(100);

        // The last step, once the reader is back at the end.
        await toEnd();
        await expect.poll(gap).toBeLessThan(2);
        await card.getByRole("button", { name: "Output · 36 lines" }).click();
        await outputOf(6).waitFor();
        await page.waitForTimeout(300);
        expect(await startInView(outputOf(6))).toBe(true);
        expect(await startInView(card.getByText("Step 6", { exact: true }))).toBe(true);

        // Back at the end, it follows what comes next again.
        await toEnd();
        logs = { ...logs, total: logs.total + 1, entries: [...logs.entries, { at: new Date().toISOString(), kind: "text", text: "Writing up the totals now." }] };
        await card.getByText("Writing up the totals now.").waitFor({ timeout: 10_000 });
        await expect.poll(gap).toBeLessThan(2);
      } finally {
        await context.close();
      }
    },
    45_000,
  );

  it(
    "scenario E (phone): shows the hint after sending in a Doc Discussion and removes it on a reply",
    async ({ web: { api, browser, server, signIn, workspace } }) => {
      const { doc } = await api<{ doc: { ref: string } }>("POST", "/api/docs", {
        title: "Release notes",
        content: "Draft for this week.",
        home: channelA,
      });
      const context = await browser.newContext({
        viewport: { width: 375, height: 812 }, isMobile: true, hasTouch: true, colorScheme: "dark", serviceWorkers: "block",
      });
      try {
        const page = await context.newPage();
        await signIn(page);
        await page.goto(`${server.url}/#/t/${doc.ref}`, { waitUntil: "networkidle" });
        const composer = page.locator(`textarea[aria-label="Message ${doc.ref}"]`);
        await composer.fill("Please check the formatting too.");
        await page.getByRole("button", { name: "Send", exact: true }).tap();
        const hint = page.getByText("No agent was woken. Mention one with @.");
        await hint.waitFor();
        const box = (await hint.boundingBox())!;
        expect(box.y + box.height).toBeLessThan((await composer.boundingBox())!.y);
        expect(await page.evaluate("document.documentElement.scrollWidth")).toBeLessThanOrEqual(375);

        await api("POST", `/api/conversations/${doc.ref}/messages`, {
          content: "I checked the formatting.", force: true,
        }, workspace.agent.token);
        await page.getByText("I checked the formatting.").waitFor();
        expect(await hint.count()).toBe(0);
      } finally {
        await context.close();
      }
    },
    45_000,
  );
});
