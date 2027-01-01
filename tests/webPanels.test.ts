import type { Locator, Page } from "playwright";
import { expect } from "vitest";

import * as schema from "../packages/server/src/db/schema.ts";
import { insertTask } from "../packages/server/src/db/testing.ts";
import { appendMessage } from "../packages/server/src/messages/appendMessage.ts";
import { BY_SERVER } from "../packages/server/src/messages/byServer.ts";
import { PANEL_CONCLUSION_KEY, renderPanelCardMarkdown } from "../packages/server/src/panels/materials.ts";
import type {
  PanelConclusionDto,
  PanelSubjectDto,
  ReadMessagesResponse,
  RunLogEntry,
  SendMessageResponse,
  TaskResponse,
} from "../packages/shared/src/protocol/index.ts";
import { describeWeb, webTest as it, type WebApi } from "./web/harness.ts";
import { buildSolidPng } from "./web/png.ts";
import type { WebStack } from "./web/stack.ts";

const HEAD = "fedcba9876543210fedcba9876543210fedcba98";
const BASE = "0123456789abcdef0123456789abcdef01234567";
// No hyphen or space to break at, as an owner's long repository name may be.
const LONG_REPO = "example_organization_for_the_documentation_of_everything/an_unusually_long_repository_name_that_a_phone_cannot_fit";
/** What the models at work were called for. */
const CALLED_FOR = { kind: "exec", ask: "Does it lose drafts?", materials: [], not_given: [], origins: [] } as const satisfies PanelSubjectDto;
/** What the channel's guide says of one that was called by its name there. */
const NAMED = { guide: { doc: "D-2", version: 7 }, executors: [{ name: "reviewer", model: "codex-gpt-6.3-astra-high", with: ["D-12"] }] };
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
    readonly kind: "review" | "exec";
    readonly conversationId: string;
    readonly taskId?: string;
    readonly subject: PanelSubjectDto;
  },
  runtimes: readonly string[],
  /** The full names of executors (`pier exec`), one for each runtime. */
  names?: readonly string[],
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
        name: names?.[ordinal] ?? null,
        status: "running" as const,
        activitySummary: ordinal === 0 ? "reading the thread" : null,
      })),
    )
    .returning({ id: schema.panelRuns.id });
  return runs.map((run) => run.id);
}

async function noSidewaysScroll(page: Page): Promise<void> {
  expect(await page.evaluate<number>("document.documentElement.scrollWidth - window.innerWidth")).toBeLessThanOrEqual(0);
}

/** How much wider than its box an element's content is: the page's own width misses a message list's or a popup's. */
function overflowOf(locator: Locator): Promise<number> {
  return locator.evaluate((element: { readonly scrollWidth: number; readonly clientWidth: number }) => element.scrollWidth - element.clientWidth);
}

/** Where an element is once the page around it stopped moving: a Task's header comes after its messages and pushes them down. */
async function settledBox(page: Page, locator: Locator): Promise<Awaited<ReturnType<Locator["boundingBox"]>>> {
  let last = await locator.boundingBox();
  await expect.poll(async () => {
    await page.waitForTimeout(150);
    const now = await locator.boundingBox();
    const still = now !== null && now.y === last?.y;
    last = now;
    return still;
  }, { timeout: 10_000 }).toBe(true);
  return last;
}

