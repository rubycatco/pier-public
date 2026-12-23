import type { Locator, Page } from "playwright";
import { expect } from "vitest";

import { threadOfKnownMessage } from "../packages/server/src/conversations/access.ts";
import * as schema from "../packages/server/src/db/schema.ts";
import { insertTask } from "../packages/server/src/db/testing.ts";
import { appendMessage } from "../packages/server/src/messages/appendMessage.ts";
import { BY_SERVER } from "../packages/server/src/messages/byServer.ts";
import { PANEL_CONCLUSION_KEY, renderPanelCardMarkdown } from "../packages/server/src/panels/materials.ts";
import type {
  PanelConclusionDto,
  PanelSubjectDto,
  ReadMessagesResponse,
  SendMessageResponse,
  TaskResponse,
} from "../packages/shared/src/protocol/index.ts";
import { describeWeb, webTest as it, type WebApi } from "./web/harness.ts";
import type { WebStack } from "./web/stack.ts";

const HEAD = "fedcba9876543210fedcba9876543210fedcba98";
const BASE = "0123456789abcdef0123456789abcdef01234567";
// No hyphen or space to break at, as an owner's long repository name may be.
const LONG_REPO = "example_organization_for_the_documentation_of_everything/an_unusually_long_repository_name_that_a_phone_cannot_fit";
const LONG_ANALYSIS = [
  "The migration rewrites **two tables**; a failed run blocks every write.",
  "",
  ...Array.from({ length: 50 }, (_, index) => `- Step ${index + 1} of the dry run checks one more table.`),
].join("\n");

function messagesPath(target: string): string {
  return `/api/conversations/${encodeURIComponent(target)}/messages`;
}

async function say(api: WebApi, target: string, content: string): Promise<number> {
  return (await api<SendMessageResponse>("POST", messagesPath(target), { content })).message.conv_seq;
}

/** The card the server writes when a panel settles, written straight into `conversationId` as `settlePanel.ts` does. */
async function settleCard(web: WebStack, conversationId: string, conclusion: PanelConclusionDto): Promise<void> {
  await web.database.db.transaction((tx) =>
    appendMessage(tx, {
      conversationId,
      senderId: web.workspace.ownerId,
      kind: "event",
      content: renderPanelCardMarkdown(conclusion, "T-1"),
      metadata: { ...BY_SERVER, [PANEL_CONCLUSION_KEY]: conclusion },
      countsUnread: true,
      breaksFreshness: false,
    }),
  );
}

/** A panel whose models are still at work on the workspace's runner. */
async function runningPanel(
  web: WebStack,
  values: {
    readonly kind: "discuss" | "review" | "consult";
    readonly conversationId: string;
    readonly taskId?: string;
    readonly subject: PanelSubjectDto;
  },
  runtimes: readonly string[],
): Promise<string[]> {
  const db = web.database.db;
  const [panel] = await db
    .insert(schema.panels)
    .values({
      kind: values.kind,
      conversationId: values.conversationId,
      taskId: values.taskId ?? null,
      requestedBy: web.workspace.ownerId,
      subjectKind: values.subject.kind,
      subject: values.subject,
      deadlineAt: new Date(Date.now() + 3_600_000),
    })
    .returning({ id: schema.panels.id });
  const runs = await db
    .insert(schema.panelRuns)
    .values(
      runtimes.map((runtime, ordinal) => ({
        panelId: panel!.id,
        runnerId: web.workspace.runnerId,
        ordinal,
        runtime,
        model: runtime === "claude" ? "claude-opus-5-5" : "gpt-5.5-codex",
        status: "running" as const,
        activitySummary: ordinal === 0 ? "reading the thread" : null,
      })),
    )
    .returning({ id: schema.panelRuns.id });
  return runs.map((run) => run.id);
}

async function checkMessageMenu(page: Page): Promise<void> {
  const copy = page.getByRole("menuitem", { name: "Copy text" });
  await copy.waitFor();
  expect(await page.getByRole("menuitem", { name: "Discuss with models" }).count()).toBe(0);
  await page.keyboard.press("Escape");
  await copy.waitFor({ state: "hidden" });
}

async function noSidewaysScroll(page: Page): Promise<void> {
  expect(await page.evaluate<number>("document.documentElement.scrollWidth - window.innerWidth")).toBeLessThanOrEqual(0);
}

/** How much wider than its box an element's content is: the page's own width misses a message list's or a popup's. */
function overflowOf(locator: Locator): Promise<number> {
  return locator.evaluate((element: { readonly scrollWidth: number; readonly clientWidth: number }) => element.scrollWidth - element.clientWidth);
}

