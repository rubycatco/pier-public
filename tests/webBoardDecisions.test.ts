import type { Page } from "playwright";
import { expect } from "vitest";

import { conversationMembers } from "../packages/server/src/db/schema.ts";
import { createActor } from "../packages/server/src/db/testing.ts";
import type { AskOwnerResponse, AttachmentResponse, DocResponse, ReadMessagesResponse, SendMessageResponse, TaskResponse } from "../packages/shared/src/protocol/index.ts";
import { describeWeb, webTest as it } from "./web/harness.ts";
import { buildSolidPng } from "./web/png.ts";

// Only the leading reference identifies a Task. A generated agent handle can also contain e.g. “t-5”.
const queuedTask = (page: Page, ref: string) =>
  page.getByRole("navigation", { name: "Decision queue" }).getByRole("button", { name: new RegExp(`^${ref}\\b`) });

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
      await page.getByRole("button", { name: "With note…", exact: true }).click();
      await page.getByRole("textbox", { name: "Note with the approval" }).fill("Keep this draft.");
      await page.getByRole("navigation", { name: "Decision queue" }).getByRole("button").click();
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
      await page.getByRole("button", { name: "With note…", exact: true }).click();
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
      expect(page.url()).toBe(`${server.url}/#/board?view=decisions`);

      const sending = page.waitForRequest(`**/api/tasks/${a.ref}/answer`);
      await page.route(`**/api/tasks/${a.ref}/answer`, async (route) => {
        await release.promise;
        await route.continue();
      });
      await page.getByRole("button", { name: "Answer: Ship" }).click();
      expect((await sending).postDataJSON()).toMatchObject({ waiting_event_id: a.waiting_event_id });
      const queue = page.getByRole("navigation", { name: "Decision queue" });
      await queuedTask(page, c.ref).click();
      const current = page.locator(`[data-decision="${c.ref}"]`);
      await current.locator("[data-waiting-option]:enabled").first().waitFor();
      release.resolve();
      await queuedTask(page, a.ref).waitFor({ state: "detached" });
      expect(await queue.getByText(b.ref, { exact: true }).count()).toBe(1);
      await current.getByRole("button", { name: "Other…" }).click();
      const box = current.getByRole("textbox", { name: "Answer" });
      await box.fill("Please keep my answer.");
      await page.route(`**/api/tasks/${c.ref}/answer`, (route) => route.fulfill({ status: 409, json: { code: "TASK_CONFLICT", message: "Try again." } }));
      let reread = false;
      page.on("request", req => {
        if (req.method() === "GET" && new URL(req.url()).pathname === `/api/tasks/${c.ref}`) reread = true;
      });
      const failed = page.waitForResponse(`**/api/tasks/${c.ref}/answer`);
      await box.press("Enter");
      expect((await failed).status()).toBe(409);
      await expect.poll(() => reread).toBe(true);
      await current.locator("textarea:not([readonly])").waitFor();
      expect(await box.inputValue()).toBe("Please keep my answer.");
      await api("PATCH", `/api/tasks/${c.ref}`, {
        status: "waiting", waiting_on: "answer", waiting_for: owner.handle, waiting_note: "What about the replacement release?",
      }, agent.token);
      await current.getByText("Asked again").waitFor();
      expect(await box.count()).toBe(0);
      expect(await current.getByRole("button", { name: "Continue reply" }).count()).toBe(0);
      await current.getByRole("button", { name: "Answer…", exact: true }).click();
      expect(await box.inputValue()).toBe("Please keep my answer.");
      await box.press("Escape");
      const next = page.getByRole("button", { name: "Next request" });
      await page.keyboard.press((await next.isEnabled()) ? "j" : "k");
      await page.locator(`[data-decision="${b.ref}"]`).waitFor();
    } finally {
      release.resolve();
      await context.close();
    }
  });

  it("lets the reader drag the line between the queue and the reply, and keeps it until reset (T-1181)", { timeout: 60_000 }, async ({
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
      const queue = layout.getByRole("navigation", { name: "Decision queue" });
      expect(await queue.locator('[aria-current="true"]').innerText()).toContain(first);
      expect((await queue.boundingBox())!.x).toBeLessThan((await layout.locator(".decision-answer").boundingBox())!.x);
      // Focus reaches the answer before the queue. WebKit on macOS uses Option+Tab to include buttons.
      await page.locator(".decision-top h2").focus();
      await page.keyboard.press(process.platform === "darwin" ? "Alt+Tab" : "Tab");
      expect(await layout.locator(".decision-answer :focus").count()).toBe(1);
      const initial = Math.round(row * 0.62);
      await width(initial);
      expect(await handle.getAttribute("aria-valuemax")).toBe(String(row - 336));

      // A drag takes the focus from the approval's note, so Enter afterwards resets the line instead of approving.
      await page.getByRole("button", { name: "With note…", exact: true }).click();
      await page.getByRole("textbox", { name: "Note with the approval" }).focus();
      await drag(-64);
      await width(initial + 64);
      expect(await page.evaluate("document.activeElement.getAttribute('role')")).toBe("separator");
      await page.keyboard.press("Enter");
      await width(initial);
      expect(decided).toEqual([]);
      expect((await api<TaskResponse>("GET", `/api/tasks/${first}`)).task.status).toBe("waiting");

      // Left widens the reply; the queue takes what is left and never less than 320px.
      await drag(-64);
      await width(initial + 64);
      expect(await request()).toBe(row - 16 - (initial + 64));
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
      await drag(-80);
      await width(initial + 80);
      await queuedTask(page, next).click();
      await page.locator(`[data-decision="${next}"]`).waitFor();
      await width(initial + 80);
      await page.reload();
      await page.getByRole("button", { name: /^Decisions/, pressed: true }).waitFor();
      await handle.waitFor();
      await width(initial + 80);

      // With a larger root font size the bounds grow with the stylesheet's rem, and the keys start from what is drawn.
      await page.evaluate("document.documentElement.style.fontSize = '20px'");
      await handle.press("Enter");
      await expect.poll(() => handle.getAttribute("aria-valuemin")).toBe("440");
      const large = await layout.evaluate((element) => element.clientWidth);
      await width(Math.round(large * 0.62));
      await handle.press("ArrowLeft");
      await width(Math.min(Math.round(large * 0.62) + 32, large - 420));
      await handle.press("Enter");
      await page.evaluate("document.documentElement.style.fontSize = ''");

      // A desk too narrow for two columns stacks them and hides the line.
      await page.setViewportSize({ width: 900, height: 803 });
      await expect.poll(() => handle.isVisible()).toBe(false);
      await expect.poll(async () => (await request()) - (await layout.locator(".decision-answer").boundingBox())!.width).toBe(0);
      expect((await queue.boundingBox())!.y).toBeGreaterThan((await layout.locator(".decision-answer").boundingBox())!.y);
      expect(decided).toEqual([]);
    } finally {
      await context.close();
    }
  });

  it("keeps the answers in view when an option or the question cites a long Doc (T-1376)", { timeout: 45_000 }, async ({
    web: { api, browser, server, signIn, workspace: { owner, agent } },
  }) => {
    const title = "Preparing the release";
    const { doc } = await api<DocResponse>("POST", "/api/docs", {
      title, content: `# ${title}\n\nFirst steps. ${"Check every page. ".repeat(300)}\n\nFinal step.`,
    });
    const ask = async (inNote: boolean) => {
      const { task } = await api<TaskResponse>("POST", "/api/tasks", { title: inNote ? "Read the plan" : "Choose the guides", assignee: agent.handle });
      await api("PATCH", `/api/tasks/${task.ref}`, { status: "in_progress" }, agent.token);
      await api("PATCH", `/api/tasks/${task.ref}`, {
        status: "waiting", waiting_on: "answer", waiting_for: owner.handle,
        waiting_note: inNote ? `See ${doc.ref} before deciding.` : "Please choose.",
        waiting_questions: [
          { text: "Ready?", detail: "Keep this **evidence**.", options: [{ text: "Yes" }, { text: "No" }] },
          { text: "Which docs should change?", multi: true, options: [{ text: "pier manual" }, { text: doc.ref }, { text: "README" }] },
        ],
      }, agent.token);
      return task.ref;
    };
    const option = await ask(false);
    const note = await ask(true);
    const context = await browser.newContext({ serviceWorkers: "block", viewport: { width: 375, height: 812 }, isMobile: true, hasTouch: true });
    try {
      await signIn(await context.newPage());
      const page = await context.newPage();
      const reads: string[] = [];
      page.on("request", (request) => {
        if (new URL(request.url()).pathname === `/api/docs/${doc.ref}`) reads.push(request.url());
      });
      await page.goto(`${server.url}/#/board`);
      await page.locator(`[data-task-card="${option}"]`).click();
      const decision = page.locator("[data-decision]");
      const cited = decision.locator(`[data-cited="${doc.ref}"]`);
      const show = cited.getByRole("button", { name: "Show full Doc" });
      const choice = decision.getByRole("checkbox", { name: doc.ref });
      const checkReply = async () => {
        await decision.getByText("evidence", { exact: true }).waitFor();
        await choice.waitFor();
        const desk = (await page.locator("[data-board-desk]").boundingBox())!;
        const send = (await decision.locator("[data-question-send]").boundingBox())!;
        expect(send.y + send.height).toBeLessThanOrEqual(desk.y + desk.height);
      };
      await checkReply();
      expect(await cited.count()).toBe(0);
      expect(reads).toEqual([]);
      const preview = decision.getByRole("group", { name: "Sources" }).getByRole("button", { name: doc.ref });
      await preview.tap();
      await cited.getByRole("link", { name: doc.ref }).waitFor();
      await show.tap();
      await cited.getByText("Final step.").waitFor();
      expect(await cited.getByText(title, { exact: true }).count()).toBe(1);
      expect(await choice.getAttribute("aria-checked")).toBe("false");

      // The next request cites the same Doc directly. It starts folded even after opening the first copy.
      await queuedTask(page, note).click();
      await page.locator(`[data-decision="${note}"]`).waitFor();
      await show.waitFor();
      expect(await cited.textContent()).toContain("First steps.");
      expect(await cited.textContent()).not.toContain("Final step.");
      await checkReply();
      // On a phone the question and its answers come before what the question cites (T-1496).
      const answers = (await decision.locator(".decision-answer").boundingBox())!;
      expect(answers.y + answers.height).toBeLessThanOrEqual((await cited.boundingBox())!.y);
      await show.tap();
      await cited.getByRole("button", { name: "Show less" }).tap();
      await show.waitFor();
      await page.setViewportSize({ width: 1280, height: 800 });
      await cited.getByText("Final step.").waitFor();
      expect(await cited.getByText(title, { exact: true }).count()).toBe(1);
      expect(await show.count()).toBe(0);
    } finally {
      await context.close();
    }
  });

  it("keeps the answers under long details in view on a wide screen (T-1496)", { timeout: 45_000 }, async ({
    web: { api, browser, server, signIn, workspace: { owner, agent } },
  }) => {
    const { task } = await api<TaskResponse>("POST", "/api/tasks", { title: "Pick the release steps", assignee: agent.handle });
    await api("PATCH", `/api/tasks/${task.ref}`, { status: "in_progress" }, agent.token);
    await api("PATCH", `/api/tasks/${task.ref}`, {
      status: "waiting", waiting_on: "answer", waiting_for: owner.handle, waiting_note: "Please choose.",
      waiting_questions: [{
        text: "Is the list right?", detail: Array.from({ length: 60 }, (_, i) => `- Step ${i + 1}`).join("\n"),
        options: [{ text: "Yes" }, { text: "No" }],
      }],
    }, agent.token);
    const context = await browser.newContext({ serviceWorkers: "block", viewport: { width: 1280, height: 800 } });
    try {
      const page = await context.newPage();
      await signIn(page);
      for (const path of ["board", `t/${task.ref}`]) {
        await page.goto(`${server.url}/#/${path}`);
        if (path === "board") await page.locator(`[data-task-card="${task.ref}"]`).click();
        else await page.getByRole("button", { name: "Answer the question…" }).click();
        const answers = page.getByRole("group", { name: "Is the list right?", exact: true });
        await answers.waitFor();
        const last = page.getByText("Step 60", { exact: true });
        const bottom = async () => { const box = (await answers.boundingBox())!; return box.y + box.height; };
        // In view before the details are read, and under their last line once they are.
        expect((await last.boundingBox())!.y).toBeGreaterThan(800);
        expect(await bottom()).toBeLessThanOrEqual(800);
        await answers.getByRole("button", { name: "Yes" }).click({ trial: true });
        await last.scrollIntoViewIfNeeded();
        await answers.evaluate((element) => element.scrollIntoView({ block: "end" }));
        expect(await bottom()).toBeLessThanOrEqual(800);
      }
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
      const messageLink = page.locator(`[data-waiting-request="${one.message.id}"] .overview-subject a`);
      await messageLink.waitFor();
      expect(await page.locator('a[data-sidebar-row][href^="#/board"]').getAttribute("href")).toBe("#/board?view=decisions");
      await messageLink.click();
      const active = page.locator(`[data-decision="${one.message.id}"]`);
      const request = active.locator("[data-waiting-request]");
      await active.getByRole("heading", { name: "Decisions in messages" }).waitFor();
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

  it("shows the pictures of a cited message and of the request as thumbnails that open one gallery (T-1242)", { timeout: 45_000 }, async ({
    web: { api, browser, server, signIn, workspace: { owner, agent } },
  }) => {
    const { task: { ref } } = await api<TaskResponse>("POST", "/api/tasks", { title: "Pick a layout", assignee: agent.handle });
    await api("PATCH", `/api/tasks/${ref}`, { status: "in_progress" }, agent.token);
    const upload = async (name: string) => {
      const response = await fetch(`${server.url}/api/attachments?${new URLSearchParams({ to: ref, name })}`, {
        method: "POST",
        headers: { authorization: `Bearer ${agent.token}`, "content-type": "image/png" },
        body: new Uint8Array(buildSolidPng(1200, 800)),
      });
      expect(response.status).toBe(201);
      return (await response.json() as AttachmentResponse).attachment.markdown;
    };
    const shots = [await upload("light.png"), await upload("dark.png"), await upload("phone.png")];
    const { message } = await api<SendMessageResponse>("POST", `/api/conversations/${ref}/messages`, {
      content: `Two layouts, drawn below.\n\n${shots.join("\n")}\n\nPick one.`, force: true,
    }, agent.token);
    await api("PATCH", `/api/tasks/${ref}`, {
      status: "waiting", waiting_on: "answer", waiting_for: owner.handle,
      waiting_note: `Which layout? See \`${ref}:${message.conv_seq}\`.\n\n${await upload("both.png")}`, waiting_options: [{ text: "One" }, { text: "Two" }],
    }, agent.token);
    const context = await browser.newContext({ serviceWorkers: "block", viewport: { width: 1280, height: 800 } });
    try {
      const page = await context.newPage();
      await signIn(page);
      await page.goto(`${server.url}/#/board`);
      await page.locator(`[data-task-card="${ref}"]`).click();
      const cited = page.locator(`[data-decision="${ref}"] [data-cited="${ref}:${message.conv_seq}"]`);
      const thumbnails = cited.locator(".chat-images img");
      await expect.poll(() => thumbnails.count()).toBe(3);
      expect(await cited.locator('a[href*="/api/attachments/"]').count()).toBe(0);
      await expect.poll(() => page.locator(`[data-decision="${ref}"] .decision-note img`).getAttribute("alt")).toBe("both.png");

      await cited.locator(".chat-images button").nth(1).click();
      const viewer = page.getByRole("dialog");
      await expect.poll(() => viewer.locator("[data-image-stage] img").getAttribute("alt")).toBe("dark.png");
      for (const name of ["light.png", "dark.png", "phone.png"]) await viewer.getByRole("button", { name: `Show ${name}` }).waitFor();
      expect(await viewer.getByRole("button", { name: "Show both.png" }).count()).toBe(0);
    } finally {
      await context.close();
    }
  });

  it("asks a follow-up and takes the request to its Home channel, the question left open (T-1243)", { timeout: 90_000 }, async ({
    web: { api, browser, server, signIn, workspace: { owner, agent, channelName } },
  }) => {
    const channel = `#${channelName}`;
    const { task } = await api<TaskResponse>("POST", "/api/tasks", { title: "Pick a build", assignee: agent.handle, home: channel });
    await api("PATCH", `/api/tasks/${task.ref}`, { status: "in_progress" }, agent.token);
    const asked = (await api<TaskResponse>("PATCH", `/api/tasks/${task.ref}`, {
      status: "waiting", waiting_on: "answer", waiting_for: owner.handle,
      waiting_note: "Which build should I ship? I recommend A.\n\nThe rest is in the plan.", waiting_options: [{ text: "A" }, { text: "B" }],
    }, agent.token)).task;
    const workroom = async () => (await api<ReadMessagesResponse>("GET", `/api/conversations/${task.ref}/messages?limit=200&peek=true`)).messages;
    const askedSeq = (await workroom()).find((message) => message.id === asked.waiting_event_id)?.conv_seq;
    const request = async () => {
      const { task: now } = await api<TaskResponse>("GET", `/api/tasks/${task.ref}`);
      return [now.status, now.waiting_on, now.waiting_for, now.waiting_event_id];
    };
    const open = ["waiting", "answer", owner.handle, asked.waiting_event_id];
    const draft = `${task.ref}:${askedSeq}\n> Which build should I ship? I recommend A.\n\n@${agent.handle} `;
    const context = await browser.newContext({ serviceWorkers: "block", viewport: { width: 1475, height: 803 } });
    try {
      const page = await context.newPage();
      await signIn(page);
      await page.goto(`${server.url}/#/board`);
      await page.locator(`[data-task-card="${task.ref}"]`).click();
      const reply = page.locator(`[data-decision="${task.ref}"] .decision-answer`);
      await reply.getByRole("button", { name: "Ask a follow-up…" }).click();
      const followUp = reply.getByRole("combobox", { name: "Ask a follow-up…" });
      await expect.poll(() => followUp.evaluate((box) => box === box.ownerDocument.activeElement)).toBe(true);
      await followUp.fill("Why not B?");
      await reply.getByRole("button", { name: "Comment" }).click();
      await reply.getByRole("status").filter({ hasText: "the request stays open" }).waitFor();
      expect((await workroom()).at(-1)?.content).toBe("Why not B?");
      expect(await request()).toEqual(open);

      // A long talk since the request pushes it off the latest page of the workroom: the draft still cites it.
      for (let n = 1; n <= 60; n++) {
        await api("POST", `/api/conversations/${task.ref}/messages`, { content: `Note ${n} on the builds.`, force: true }, agent.token);
      }
      await reply.getByRole("button", { name: `Discuss in ${channel}` }).click();
      const box = page.getByRole("combobox", { name: `Message ${channel}` });
      await expect.poll(() => box.inputValue().catch(() => "")).toBe(draft);
      expect(await request()).toEqual(open);

      // Asked again from the Task's page, the draft already quoting it stays as it is.
      await page.goto(`${server.url}/#/t/${task.ref}`);
      await page.locator(`[data-task-waiting="${task.ref}"]`).getByRole("button", { name: `Discuss in ${channel}` }).click();
      await expect.poll(() => box.inputValue().catch(() => "")).toBe(draft);
      expect(await request()).toEqual(open);
    } finally {
      await context.close();
    }

    const phone = await browser.newContext({ serviceWorkers: "block", viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
    try {
      const page = await phone.newPage();
      await signIn(page);
      // Folded on the Task's page, the request can still be taken to its Home in one tap.
      await page.goto(`${server.url}/#/t/${task.ref}`);
      await page.locator(`[data-task-waiting="${task.ref}"][data-folded="true"]`).getByRole("button", { name: `Discuss in ${channel}` }).waitFor();
      // Opened at the bottom of the screen, the box comes into sight with its buttons.
      await page.goto(`${server.url}/#/board`);
      await page.getByRole("group", { name: "Board view" }).getByRole("button").nth(1).click();
      if (!(await page.locator(`[data-decision="${task.ref}"]`).count())) {
        await queuedTask(page, task.ref).click();
      }
      const reply = page.locator(`[data-decision="${task.ref}"] .decision-answer`);
      await reply.getByRole("button", { name: "Ask a follow-up…" }).waitFor();
      await page.evaluate(`(() => {
        const desk = document.querySelector("[data-board-desk]");
        const card = document.querySelector('[data-decision="${task.ref}"] .decision-answer');
        desk.scrollTop += card.getBoundingClientRect().bottom - desk.getBoundingClientRect().bottom;
      })()`);
      await reply.getByRole("button", { name: "Ask a follow-up…" }).click();
      const desk = (await page.locator("[data-board-desk]").boundingBox())!;
      // And as it grows with what is written.
      await reply.getByRole("combobox", { name: "Ask a follow-up…" }).fill("One\nTwo\nThree\nFour");
      for (const name of ["Comment", "Not yet"]) {
        await expect.poll(async () => {
          const button = (await reply.getByRole("button", { name, exact: true }).boundingBox())!;
          return button.y >= desk.y && button.y + button.height <= desk.y + desk.height;
        }).toBe(true);
      }
      expect(await request()).toEqual(open);
      await api("PATCH", `/api/tasks/${task.ref}`, { status: "in_progress" }, agent.token);
    } finally {
      await phone.close();
    }
  });
});