/** Opens a fold of a card at the end of the list and says how far its button moved: it stays where the reader is. */
async function foldMoves(page: Page, scope: Locator, show: string, hide: string): Promise<number> {
  const before = await settledBox(page, scope.getByRole("button", { name: show }));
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

describeWeb("Task reviews and executors", () => {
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

  it("draws each executor by its full name, or first the guide's, with its time, cost and report, on a phone too (T-2544)", { timeout: 60_000 }, async ({ web }) => {
    const { browser, database, server, signIn, workspace } = web;
    const task = await database.db.transaction((tx) => insertTask(tx, workspace.ownerId, { homeId: workspace.channelId, title: "Reconnect by itself", assigneeId: workspace.agentId }));
    const started_at = "2026-12-31T08:00:00.000Z";
    const at = { started_at, runner_name: "laptop" };
    const upload = await fetch(`${server.url}/api/attachments?to=T-${task.number}&name=fox.png`, {
      method: "POST", headers: { authorization: `Bearer ${workspace.agent.token}`, "content-type": "image/png" }, body: new Uint8Array(buildSolidPng(320, 240)),
    });
    const { attachment: { markdown: fox } } = await upload.json() as { attachment: { markdown: string } };
    await settleCard(web, task.workroomId, {
      panel_id: "panel-e1",
      kind: "exec",
      trigger: "manual",
      status: "completed",
      subject: {
        kind: "exec",
        ask: "Does a reconnect **lose drafts**?",
        code: { repo: LONG_REPO, commit: HEAD, pr_number: 81 },
        materials: [],
        not_given: [{ ref: "T-9", reason: "grok may not read what is in #loans", names: ["grok-4.7"] }],
        origins: [],
      },
      summary: "2 of 3 reported: codex-gpt-6.3-astra-xhigh, claude-opus-5.6-high. Not checked by grok-4.7 (out of time, with a part).",
      models: [
        { ...at, id: "e1", runtime: "codex", model: "gpt-6.3-astra", name: "codex-gpt-6.3-astra-xhigh", status: "completed", body: `**Not ready** at fedcba9: 1 thing has to change.\n\n${LONG_ANALYSIS}`, ended_at: "2026-12-31T08:08:00.000Z", cost: { usd: 0.86, status: "complete" } },
        { ...at, id: "e2", runtime: "claude", model: "opus", name: "claude-opus-5.6-high", status: "completed", body: `****\n\nReady at fedcba9: nothing has to change.\n\nRan the drafts tests.\n\n${fox}`, ended_at: "2026-12-31T08:03:00.000Z", cost: { usd: 1.2, status: "partial" } },
        { ...at, id: "e3", runtime: "grok", model: "grok-4.7", name: "grok-4.7", called_as: "reviewer", status: "timed_out", reason: "It was not done after 30 min.", body: "****\n\n---", ended_at: "2026-12-31T08:30:00.000Z" },
      ],
      advisory_only: true,
    });

    const entries: RunLogEntry[] = [
      { at: started_at, kind: "input", text: "Look at fedcba9." },
      ...Array.from({ length: 40 }, (_, index): RunLogEntry => ({ at: started_at, kind: "text", text: `Read file ${index + 1} of the change.` })),
    ];
    for (const viewport of [{ width: 1280, height: 800 }, { width: 320, height: 700 }]) {
      const context = await browser.newContext({ viewport, serviceWorkers: "block" });
      try {
        const page = await context.newPage();
        // Of one, on the phone, nothing is kept. On the desktop its computer is not connected.
        const phone = viewport.width === 320;
        await page.route("**/api/runs/e1/logs*", (route) => route.fulfill({ json: { run_id: "e1", first: 0, entries, total: entries.length } }));
        await page.route("**/api/runs/e2/logs*", (route) =>
          phone ? route.fulfill({ json: { run_id: "e2", first: 0, entries: [], total: 0 } }) : route.fulfill({ status: 503, json: { error: { code: "RUNNER_UNAVAILABLE", message: "The daemon on laptop, which keeps this Run's transcript, is not connected." } } }),
        );
        await page.route("**/api/runs/e3/logs*", (route) => route.fulfill({ json: { run_id: "e3", first: 0, entries, total: entries.length } }));
        await signIn(page);
        await page.goto(`${server.url}/#/t/T-${task.number}`);
        const card = page.locator('[data-panel-card="exec"]');
        await card.waitFor();
        expect(await card.locator("[data-panel-facts]").allInnerTexts()).toEqual(["8 min · $0.86 · laptop", "3 min · $1.20 (partial estimate) · laptop", "30 min · cost not known · laptop"]);
        expect(await card.locator("[data-panel-lead]").allInnerTexts()).toEqual(["Not ready at fedcba9: 1 thing has to change.", "Ready at fedcba9: nothing has to change."]);
        expect(await card.locator("[data-panel-warning]").innerText()).toBe("Not given to grok-4.7: T-9, as grok may not read what is in #loans.");
        // The picture one made is there before its report is opened, and once after.
        await card.locator('[data-panel-model="claude"] [data-panel-pictures]').getByRole("img", { name: "fox.png" }).waitFor();
        const late = card.locator('[data-panel-model="grok"]');
        expect(await late.innerText()).toContain("Timed out");
        expect(await late.locator("[data-panel-reason]").innerText()).toBe("Not checked: It was not done after 30 min.");
        // They ran tests with tools: what a static review says of itself is not said of them.
        expect(await card.locator("[data-panel-advisory], [data-panel-limit]").count()).toBe(0);
        expect(await card.getByText("two tables").count()).toBe(0);
        // What one did on the way is there also when it ran out of time. It opens at its start, under its button, and scrolls by itself.
        expect(await foldMoves(page, late, "Show transcript of reviewer", "Hide transcript of reviewer")).toBeLessThan(2);
        const did = late.getByRole("group", { name: "What reviewer did" });
        await did.getByText("Read file 1 of the change.").waitFor();
        expect(await did.evaluate((element: { readonly scrollHeight: number; readonly clientHeight: number }) => element.scrollHeight - element.clientHeight)).toBeGreaterThan(0);
        expect(await late.getByRole("button", { name: "Hide transcript of reviewer" }).isVisible()).toBe(true);
        await late.getByRole("button", { name: "Hide transcript of reviewer" }).click();
        expect(await did.count()).toBe(0);
        const codex = card.locator('[data-panel-model="codex"]');
        expect(await foldMoves(page, codex, "Show report of codex-gpt-6.3-astra-xhigh", "Hide report of codex-gpt-6.3-astra-xhigh")).toBeLessThan(2);
        await codex.getByText("two tables").waitFor();
        // Its transcript takes the place of its long report: it is in view under the button, not after 50 lines.
        await codex.getByRole("button", { name: "Show transcript of codex-gpt-6.3-astra-xhigh" }).click();
        const work = codex.getByRole("group", { name: "What codex-gpt-6.3-astra-xhigh did" });
        await work.getByText("Read file 1 of the change.").waitFor();
        expect(await codex.getByText("two tables").count()).toBe(0);
        const [list, box, hide] = await Promise.all([
          page.locator("[data-message-scroller]").first().boundingBox(),
          work.boundingBox(),
          codex.getByRole("button", { name: "Hide transcript of codex-gpt-6.3-astra-xhigh" }).boundingBox(),
        ]);
        expect(hide!.y).toBeGreaterThanOrEqual(list!.y);
        expect(box!.y - (hide!.y + hide!.height)).toBeLessThan(16);
        expect(box!.y + 100).toBeLessThan(list!.y + list!.height);
        // And back: the report is under the button again.
        await codex.getByRole("button", { name: "Show report of codex-gpt-6.3-astra-xhigh" }).click();
        expect(await work.count()).toBe(0);
        const report = await codex.getByText("two tables").boundingBox();
        expect(report!.y).toBeGreaterThanOrEqual(list!.y);
        expect(report!.y + report!.height).toBeLessThanOrEqual(list!.y + list!.height);
        // A first line of marks alone, or a report without a word to show, hides no report.
        const claude = card.locator('[data-panel-model="claude"]');
        await claude.getByRole("button", { name: "Show report of claude-opus-5.6-high" }).click();
        await claude.getByText("Ran the drafts tests.").waitFor();
        expect(await card.getByRole("img", { name: "fox.png" }).count()).toBe(1);
        await claude.getByRole("button", { name: "Show transcript of claude-opus-5.6-high" }).click();
        const why = phone ? "laptop has no transcript of this call. A transcript is kept for 30 days" : "The daemon on laptop, which keeps this Run's transcript, is not connected.";
        await claude.getByText(why).waitFor({ timeout: 20_000 });
        await late.getByRole("button", { name: "Show unfinished report of reviewer" }).waitFor();
        expect(await late.locator("[data-panel-full-name]").innerText()).toBe("grok-4.7");
        expect(await card.locator("[data-panel-full-name]").count()).toBe(1);
        await card.getByRole("button", { name: "Show what was asked" }).click();
        await card.locator("[data-panel-question]").getByText("lose drafts").waitFor();
        expect(await overflowOf(card)).toBeLessThanOrEqual(0);
        await noSidewaysScroll(page);
      } finally {
        await context.close();
      }
    }
  });

  it("says above the composer of a Task and of a thread which executors are at work", { timeout: 90_000 }, async ({ web }) => {
    const { api, browser, database, server, signIn, workspace } = web;
    const channel = `#${workspace.channelName}`;
    const task = await database.db.transaction((tx) => insertTask(tx, workspace.ownerId, { homeId: workspace.channelId, title: "Keep the order of drafts", assigneeId: workspace.agentId }));
    const asked = await say(api, channel, "Is the plan for drafts sound?");
    await say(api, `${channel}:${asked}`, "I will ask two models.");
    const thread = await api<ReadMessagesResponse>("GET", `${messagesPath(`${channel}:${asked}`)}?peek=true`);
    const names = ["claude-default-recommended-medium", "codex-gpt-6.3-astra-xhigh", "claude-default-recommended-xhigh"];
    await runningPanel(web, { kind: "exec", conversationId: task.workroomId, subject: CALLED_FOR }, ["claude", "codex", "claude"], names);
    await runningPanel(web, { kind: "exec", conversationId: thread.conversation.id, subject: { ...CALLED_FOR, named: NAMED } }, ["codex"], ["codex-gpt-6.3-astra-high"]);

    for (const viewport of [{ width: 1280, height: 800 }, { width: 320, height: 700 }]) {
      const context = await browser.newContext({ viewport, serviceWorkers: "block" });
      try {
        const page = await context.newPage();
        await signIn(page);
        await page.goto(`${server.url}/#/t/T-${task.number}`);
        const strip = page.locator("[data-called-strip]");
        await strip.getByText("3 executors are at work.").waitFor();
        await strip.getByText(/^Started .*Their reports land here\.$/).waitFor();
        const lines = await strip.locator("[data-called-model]").allInnerTexts();
        expect(lines.map((line) => line.split("·")[0]!.trim())).toEqual(names.toSorted());
        expect(lines[0]).toContain("reading the thread");
        expect(await strip.getByRole("link", { name: "Runs" }).getAttribute("href")).toBe("#/runs");
        expect(await overflowOf(strip)).toBeLessThanOrEqual(0);
        await noSidewaysScroll(page);

        await page.goto(`${server.url}/#/c/${encodeURIComponent(`${workspace.channelName}:${asked}`)}`);
        await strip.getByText("An executor is at work.").waitFor();
        expect(await strip.locator("[data-called-model]").innerText()).toContain("reviewer (codex-gpt-6.3-astra-high)");
        // A call is not said to discuss the message above it.
        expect(await page.getByText("discussing").count()).toBe(0);
      } finally {
        await context.close();
      }
    }
  });

  it("leaves a phone room to read and write, however many executors were called and with its keyboard open", { timeout: 60_000 }, async ({ web }) => {
    const { browser, database, server, signIn, workspace } = web;
    const task = await database.db.transaction((tx) => insertTask(tx, workspace.ownerId, { homeId: workspace.channelId, title: "Ask one model after another", assigneeId: workspace.agentId }));
    for (const name of ["claude-default-recommended-medium", "claude-default-recommended-xhigh", "codex-gpt-6.3-astra-xhigh", "claude-opus-5.6-high"]) {
      await runningPanel(web, { kind: "exec", conversationId: task.workroomId, subject: CALLED_FOR }, [name.split("-")[0]!], [name]);
    }
    const context = await browser.newContext({ viewport: { width: 360, height: 710 }, isMobile: true, hasTouch: true, serviceWorkers: "block" });
    try {
      const page = await context.newPage();
      await signIn(page);
      await page.goto(`${server.url}/#/t/T-${task.number}`);
      const strip = page.locator("[data-called-strip]");
      await strip.getByText("4 executors are at work.").waitFor();
      await strip.getByText(/^The first started /).waitFor();
      expect(await strip.locator("[data-called-model]").count()).toBe(3);
      expect(await strip.locator("[data-called-more]").innerText()).toBe("and 1 more");
      expect((await strip.boundingBox())!.height).toBeLessThan(135);

      const field = page.locator("textarea").last();
      await field.tap();
      await field.fill(["One", "two", "three", "four", "five"].join("\n"));
      const above = 310;
      await page.evaluate(`Object.defineProperty(visualViewport, "height", { get: () => ${above}, configurable: true }); visualViewport.dispatchEvent(new Event("resize"))`);
      await expect.poll(async () => (await strip.boundingBox())!.height, { timeout: 10_000 }).toBeLessThan(36);
      expect(await strip.getByText("4 executors are at work.").isVisible()).toBe(true);
      expect(await strip.getByRole("link", { name: "Runs" }).isVisible()).toBe(true);
      const send = await page.getByRole("button", { name: "Send", exact: true }).boundingBox();
      expect(send!.y + send!.height).toBeLessThanOrEqual(above);
      const list = await page.locator("[data-message-scroller]").first().boundingBox();
      expect(list!.height).toBeGreaterThan(60);
      expect(list!.y + list!.height).toBeLessThanOrEqual((await strip.boundingBox())!.y + 1);
    } finally {
      await context.close();
    }
  });
});
