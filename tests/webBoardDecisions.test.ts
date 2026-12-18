import { expect } from "vitest";

import { conversationMembers } from "../packages/server/src/db/schema.ts";
import { createActor } from "../packages/server/src/db/testing.ts";
import type { AskOwnerResponse, DocResponse, SendMessageResponse, TaskResponse } from "../packages/shared/src/protocol/index.ts";
import { describeWeb, webTest as it } from "./web/harness.ts";

describeWeb("Board decisions (T-1100)", () => {
  it("advances to a heading after Enter and keeps an approval draft closed until explicitly resumed", { timeout: 45_000 }, async ({
    web: { api, browser, server, signIn, workspace: { owner, agent } },
  }) => {
    const ask = async (kind: "approval" | "answer") => {
      const { task } = await api<TaskResponse>("POST", "/api/tasks", { title: `Wait for an ${kind}`, assignee: agent.handle });
      await api("PATCH", `/api/tasks/${task.ref}`, { status: "in_progress" }, agent.token);
      await api("PATCH", `/api/tasks/${task.ref}`, {
        status: "waiting", waiting_on: kind, waiting_for: owner.handle, waiting_note: "Can we ship?",
      }, agent.token);
      return task.ref;
    };
    const approval = await ask("approval");
    const question = await ask("answer");
    const context = await browser.newContext({ serviceWorkers: "block" });
    try {
      const page = await context.newPage();
      await signIn(page);
      await page.goto(`${server.url}/#/board`);
      await page.locator(`[data-task-card="${approval}"]`).click();
      await page.getByRole("button", { name: "Approve…", exact: true }).click();
      await page.getByRole("textbox", { name: "Note with the approval" }).fill("Keep this draft.");
      await page.getByRole("navigation", { name: "Other requests" }).getByRole("button").click();
      const current = page.locator(`[data-decision="${question}"]`);
      await current.getByRole("button", { name: "Answer…", exact: true }).click();
      const box = current.getByRole("textbox", { name: "Answer" });
      await box.pressSequentially("jk");
      expect(await box.inputValue()).toBe("jk");
      await box.press("Enter");
      const resume = page.getByRole("button", { name: "Continue reply" });
      await resume.waitFor();
      expect(await page.evaluate("document.activeElement.tagName")).toBe("H2");
      await page.keyboard.press("Enter");
      expect((await api<TaskResponse>("GET", `/api/tasks/${approval}`)).task.status).toBe("waiting");
      await resume.click();
      const draft = page.getByRole("textbox", { name: "Note with the approval" });
      expect(await draft.inputValue()).toBe("Keep this draft.");
      await api("PATCH", `/api/tasks/${approval}`, {
        status: "waiting", waiting_on: "approval", waiting_for: owner.handle, waiting_note: "Can we ship next week instead?",
      }, agent.token);
      await page.locator(`[data-decision="${approval}"]`).getByText("Asked again").waitFor();
      expect(await draft.count()).toBe(0);
      expect(await resume.count()).toBe(0);
      await page.getByRole("button", { name: "Approve…", exact: true }).click();
      expect(await draft.inputValue()).toBe("");
      await api("PATCH", `/api/tasks/${approval}`, { status: "in_progress" }, agent.token);
    } finally {
      await context.close();
    }
  });

  it("peeks only at selected sources and stays on the reader's choice through success, failure and a new question", { timeout: 60_000 }, async ({
    web: { api, browser, server, signIn, workspace: { owner, agent } },
  }) => {
    const { doc } = await api<DocResponse>("POST", "/api/docs", {
      title: "Release", content: "## First\nUnrelated text.\n\n## Second\nDeploy with the release job.",
    });
    const ask = async (title: string) => {
      const { task } = await api<TaskResponse>("POST", "/api/tasks", { title, assignee: agent.handle });
      const { ref } = task;
      await api("PATCH", `/api/tasks/${ref}`, { status: "in_progress" }, agent.token);
      const { message } = await api<{ message: { conv_seq: number } }>("POST", `/api/conversations/${ref}/messages`, {
        content: `TL;DR: Read ${doc.ref} §2.\n\n${"Check each step. ".repeat(140)}\n\nFinal instruction for ${ref}.\nhttps://github.com/example/repo/pull/174`, force: true,
      }, agent.token);
      const updated = await api<TaskResponse>("PATCH", `/api/tasks/${ref}`, {
        status: "waiting", waiting_on: "answer", waiting_for: owner.handle,
        waiting_note: `See \`${ref}:${message.conv_seq}\` first. Ship PR #174 (https://github.com/example/repo/pull/174)?`, waiting_options: [{ text: "Ship" }, { text: "Wait" }],
      }, agent.token);
      return updated.task;
    };
    const a = await ask("First release");
    const b = await ask("Other release");
    const c = await ask("Current release");
    const context = await browser.newContext({ serviceWorkers: "block", viewport: { width: 1475, height: 803 } });
    const release = Promise.withResolvers<void>();
    try {
      const page = await context.newPage();
      const reads: URL[] = [];
      page.on("request", (request) => {
        const url = new URL(request.url());
        if (url.pathname.endsWith("/messages") && url.searchParams.get("limit") === "1") reads.push(url);
      });
      await signIn(page);
      await page.goto(`${server.url}/#/board`, { waitUntil: "networkidle" });
      await page.locator(`[data-task-card="${a.ref}"]`).click();
      const material = page.locator(".decision-material");
      await material.getByText(`Final instruction for ${a.ref}.`, { exact: false }).waitFor();
      const link = page.locator(".decision-answer").getByRole("link", { name: "example/repo#174" });
      expect(await link.getAttribute("href")).toBe("https://github.com/example/repo/pull/174");
      const content = material.locator("[data-cited]");
      expect(await content.evaluate((element) => element.scrollHeight <= element.clientHeight + 1)).toBe(true);
      expect(await material.locator("[data-pr]").textContent()).toContain("Status unknown");

      // In a short window the controls must come into view before the end of a long source.
      const desk = page.locator("[data-board-desk]");
      const other = page.locator(".decision-answer").getByRole("button", { name: "Other…" });
      await other.waitFor();
      await page.setViewportSize({ width: 1475, height: 260 });
      await desk.evaluate((element) => element.scrollTo(0, 240));
      await expect.poll(async () => {
        const button = (await other.boundingBox())!;
        return button.y + button.height;
      }).toBeLessThanOrEqual(260);
      const source = (await content.boundingBox())!;
      expect(source.y + source.height).toBeGreaterThan(260);
      await page.setViewportSize({ width: 1475, height: 803 });
      await desk.evaluate((element) => element.scrollTo(0, 0));

      await material.getByRole("button", { name: `${doc.ref} §2` }).click();
      await material.getByText("Deploy with the release job.").waitFor();
      expect(await material.textContent()).not.toContain("Unrelated text.");
      expect(reads.map((url) => [url.pathname, url.searchParams.get("peek")])).toEqual([[`/api/conversations/${a.ref}/messages`, "true"]]);
      expect(page.url()).toBe(`${server.url}/#/board`);

      const sending = page.waitForRequest(`**/api/tasks/${a.ref}/answer`);
      await page.route(`**/api/tasks/${a.ref}/answer`, async (route) => {
        await release.promise;
        await route.continue();
      });
      await page.getByRole("button", { name: "Answer: Ship" }).click();
      expect((await sending).postDataJSON()).toMatchObject({ waiting_event_id: a.waiting_event_id });
      const queue = page.getByRole("navigation", { name: "Other requests" });
      await queue.getByRole("button").filter({ hasText: c.ref }).click();
      const current = page.locator(`[data-decision="${c.ref}"]`);
      await current.locator("[data-waiting-option]:enabled").first().waitFor();
      release.resolve();
      await queue.getByRole("button").filter({ hasText: a.ref }).waitFor({ state: "detached" });
      expect(await queue.textContent()).toContain(b.ref);
      await current.getByRole("button", { name: "Other…" }).click();
      const box = current.getByRole("textbox", { name: "Answer" });
      await box.fill("Please keep my answer.");
      await page.route(`**/api/tasks/${c.ref}/answer`, (route) => route.fulfill({ status: 409, json: { code: "TASK_CONFLICT", message: "Try again." } }));
      const failed = page.waitForResponse(`**/api/tasks/${c.ref}/answer`);
      await box.press("Enter");
      expect((await failed).status()).toBe(409);
      await current.locator("textarea:not([readonly])").waitFor();
      expect(await box.inputValue()).toBe("Please keep my answer.");
      await api("PATCH", `/api/tasks/${c.ref}`, {
        status: "waiting", waiting_on: "answer", waiting_for: owner.handle, waiting_note: "What about the replacement release?",
      }, agent.token);
      await current.getByText("Asked again").waitFor();
      expect(await box.count()).toBe(0);
      expect(await current.getByRole("button", { name: "Continue reply" }).count()).toBe(0);
      const next = page.getByRole("button", { name: "Next request" });
      await page.keyboard.press((await next.isEnabled()) ? "j" : "k");
      await page.locator(`[data-decision="${b.ref}"]`).waitFor();
    } finally {
      release.resolve();
      await context.close();
    }
  });

  it("lets the reader drag the line between the request and the reply, and keeps it until reset (T-1181)", { timeout: 60_000 }, async ({
    web: { api, browser, server, signIn, workspace: { owner, agent } },
  }) => {
    const refs: string[] = [];
    for (const [title, kind] of [["Approve the release date", "approval"], ["Pick the release name", "answer"]]) {
      const { task } = await api<TaskResponse>("POST", "/api/tasks", { title, assignee: agent.handle });
      await api("PATCH", `/api/tasks/${task.ref}`, { status: "in_progress" }, agent.token);
      await api("PATCH", `/api/tasks/${task.ref}`, {
        status: "waiting", waiting_on: kind, waiting_for: owner.handle, waiting_note: `${"Read the plan first. ".repeat(30)}Which one?`,
      }, agent.token);
      refs.push(task.ref);
    }
    const [first, next] = refs as [string, string];
    const context = await browser.newContext({ serviceWorkers: "block", viewport: { width: 1475, height: 803 } });
    try {
      const page = await context.newPage();
      const decided: string[] = [];
      page.on("request", (request) => {
        if (request.method() === "POST" && /\/api\/tasks\/[^/]+\/(approve|decline|answer)$/.test(new URL(request.url()).pathname)) decided.push(request.url());
      });
      await signIn(page);
      await page.goto(`${server.url}/#/board`);
      await page.locator(`[data-task-card="${first}"]`).click();
      const layout = page.locator(".decision-layout");
      const handle = page.getByRole("separator", { name: "Resize columns" });
      await handle.waitFor();
      const row = await layout.evaluate((element) => element.clientWidth);
      const reply = async () => Math.round((await page.locator(".decision-side").boundingBox())!.width);
      const request = async () => Math.round((await page.locator(".decision-material").boundingBox())!.width);
      const width = async (expected: number) => {
        await expect.poll(reply).toBe(expected);
        expect(await handle.getAttribute("aria-valuenow")).toBe(String(expected));
      };
      const drag = async (by: number) => {
        const box = (await handle.boundingBox())!;
        const [x, y] = [box.x + box.width / 2, box.y + 120];
        await page.mouse.move(x, y);
        await page.mouse.down();
        await page.mouse.move(x + by, y, { steps: 4 });
        await page.mouse.up();
      };
      const initial = Math.max(352, Math.round(row * 0.355));
      await width(initial);
      expect(await handle.getAttribute("aria-valuemax")).toBe(String(row - 336));

      // A drag takes the focus from the approval's note, so Enter afterwards resets the line instead of approving.
      await page.getByRole("button", { name: "Approve…", exact: true }).click();
      await page.getByRole("textbox", { name: "Note with the approval" }).focus();
      await drag(-200);
      await width(initial + 200);
      expect(await page.evaluate("document.activeElement.getAttribute('role')")).toBe("separator");
      await page.keyboard.press("Enter");
      await width(initial);
      expect(decided).toEqual([]);
      expect((await api<TaskResponse>("GET", `/api/tasks/${first}`)).task.status).toBe("waiting");

      // Left widens the reply; the request takes what is left and never less than 320px.
      await drag(-200);
      await width(initial + 200);
      expect(await request()).toBe(row - 16 - (initial + 200));
      await drag(-2000);
      await width(row - 336);
      expect(await request()).toBe(320);
      await drag(2000);
      await width(352);

      // The arrows move the line their way without moving between requests; Enter and a double-click reset it.
      await handle.press("ArrowLeft");
      await width(384);
      await handle.press("ArrowRight");
      await handle.press("ArrowLeft");
      await width(384);
      await page.locator(`[data-decision="${first}"]`).waitFor();
      await handle.press("Enter");
      await width(initial);
      await drag(-100);
      await width(initial + 100);
      await handle.dblclick();
      await width(initial);

      // The width holds for the next request and after a reload.
      await drag(-120);
      await width(initial + 120);
      await page.getByRole("navigation", { name: "Other requests" }).getByRole("button").filter({ hasText: next }).click();
      await page.locator(`[data-decision="${next}"]`).waitFor();
      await width(initial + 120);
      await page.reload();
      await page.locator(`[data-task-card="${first}"]`).click();
      await handle.waitFor();
      await width(initial + 120);

      // With a larger root font size the bounds grow with the stylesheet's rem, and the keys start from what is drawn.
      await page.evaluate("document.documentElement.style.fontSize = '20px'");
      await handle.press("Enter");
      await expect.poll(() => handle.getAttribute("aria-valuemin")).toBe("440");
      const large = await layout.evaluate((element) => element.clientWidth);
      await width(Math.max(440, Math.round(large * 0.355)));
      await handle.press("ArrowLeft");
      await width(Math.max(440, Math.round(large * 0.355)) + 32);
      await handle.press("Enter");
      await page.evaluate("document.documentElement.style.fontSize = ''");

      // A desk too narrow for two columns stacks them and hides the line.
      await page.setViewportSize({ width: 900, height: 803 });
      await expect.poll(() => handle.isVisible()).toBe(false);
      await expect.poll(async () => (await request()) - (await reply())).toBe(0);
      expect(decided).toEqual([]);
    } finally {
      await context.close();
    }
  });

  it("keeps message approvals in their original channel thread or DM, with no separate composer", { timeout: 45_000 }, async ({ web }) => {
    const { api, browser, database, server, signIn, workspace } = web;
    const admin = await database.db.transaction(async (tx) => {
      const actor = await createActor(tx, "agent", { role: "admin", defaultRunnerId: workspace.runnerId, runtime: "claude" });
      await tx.insert(conversationMembers).values({ conversationId: workspace.channelId, actorId: actor.id });
      return actor;
    });
    // Only these two requests wait on the owner, so the last one stands alone (the earlier cases leave Tasks waiting).
    const { tasks } = await api<{ tasks: readonly { ref: string }[] }>("GET", "/api/tasks?status=waiting");
    for (const { ref } of tasks) await api("PATCH", `/api/tasks/${ref}`, { status: "in_progress" }, workspace.agent.token);
    const channel = `#${workspace.channelName}`;
    const { message } = await api<SendMessageResponse>("POST", `/api/conversations/${encodeURIComponent(channel)}/messages`, { content: "Can we add two reviewers?" });
    const thread = `${channel}:${message.conv_seq}`;
    const ask = async (target: string, handle: string) => api<AskOwnerResponse>("POST", `/api/conversations/${encodeURIComponent(target)}/requests`, {
      action: { kind: "create_agent", handle, runtime: "claude", runner: `laptop-${workspace.owner.handle}` },
      reason: "Review the release.",
    }, admin.token);
    const one = await ask(thread, "review-one");
    const two = await ask(`@${workspace.owner.handle}`, "review-two");
    const context = await browser.newContext({ serviceWorkers: "block" });
    try {
      const page = await context.newPage();
      await signIn(page);
      await page.goto(`${server.url}/#/board`);
      await page.locator(`[data-waiting-request="${one.message.id}"] .overview-subject a`).click();
      const active = page.locator(`[data-decision="${one.message.id}"]`);
      const request = active.locator("[data-waiting-request]");
      await request.waitFor();
      expect(await request.innerText()).toContain("Review the release.");
      expect(await request.getByRole("link").getAttribute("href")).toBe(`#/c/${encodeURIComponent(thread.slice(1))}`);
      expect(await active.getByRole("textbox").count()).toBe(0);
      // Widest reply column while another request waits beside this one (T-1181).
      const handle = page.getByRole("separator", { name: "Resize columns" });
      const box = (await handle.boundingBox())!;
      await page.mouse.move(box.x + box.width / 2, box.y + 40);
      await page.mouse.down();
      await page.mouse.move(0, box.y + 40, { steps: 4 });
      await page.mouse.up();
      const layout = page.locator(".decision-layout");
      await expect.poll(() => layout.getAttribute("style")).toContain("--decision-side");
      const sent = page.waitForResponse(`**/api/messages/${one.message.id}/decline`);
      await request.locator('[data-request-option="declined"]').click();
      expect((await sent).ok()).toBe(true);
      const direct = page.locator(`[data-decision="${two.message.id}"]`);
      await direct.waitFor();
      expect(await direct.locator("[data-waiting-request] a").getAttribute("href")).toBe(`#/dm/${admin.handle}`);
      expect(await direct.getByRole("textbox").count()).toBe(0);
      // The last one has no column beside it: no line, and the request is as wide as before any drag.
      expect(await handle.count()).toBe(0);
      expect(await layout.getAttribute("style")).toBeNull();
      const row = await layout.evaluate((element) => element.clientWidth);
      const shown = Math.round((await direct.locator("[data-waiting-request]").boundingBox())!.width);
      expect(Math.abs(shown - (row - 16 - Math.max(352, row * 0.355)))).toBeLessThanOrEqual(1);
    } finally {
      await context.close();
    }
  });
});