/** Opens a fold of a card at the end of the list and says how far its button moved: it stays where the reader is. */
async function foldMoves(page: Page, scope: Locator, show: string, hide: string): Promise<number> {
  const before = await scope.getByRole("button", { name: show }).boundingBox();
  await scope.getByRole("button", { name: show }).click();
  const button = scope.getByRole("button", { name: hide });
  await button.waitFor();
  // The list follows its end on the next frames when it is told nothing: wait for them.
  await page.evaluate("new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(() => setTimeout(done, 100))))");
  const after = await button.boundingBox();
  return Math.abs(after!.y - before!.y);
}

/** A Task's page that sees `watched.prs` as the pull requests open in its workroom, as `taskView.ts` reports them. */
async function watchPrs(page: Page, ref: string, watched: { prs: readonly string[] }): Promise<void> {
  await page.route(new RegExp(`/api/tasks/${ref}([?#]|$)`), async (route) => {
    const response = await route.fetch();
    const body = (await response.json()) as TaskResponse;
    const watched_prs = watched.prs.map((pr) => ({ pr, last_event_at: new Date().toISOString() }));
    await route.fulfill({ response, json: { ...body, task: { ...body.task, watched_prs } } });
  });
}

describeWeb("Multi-model discussions and Task reviews", () => {
  it("shows an existing discussion at work and its saved card without offering to start another", { timeout: 90_000 }, async ({ web }) => {
    const { api, browser, server, signIn, workspace } = web;
    const channel = `#${workspace.channelName}`;
    const asked = await say(api, channel, "Should the release wait for the migration review, or ship without it?");
    await say(api, `${channel}:${asked}`, "Please weigh both sides.");
    const thread = await api<ReadMessagesResponse>("GET", `${messagesPath(`${channel}:${asked}`)}?peek=true`);
    const [claudeRun] = await runningPanel(
      web,
      { kind: "discuss", conversationId: thread.conversation.id, subject: { kind: "message", source_target: `${channel}:${asked}`, source_seq: asked } },
      ["claude", "codex"],
    );
    const plain = await say(api, channel, "Lunch is at noon.");

    const context = await browser.newContext({ viewport: { width: 1280, height: 800 }, serviceWorkers: "block" });
    try {
      const page = await context.newPage();
      await signIn(page);
      await page.goto(`${server.url}/#/c/${workspace.channelName}`);

      // The discussion shows on the row of the message it is under, before the thread has its card.
      await page.locator(`li[data-conv-seq="${asked}"] [data-thread-working="${asked}"]`).getByText("Claude, Codex discussing").waitFor();

      // Check a plain message too. A running discussion already hid the action on its own message.
      for (const seq of [plain, asked]) {
        const row = page.locator(`li[data-conv-seq="${seq}"]`);
        await row.hover();
        await row.getByRole("button", { name: `More actions for message ${seq}` }).click();
        await checkMessageMenu(page);
      }

      // In the discussed thread: who is still at it, until the card lands.
      await page.goto(`${server.url}/#/c/${encodeURIComponent(`${workspace.channelName}:${asked}`)}`);
      const strip = page.locator("[data-discussion-strip]");
      await strip.getByText("Claude and Codex are discussing this message.").waitFor();
      expect(await strip.locator("[data-discussion-model]").allInnerTexts()).toEqual([
        expect.stringMatching(/claude-opus-5-5\s*· reading the thread/),
        expect.stringContaining("gpt-5.5-codex"),
      ]);
      // A reply in the thread offers no discussion of its own.
      const reply = page.locator(`[aria-label="Thread under message ${asked} of ${channel}"] li[data-conv-seq="1"]`);
      await reply.hover();
      await reply.getByRole("button", { name: "More actions for message 1" }).click();
      await checkMessageMenu(page);

      await web.database.db.update(schema.panelRuns).set({ status: "completed", endedAt: new Date() });
      await web.database.db.update(schema.panels).set({ status: "completed", settledAt: new Date() });
      await settleCard(web, thread.conversation.id, {
        panel_id: "panel-1",
        kind: "discuss",
        trigger: "manual",
        status: "completed",
        subject: {
          kind: "message",
          source_target: `${channel}:${asked}`,
          source_seq: asked,
          unfetched_urls: ["https://example.com/migration-plan"],
        },
        summary: "Claude: wait for the review · Codex unavailable (usage limit)",
        models: [
          {
            id: claudeRun!,
            runtime: "claude",
            model: "claude-opus-5-5",
            runner_name: "laptop",
            status: "completed",
            position: "Wait for the migration review before the release.",
            flip_condition: "A dry run of the migration on a copy of production passes.",
            body: LONG_ANALYSIS,
            started_at: new Date().toISOString(),
            ended_at: new Date().toISOString(),
          },
          {
            id: "codex-run",
            runtime: "codex",
            model: null,
            runner_name: null,
            status: "unavailable",
            reason: "Codex is at its usage limit until 14:00.",
            started_at: new Date().toISOString(),
            ended_at: new Date().toISOString(),
          },
        ],
      });
      await page.reload();
      const card = page.locator('[data-panel-card="discuss"]').last();
      await card.waitFor();
      expect(await page.locator("[data-discussion-strip]").count()).toBe(0);
      await card.locator("[data-panel-source]").getByText(`${channel}:${asked}`).waitFor();
      expect(await card.locator("[data-panel-unfetched]").innerText()).toContain("Not fetched: https://example.com/migration-plan");
      const claude = card.locator('[data-panel-model="claude"]');
      expect(await claude.locator('[data-panel-field="position"]').innerText()).toContain("Wait for the migration review before the release.");
      expect(await claude.locator('[data-panel-field="flip"]').innerText()).toContain("A dry run of the migration");
      expect(await claude.getByText("two tables").count()).toBe(0);
      // At the end of the list, 50 lines opening under the button leave it where the reader is.
      expect(await foldMoves(page, claude, "Show analysis", "Hide analysis")).toBeLessThan(2);
      await claude.getByText("two tables").waitFor();
      const codex = card.locator('[data-panel-model="codex"]');
      expect(await codex.innerText()).toContain("Unavailable");
      expect(await codex.locator("[data-panel-reason]").innerText()).toBe("Codex is at its usage limit until 14:00.");

      // The card's text stays for copying.
      const cardRow = page.locator("li[data-panel-row]").last();
      await cardRow.hover();
      await cardRow.getByRole("button", { name: /More actions for message/ }).click();
      await checkMessageMenu(page);
    } finally {
      await context.close();
    }

    const phone = await browser.newContext({ viewport: { width: 375, height: 812 }, isMobile: true, hasTouch: true, serviceWorkers: "block" });
    try {
      const page = await phone.newPage();
      await signIn(page);
      await page.goto(`${server.url}/#/c/${workspace.channelName}`);
      await page.getByRole("button", { name: `More actions for message ${plain}`, exact: true }).tap();
      await checkMessageMenu(page);
      await page.goto(`${server.url}/#/c/${encodeURIComponent(`${workspace.channelName}:${asked}`)}`);
      const card = page.locator('[data-panel-card="discuss"]').last();
      await card.waitFor();
      const box = await card.boundingBox();
      expect(box!.x + box!.width).toBeLessThanOrEqual(375);
      await noSidewaysScroll(page);
      expect(await foldMoves(page, card.locator('[data-panel-model="claude"]'), "Show analysis", "Hide analysis")).toBeLessThan(2);
    } finally {
      await phone.close();
    }
  });

  it("starts a Task review, says it runs, lists it on Runs, and draws findings first", { timeout: 90_000 }, async ({ web }) => {
    const { api, browser, database, server, signIn, workspace } = web;
    const task = await database.db.transaction((tx) =>
      insertTask(tx, workspace.ownerId, { homeId: workspace.channelId, title: "Keep drafts when the network drops", status: "in_progress", assigneeId: workspace.agentId }),
    );
    const ref = `T-${task.number}`;
    await settleCard(web, task.workroomId, {
      panel_id: "panel-r1",
      kind: "review",
      trigger: "manual",
      status: "completed",
      subject: {
        kind: "code",
        repo: LONG_REPO,
        base_ref: "main",
        base_commit: BASE,
        head_commit: HEAD,
        pr_number: 81,
        diff_truncated: true,
        tests_executed: false,
      },
      verdict: "findings",
      summary: "1 open finding; 1 resolved since the last review.",
      models: [
        {
          id: "codex-review",
          runtime: "codex",
          model: "gpt-5.5-codex",
          runner_name: "laptop",
          status: "completed",
          body: "The retry loop never **gives up** when the server answers 409.",
          started_at: new Date().toISOString(),
          ended_at: new Date().toISOString(),
        },
      ],
      open_findings: [
        { id: "F2", summary: "A draft sent twice after a reconnect is stored twice.", repro: "pnpm vitest run drafts --seed 13326", status: "open", evidence: "Still open: no key on the retry." },
      ],
      resolved_findings: [{ id: "F1", summary: "Drafts were lost on reload.", status: "resolved", evidence: "drafts.ts now saves before sending." }],
      advisory_only: true,
    });

    const context = await browser.newContext({ viewport: { width: 1280, height: 800 }, serviceWorkers: "block" });
    try {
      const page = await context.newPage();
      await signIn(page);
      await page.goto(`${server.url}/#/t/${ref}`);
      const card = page.locator('[data-panel-card="review"]');
      await card.waitFor();
      expect(await card.locator("[data-panel-verdict]").innerText()).toBe("Findings");
      expect(await card.locator("[data-panel-limit]").allInnerTexts()).toEqual(["Static diff", "Tests not executed", "Advisory only"]);
      expect(await card.locator("[data-panel-warning]").innerText()).toContain("Diff truncated");
      expect(await card.locator("[data-panel-source]").innerText()).toContain(LONG_REPO);
      expect(await card.locator("[data-panel-source]").innerText()).toContain("0123456..fedcba9");
      // A card saved before findings had a basis keeps its summary and evidence, with no new labels or folds.
      expect(await card.locator("[data-panel-summary]").innerText()).toBe("1 open finding; 1 resolved since the last review.");
      expect(await card.locator('[data-panel-finding="F2"]').innerText()).toContain("Still open: no key on the retry.");
      expect(await card.locator("[data-panel-citation], [data-panel-scope]").count()).toBe(0);
      expect(await card.getByRole("button", { name: /Recorded, not blocking/ }).count()).toBe(0);
      expect(await card.locator('[data-panel-finding="F2"] [data-panel-repro]').innerText()).toBe("pnpm vitest run drafts --seed 13326");
      expect(await card.locator('[data-panel-finding="F1"]').count()).toBe(0);
      await card.getByRole("button", { name: "Show what was resolved since the last review (1)" }).click();
      await card.locator('[data-panel-finding="F1"]').getByText("drafts.ts now saves before sending.").waitFor();
      await card.getByRole("button", { name: "Show Codex's analysis" }).click();
      await card.getByText("gives up").waitFor();
      expect(await card.locator("[data-panel-advisory]").innerText()).toContain("does not replace a named reviewer");

      // The form checks a plan before it asks, and says the server's refusal where it was asked.
      await page.getByRole("button", { name: "Review", exact: true }).click();
      const form = page.getByRole("dialog", { name: `Review ${ref}` });
      // With no worktree there is no code to read, so the form starts on a plan.
      expect(await form.getByRole("radio", { name: /^Its committed code/ }).isDisabled()).toBe(true);
      expect(await form.getByRole("radio", { name: "A plan" }).isChecked()).toBe(true);
      await form.getByRole("textbox", { name: "Plan to review" }).fill("the plan above");
      await form.getByRole("button", { name: "Start review" }).click();
      await form.getByRole("alert").getByText(`Pier cannot review “the plan above” as a plan`).waitFor();
      await form.getByRole("textbox", { name: "Plan to review" }).fill("D-999");
      await form.getByRole("button", { name: "Start review" }).click();
      await expect.poll(async () => (await form.getByRole("alert").innerText()).includes("the plan above"), { timeout: 10_000 }).toBe(false);
      expect((await form.getByRole("alert").innerText()).length).toBeGreaterThan(0);

      // `review=pr` is one click away, and stays on the Task.
      await form.getByRole("checkbox", { name: /Review each new pull request/ }).check();
      await expect.poll(async () => (await api<TaskResponse>("GET", `/api/tasks/${ref}`)).task.labels.review, { timeout: 10_000 }).toBe("pr");
      await expect.poll(() => form.getByRole("checkbox", { name: /Review each new pull request/ }).isChecked(), { timeout: 10_000 }).toBe(true);
      await page.keyboard.press("Escape");

      // With two repositories, a code review names the one picked.
      await database.db.insert(schema.taskWorkspaces).values(
        ["/src/app", "/src/site"].map((repoPath) => ({
          taskId: task.id,
          runnerId: workspace.runnerId,
          repoPath,
          path: `${repoPath}-wt`,
          branch: `pier/${ref}`,
          madeBy: workspace.agentId,
        })),
      );
      const requested: unknown[] = [];
      await page.route("**/api/tasks/*/review", async (route) => {
        requested.push(route.request().postDataJSON());
        await route.fulfill({ status: 202, json: { panel: { id: "panel-r2", kind: "review", status: "running", models: [] } } });
      });
      await page.reload();
      await page.getByRole("button", { name: "Review", exact: true }).click();
      expect(await form.getByRole("radio", { name: /^Its committed code/ }).isChecked()).toBe(true);
      await form.getByLabel("Repository to review").click();
      await page.getByRole("option", { name: "site" }).click();
      await form.getByRole("button", { name: "Start review" }).click();
      await form.waitFor({ state: "hidden" });
      const key = expect.stringMatching(/^[0-9a-f-]{36}$/);
      expect(requested).toEqual([{ repo: "/src/site", idempotency_key: key }]);

      // A pull request that opens while the form is open is sent as it shows it: its number and its repository.
      const watched = { prs: [] as string[] };
      await watchPrs(page, ref, watched);
      await page.reload();
      await page.getByRole("button", { name: "Review", exact: true }).click();
      expect(await form.getByRole("radio", { name: /pull request/i }).count()).toBe(0);
      watched.prs = ["example/app#81"];
      await api("PATCH", `/api/tasks/${ref}`, { labels: { area: "web" } });
      await form.getByRole("radio", { name: /^Pull request #81/ }).check();
      await form.getByRole("button", { name: "Start review" }).click();
      await form.waitFor({ state: "hidden" });
      expect(requested.at(-1)).toEqual({ pr: 81, repo: "/src/app", idempotency_key: key });

      // Two repositories may both have a #81: the one picked is the one sent.
      watched.prs = ["example/site#81", "example/app#81"];
      await page.reload();
      await page.getByRole("button", { name: "Review", exact: true }).click();
      await form.getByRole("radio", { name: "A pull request" }).check();
      await form.getByLabel("Pull request to review").click();
      expect(await page.getByRole("option").allInnerTexts()).toEqual(["example/app#81", "example/site#81"]);
      await page.getByRole("option", { name: "example/site#81" }).click();
      await form.getByRole("button", { name: "Start review" }).click();
      await form.waitFor({ state: "hidden" });
      expect(requested.at(-1)).toEqual({ pr: 81, repo: "/src/site", idempotency_key: key });

      // When the pull request picked closes while another stays open, nothing is picked in its place.
      await page.getByRole("button", { name: "Review", exact: true }).click();
      await form.getByRole("radio", { name: "A pull request" }).check();
      await form.getByLabel("Pull request to review").click();
      await page.getByRole("option", { name: "example/site#81" }).click();
      expect(await form.getByRole("button", { name: "Start review" }).isDisabled()).toBe(false);
      watched.prs = ["example/app#81"];
      await api("PATCH", `/api/tasks/${ref}`, { labels: { area: "ops" } });
      await expect.poll(() => form.getByRole("button", { name: "Start review" }).isDisabled(), { timeout: 10_000 }).toBe(true);
      await page.waitForTimeout(300);
      expect(await form.getByRole("button", { name: "Start review" }).isDisabled()).toBe(true);
      expect(await form.getByLabel("Pull request to review").innerText()).not.toContain("example/app#81");
      await form.getByLabel("Pull request to review").click();
      await page.getByRole("option", { name: "example/app#81" }).click();
      await form.getByRole("button", { name: "Start review" }).click();
      await form.waitFor({ state: "hidden" });
      expect(requested.at(-1)).toEqual({ pr: 81, repo: "/src/app", idempotency_key: key });
      expect(requested).toHaveLength(4);

      // When the pull request shown goes away, nothing is sent until another is picked; code is not sent instead.
      await page.getByRole("button", { name: "Review", exact: true }).click();
      await form.getByRole("radio", { name: /^Pull request #81/ }).check();
      expect(await form.getByRole("button", { name: "Start review" }).isDisabled()).toBe(false);
      watched.prs = [];
      await api("PATCH", `/api/tasks/${ref}`, { labels: { area: "docs" } });
      await form.getByText(`${ref} has no open pull request now.`).waitFor();
      expect(await form.getByRole("button", { name: "Start review" }).isDisabled()).toBe(true);
      await page.keyboard.press("Escape");
      expect(requested).toHaveLength(4);

      // Two owners' repositories of one name: the form guesses neither, and the repository picked is the one sent.
      await database.db.insert(schema.taskWorkspaces).values({
        taskId: task.id,
        runnerId: workspace.runnerId,
        repoPath: "/src/app-public",
        path: "/src/app-public-wt",
        branch: `pier/${ref}`,
        madeBy: workspace.agentId,
      });
      watched.prs = ["alpha/app#81", "beta/app#81"];
      await page.reload();
      await page.getByRole("button", { name: "Review", exact: true }).click();
      await form.getByRole("radio", { name: "A pull request" }).check();
      await form.getByLabel("Pull request to review").click();
      await page.getByRole("option", { name: "beta/app#81" }).click();
      expect(await form.getByRole("button", { name: "Start review" }).isDisabled()).toBe(true);
      await form.getByLabel("Repository to review").click();
      await page.getByRole("option", { name: "app-public" }).click();
      await form.getByRole("button", { name: "Start review" }).click();
      await form.waitFor({ state: "hidden" });
      expect(requested.at(-1)).toEqual({ pr: 81, repo: "/src/app-public", idempotency_key: key });
      await page.unroute("**/api/tasks/*/review");

      // While a review runs, the button says so and starts nothing more.
      const [reviewRun] = await runningPanel(
        web,
        {
          kind: "review",
          conversationId: task.workroomId,
          taskId: task.id,
          subject: { kind: "code", repo: "example/app", base_commit: BASE, head_commit: HEAD, diff_truncated: false, tests_executed: false },
        },
        ["codex"],
      );
      await page.reload();
      await page.locator('[data-task-reviewing="codex"]').getByText("Reviewing (Codex)…").waitFor();
      expect(await page.getByRole("button", { name: "Review", exact: true }).count()).toBe(0);

      // Runs lists the model at work, with its transcript and a way to stop it.
      await page.goto(`${server.url}/#/runs`);
      const section = page.getByRole("region", { name: "Reviews" });
      const row = section.locator(`li[data-panel-run="${reviewRun}"]`);
      await row.waitFor();
      expect(await row.innerText()).toContain("Codex");
      expect(await row.innerText()).toContain("Review");
      expect(await row.innerText()).toContain(ref);
      expect(await page.getByText("No agent is at work.").count()).toBe(0);
      await row.getByRole("button", { name: "Stop Codex in this review" }).click();
      // Codex is the review's only model: stopping it ends the review, and the confirmation says so.
      await row.getByText("This ends the review at once: no other model is at work on it, and its card says Codex was stopped.").waitFor();
      await row.getByRole("button", { name: "Stop Codex now" }).click();
      await expect.poll(() => section.count(), { timeout: 20_000 }).toBe(0);
    } finally {
      await context.close();
    }

    // On a phone, long names wrap: neither the card's list nor the Review form is wider than the screen.
    const phone = await browser.newContext({ viewport: { width: 375, height: 812 }, isMobile: true, hasTouch: true, serviceWorkers: "block" });
    try {
      const page = await phone.newPage();
      await watchPrs(page, ref, { prs: [`${LONG_REPO}#81`, "example/site#81"] });
      await signIn(page);
      await page.goto(`${server.url}/#/t/${ref}`);
      const card = page.locator('[data-panel-card="review"]').first();
      await card.waitFor();
      expect(await overflowOf(page.locator("[data-message-scroller]").filter({ has: card }))).toBeLessThanOrEqual(0);
      await page.getByRole("button", { name: "Review", exact: true }).click();
      const form = page.getByRole("dialog", { name: `Review ${ref}` });
      await form.getByRole("radio", { name: "A pull request" }).check();
      await form.getByLabel("Pull request to review").waitFor();
      const box = await form.boundingBox();
      expect(box!.x).toBeGreaterThanOrEqual(0);
      expect(box!.x + box!.width).toBeLessThanOrEqual(375);
      expect(await overflowOf(form)).toBeLessThanOrEqual(0);
      const picker = await form.getByLabel("Pull request to review").boundingBox();
      expect(picker!.x + picker!.width).toBeLessThanOrEqual(box!.x + box!.width);
      await noSidewaysScroll(page);
    } finally {
      await phone.close();
    }
  });

  it("shows the scope question once and keeps recorded findings available even on a pass (T-1605)", { timeout: 60_000 }, async ({ web }) => {
    const { browser, database, server, signIn, workspace } = web;
    const task = await database.db.transaction((tx) =>
      insertTask(tx, workspace.ownerId, { homeId: workspace.channelId, title: "Export a table", status: "in_progress", assigneeId: workspace.agentId }),
    );
    const review = {
      kind: "review", trigger: "manual", status: "completed",
      subject: { kind: "code", repo: "example/app", base_commit: BASE, head_commit: HEAD, diff_truncated: false, tests_executed: false },
      models: [],
      recorded_findings: [
        { id: "F1", summary: "A large list runs out of memory.", status: "recorded", citation: "export.ts:12" },
        { id: "F3", summary: "An unquoted attribute is read incorrectly.", status: "recorded", citation: "parse()", repro: "parse('<a b=/>')" },
      ],
    } as const;
    await settleCard(web, task.workroomId, {
      ...review, panel_id: "third", verdict: "findings",
      summary: "1 open finding, 2 recorded, not blocking — Round 3 still found new blocking problems: ask keel about the scope before fixing more. Commas split cells.",
      scope_question: { round: 3, ask: "keel" },
      open_findings: [{ id: "F4", status: "open", summary: "Names spill into the next column.", basis: "task", citation: `One column per field in ${LONG_REPO}` }],
    });
    await settleCard(web, task.workroomId, {
      ...review, panel_id: "passed", verdict: "pass", summary: "Pass, 2 recorded, not blocking — Quoting works.",
    });

    const phone = await browser.newContext({ viewport: { width: 375, height: 812 }, isMobile: true, hasTouch: true });
    try {
      const page = await phone.newPage();
      await signIn(page);
      await page.goto(`${server.url}/#/t/T-${task.number}`);
      const third = page.locator('[data-panel-id="third"]');
      const passed = page.locator('[data-panel-id="passed"]');
      expect(await third.locator("[data-panel-summary]").innerText()).toBe("1 open finding, 2 recorded, not blocking — Commas split cells.");
      expect(await third.locator("[data-panel-scope]").innerText()).toBe(
        "Round 3 raised new blocking issues. Before fixing more, ask @keel whether to narrow the scope.",
      );
      expect(await third.innerText()).toMatch(/Round 3.*Open findings/s);
      const basis = await third.locator('[data-panel-finding="F4"] [data-panel-citation]').innerText();
      expect(basis).toContain("Task requirement");
      expect(basis).toContain(`One column per field in ${LONG_REPO}`);
      expect(await overflowOf(third)).toBeLessThanOrEqual(0);
      expect(await passed.locator("[data-panel-verdict]").innerText()).toBe("Pass");
      expect(await passed.locator("[data-panel-scope], [data-panel-finding]").count()).toBe(0);
      for (const card of [third, passed]) {
        const toggle = card.getByRole("button", { name: "Recorded, not blocking (2)" });
        expect(await toggle.getAttribute("aria-expanded")).toBe("false");
        await toggle.click();
        const recorded = card.locator('[data-panel-finding-status="recorded"]');
        expect(await recorded.allInnerTexts()).toEqual([expect.stringMatching(/F1.*large list.*export\.ts:12/s), expect.stringMatching(/F3.*unquoted.*parse\(\)/s)]);
        expect(await recorded.locator("[data-panel-repro]").allInnerTexts()).toEqual(["parse('<a b=/>')"]);
        expect(await overflowOf(card)).toBeLessThanOrEqual(0);
        await card.getByRole("button", { name: "Hide recorded findings" }).click();
        expect(await recorded.count()).toBe(0);
      }
    } finally {
      await phone.close();
    }
  });

  it("draws a consult's card with the whole question and each advisor's answer on request (T-1386)", { timeout: 60_000 }, async ({ web }) => {
    const { browser, server, signIn, workspace } = web;
    const question = "Is a partial index enough here?\n\nThe table has **40M rows** and the predicate matches 2% of them. TAIL-OF-THE-QUESTION";
    const now = new Date().toISOString();
    const conclusion: PanelConclusionDto = {
      panel_id: "panel-c1",
      kind: "consult",
      trigger: "manual",
      status: "completed",
      subject: {
        kind: "question",
        channel: `#${workspace.channelName}`,
        question,
        files: [{ name: "plan.md", length: 120 }],
        advisors: [
          { id: "a1", name: "codex-astra", runtime: "codex", model: "gpt-6.3-astra", effort: "high" },
          { id: "a2", name: "opus", runtime: "claude", model: null, effort: null },
        ],
      },
      summary: `${workspace.agent.handle} consulted codex-astra, opus with 1 file: "Is a partial index enough here?"`,
      models: [
        {
          id: "consult-codex",
          runtime: "codex",
          model: "gpt-6.3-astra",
          runner_name: "laptop",
          status: "completed",
          body: "Yes, if every query **uses the predicate**.",
          started_at: now,
          ended_at: now,
          advisor: "codex-astra",
          effort: "high",
          session: { turn: 2 },
          tokens: { input: 41_200, cache_read: 39_800, output: 1_300 },
        },
        { id: "consult-claude", runtime: "claude", model: null, runner_name: "laptop", status: "timed_out", reason: "Out of time.", started_at: now, ended_at: now, advisor: "opus", effort: null, session: null, tokens: null },
      ],
    };
    // Use a saved event so the card can be tested after the server stops creating consults.
    const lines = [
      "codex-astra (codex · gpt-6.3-astra · high), same session, answer 2: 41.2k in (39.8k from cache), 1.3k out, 0 s",
      "opus (claude · default model): timed out (Out of time.)",
    ];
    const content = [conclusion.summary, ...lines.map((line) => `- ${line}`)].join("\n");
    await web.database.db.transaction((tx) =>
      appendMessage(tx, {
        conversationId: workspace.channelId,
        senderId: workspace.ownerId,
        kind: "event",
        content,
        metadata: { ...BY_SERVER, [PANEL_CONCLUSION_KEY]: conclusion },
        countsUnread: false,
        breaksFreshness: false,
      }),
    );

    const context = await browser.newContext({ viewport: { width: 1280, height: 800 }, serviceWorkers: "block" });
    try {
      const page = await context.newPage();
      await signIn(page);
      await page.goto(`${server.url}/#/c/${workspace.channelName}`);
      const card = page.locator('[data-panel-card="consult"]');
      await card.waitFor();
      expect(await card.locator("[data-panel-summary]").innerText()).toBe(conclusion.summary);
      expect(await card.locator("[data-panel-consult-line]").allInnerTexts()).toEqual(lines);
      expect(await card.locator("[data-panel-question]").count()).toBe(0);
      expect(await card.getByText("uses the predicate").count()).toBe(0);
      await card.getByRole("button", { name: "Show the question" }).click();
      await card.locator("[data-panel-question]").getByText("TAIL-OF-THE-QUESTION", { exact: false }).waitFor();
      await card.getByText("plan.md", { exact: true }).waitFor();
      await card.getByRole("button", { name: "Show codex-astra's answer" }).click();
      await card.getByText("uses the predicate").waitFor();
      expect(await card.getByRole("button", { name: "Show opus's answer" }).count()).toBe(0);
      await card.getByRole("button", { name: "Hide the question" }).click();
      await card.getByText("uses the predicate").waitFor();
      await card.getByRole("button", { name: "Hide codex-astra's answer" }).click();
      expect(await card.getByText("uses the predicate").count()).toBe(0);

      // In the thread of the channel message the asking Run answers (T-1403), made for it: the card opens there too.
      const root = (await web.api<SendMessageResponse>("POST", messagesPath(`#${workspace.channelName}`), { content: "Should the column be split?" })).message;
      const asked = root.conv_seq;
      const thread = await web.database.db.transaction(async (tx) => {
        const made = await threadOfKnownMessage(tx, workspace.channelId, { id: root.id, senderId: workspace.ownerId });
        await appendMessage(tx, {
          conversationId: made.id,
          senderId: workspace.ownerId,
          kind: "event",
          content,
          metadata: { ...BY_SERVER, [PANEL_CONCLUSION_KEY]: { ...conclusion, panel_id: "panel-c2" } },
          countsUnread: false,
          breaksFreshness: false,
        });
        return made;
      });
      expect(thread.created).toBe(true);
      await page.goto(`${server.url}/#/c/${encodeURIComponent(`${workspace.channelName}:${asked}`)}`);
      const inThread = page.locator(`[aria-label="Thread under message ${asked} of #${workspace.channelName}"] [data-panel-card="consult"]`);
      await inThread.waitFor();
      await inThread.getByRole("button", { name: "Show the question" }).click();
      await inThread.locator("[data-panel-question]").getByText("TAIL-OF-THE-QUESTION", { exact: false }).waitFor();
      await inThread.getByRole("button", { name: "Show codex-astra's answer" }).click();
      await inThread.getByText("uses the predicate").waitFor();

      const [run] = await runningPanel(web, {
        kind: "consult", conversationId: workspace.channelId, subject: conclusion.subject,
      }, ["codex"]);
      await page.goto(`${server.url}/#/runs`);
      await page.reload();
      const section = page.getByRole("region", { name: "Consults" });
      const row = section.locator(`li[data-panel-run="${run}"]`);
      await row.getByRole("status", { name: "Codex is at work on a consult" }).waitFor();
      await row.getByRole("button", { name: "Stop Codex in this consult" }).click();
      await row.getByText(/This ends the consult/).waitFor();
    } finally {
      await context.close();
    }
  });
});
