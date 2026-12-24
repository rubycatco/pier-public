import { expect } from "vitest";

import type { SendMessageResponse, TaskResponse } from "../packages/shared/src/protocol/index.ts";
import { describeWeb, webTest as it } from "./web/harness.ts";

/** Where to save pictures of each step, for a pull request; none unless asked. */
const SHOTS = process.env["LATER_SHOT_DIR"];

describeWeb("Later on what waits on you (T-687)", () => {
  it("puts off an approval, a question and a message, brings them back with a reminder when due, and lets go once answered", async ({ web }) => {
    const { api, browser, server, signIn, database, workspace: { agent, owner } } = web;
    // The page's database, in SQL: the browser suites do not import a query builder.
    const query = async (text: string, params: unknown[] = []) =>
      (await (database.db as unknown as { $client: { query(text: string, params: unknown[]): Promise<{ rows: Record<string, unknown>[] }> } }).$client.query(text, params)).rows;
    const outcomes = async () => Number((await query("SELECT count(*)::int AS n FROM push_outcomes"))[0]?.["n"]);
    const ask = async (title: string, note: string, on: "answer" | "approval") => {
      const { task } = await api<TaskResponse>("POST", "/api/tasks", { title, assignee: agent.handle });
      await api("PATCH", `/api/tasks/${task.ref}`, { status: "in_progress" }, agent.token);
      return (await api<TaskResponse>("PATCH", `/api/tasks/${task.ref}`, {
        status: "waiting", waiting_for: owner.handle, waiting_on: on, waiting_note: note,
      }, agent.token)).task;
    };
    const approval = await ask("Ship the 1.4 build", "May I ship the 1.4 build to the beta channel?", "approval");
    const question = await ask("Pick the export format", "Should the export be CSV or JSON?", "answer");
    await api<SendMessageResponse>("POST", `/api/conversations/${encodeURIComponent(`@${owner.handle}`)}/messages`, { content: "The invoice from Friday is in your inbox.", force: true }, agent.token);

    for (const [width, height, scheme] of SHOTS === undefined ? [[1280, 800, "light"]] as const : [[1280, 800, "light"], [375, 812, "dark"]] as const) {
      const phone = width < 600;
      const context = await browser.newContext({
        viewport: { width, height }, colorScheme: scheme, serviceWorkers: "block", ...(phone ? { isMobile: true, hasTouch: true } : {}),
      });
      try {
        const page = await context.newPage();
        const shot = async (name: string) => {
          if (SHOTS !== undefined) await page.screenshot({ path: `${SHOTS}/${name}-${phone ? "phone" : "desktop"}-${scheme}.png`, animations: "disabled" });
        };
        await signIn(page);
        await page.goto(`${server.url}/#/activity`);
        const waiting = page.getByRole("region", { name: "Waiting on you" });
        await expect.poll(() => waiting.locator("[data-request-target]").count(), { timeout: 10_000 }).toBe(3);
        await waiting.locator(`[data-later-menu="${approval.ref}"]`).waitFor();
        await shot("1-waiting");

        // Each goes under Later, out of the count.
        for (const name of [approval.ref, question.ref, `@${agent.handle}`]) {
          await waiting.locator(`[data-later-menu="${name}"]`).click();
          if (name.startsWith("@")) {
            expect(await page.getByRole("menuitem", { name: /Someday/ }).count()).toBe(0);
            await page.getByRole("menuitem", { name: "Custom…" }).click();
            const amount = page.getByRole("textbox", { name: "Amount" });
            await expect.poll(() => page.evaluate('document.activeElement?.getAttribute("aria-label")')).toBe("Amount");
            await amount.fill("1");
            await amount.press("Enter");
          } else {
            await page.getByRole("menuitem", { name: "1 hour" }).click();
          }
          await expect.poll(() => waiting.locator(`[data-request-target="${name}"]`).count(), { timeout: 10_000 }).toBe(0);
        }
        const fold = waiting.locator("[data-later-fold]");
        await expect.poll(() => fold.locator("summary").textContent(), { timeout: 10_000 }).toContain("3");
        await fold.locator("summary").click();
        expect(await fold.locator("[data-later-target]").count()).toBe(3);
        expect(await fold.getByText("Back in 1h").count()).toBe(3);
        expect(await waiting.getByRole("heading").textContent()).toContain("0");
        await shot("2-later");

        // The Task still waits on the person; the agent sees until when.
        const seen = await api<TaskResponse>("GET", `/api/tasks/${approval.ref}`, undefined, agent.token);
        expect([seen.task.status, typeof seen.task.waiting_later_until]).toEqual(["waiting", "string"]);

        await page.goto(`${server.url}/#/board`);
        // Signed in with decisions waiting, the Board opened on them (T-1186): its overview lists what is put off.
        await page.getByRole("group", { name: "Board view" }).getByRole("button", { name: "Overview", exact: true }).click();
        const board = page.locator("#board-column-upcoming-list");
        await expect.poll(() => board.locator("[data-later-target]").count()).toBe(3);
        await shot("3-board");

        // Come due: back in Waiting on you, each with its one reminder (no device here, so counted as such).
        const before = await outcomes();
        await query("UPDATE read_states SET later_until = now() - interval '1 second' WHERE actor_id = $1 AND later_until IS NOT NULL", [owner.id]);
        await page.goto(`${server.url}/#/activity`);
        await expect.poll(() => waiting.locator("[data-request-target]").count(), { timeout: 15_000 }).toBe(3);
        expect(await waiting.locator("[data-later-fold]").count()).toBe(0);
        expect(await outcomes() - before).toBe(3);
        await shot("4-back");
      } finally {
        await context.close();
      }
      if (SHOTS === undefined) break;
      // Put off again for the phone pass: the desktop pass brought everything back.
    }

    // Put off, then answered: it is gone, and its time rings nothing.
    const context = await browser.newContext({ serviceWorkers: "block", isMobile: true, hasTouch: true, viewport: { width: 375, height: 812 } });
    try {
      const page = await context.newPage();
      await signIn(page);
      await page.goto(`${server.url}/#/activity`);
      const waiting = page.getByRole("region", { name: "Waiting on you" });
      await waiting.locator(`[data-later-menu="${question.ref}"]`).click();
      await page.getByRole("menuitem", { name: "1 day" }).click();
      await expect.poll(() => waiting.locator("[data-later-fold] summary").textContent(), { timeout: 10_000 }).toContain("1");
      await api("POST", `/api/tasks/${question.ref}/answer`, { answer: "CSV" });
      await expect.poll(() => waiting.locator("[data-later-fold]").count(), { timeout: 10_000 }).toBe(0);
      expect(await waiting.locator(`[data-request-target="${question.ref}"]`).count()).toBe(0);

      // Cancel a custom delay, then change the question while the phone's number field is open.
      const open = waiting.locator(`[data-later-menu="${approval.ref}"]`);
      const custom = page.getByRole("menuitem", { name: "Custom…" });
      const dialog = page.getByRole("dialog", { name: "Remind me in" });
      await open.tap();
      await custom.tap();
      await dialog.getByRole("button", { name: "Cancel" }).tap();
      await open.tap();
      await custom.tap();
      const amount = dialog.getByRole("textbox", { name: "Amount" });
      const submit = dialog.getByRole("button", { name: "Remind me" });
      expect(await amount.getAttribute("inputmode")).toBe("numeric");
      await amount.fill("53");
      await dialog.getByRole("button", { name: "Weeks" }).tap();
      expect(await submit.isDisabled()).toBe(true);
      await amount.fill("2");
      await api("PATCH", `/api/tasks/${approval.ref}`, {
        status: "waiting", waiting_on: "answer", waiting_for: owner.handle, waiting_note: "Which release channel?",
      }, agent.token);
      await page.locator(`[data-request-target="${approval.ref}"]`).filter({ hasText: "Which release channel?" }).waitFor({ state: "attached" });
      const response = page.waitForResponse(r => r.url().includes("/api/inbox/later/") && r.request().method() === "PUT");
      await submit.tap();
      const stale = await response;
      expect(stale.request().postDataJSON()).toMatchObject({ for: "2w", waiting_event_id: approval.waiting_event_id });
      expect(stale.status()).toBe(400);
      await open.tap();
      await page.getByRole("menuitem", { name: /Someday/ }).tap();
      const fold = waiting.locator("[data-later-fold]");
      await fold.locator("summary").tap();
      await fold.getByText("Someday", { exact: true }).waitFor();
      expect(await fold.locator("time").count()).toBe(0);
      await fold.getByRole("button", { name: `Bring back ${approval.ref} now` }).tap();
      await open.waitFor();
    } finally {
      await context.close();
    }
  }, 120_000);
});
