import type { Page } from "playwright";
import { expect } from "vitest";

import { createActor } from "../packages/server/src/db/testing.ts";
import type { AskOwnerResponse, InboxResponse, TaskDto, TaskResponse } from "../packages/shared/src/protocol/index.ts";
import { describeWeb, webTest as it } from "./web/harness.ts";
import type { WebApi } from "./web/stack.ts";

type Kind = "answer" | "approval";
const SEND: Record<Kind, string> = { answer: "Answer: Today", approval: "Approve: Ship" };
const DESKTOP = { viewport: { width: 1475, height: 803 } };
const PHONE = { viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true };
/** Each kind of request at each age of the waiting list once, and each age at both sizes. */
const ROUNDS = {
  desktop: [["first load", "answer"], ["older list", "approval"], ["list refreshed", "answer"]],
  phone: [["first load", "approval"], ["older list", "answer"], ["list refreshed", "approval"]],
} as const;

/** Asks the owner in a new Task, and again in the same one: anew each time. */
function asker(api: WebApi, agent: { handle: string; token: string }, owner: { handle: string }) {
  const again = async (ref: string, kind: Kind, note: string): Promise<TaskDto> =>
    (await api<TaskResponse>("PATCH", `/api/tasks/${ref}`, {
      status: "waiting", waiting_on: kind, waiting_for: owner.handle, waiting_note: note,
      waiting_options: kind === "answer"
        ? [{ text: "Today" }, { text: "Tomorrow" }]
        : [{ text: "Ship", decision: "approved" }, { text: "Hold", decision: "declined" }],
    }, agent.token)).task;
  const refs: string[] = [];
  const ask = async (kind: Kind, title: string): Promise<TaskDto> => {
    const { task } = await api<TaskResponse>("POST", "/api/tasks", { title, assignee: agent.handle });
    refs.push(task.ref);
    await api("PATCH", `/api/tasks/${task.ref}`, { status: "in_progress" }, agent.token);
    return again(task.ref, kind, `${title}?`);
  };
  const now = async (ref: string) => (await api<TaskResponse>("GET", `/api/tasks/${ref}`)).task;
  /** Whatever happened, the next test, or this one's second attempt in CI, finds nothing waiting. */
  const cancelAll = () => Promise.all(refs.map((ref) => api("PATCH", `/api/tasks/${ref}`, { status: "canceled" })));
  return { ask, again, now, cancelAll };
}

const requests = (page: Page) => page.locator('[data-board-view="decisions"] [data-desk-section="requests"]');
const opened = (page: Page) => requests(page).locator("[data-decision]").getAttribute("data-decision");
const overview = (page: Page) => page.getByRole("button", { name: "Overview", exact: true });
/** On its line under Decisions only: until the page hears that a new Task asks something, its line opens the Task. */
const pick = (page: Page, ref: string) => page.locator(`[data-board-overview] [data-desk-section="requests"] [data-task-card="${ref}"]`).click();
/** Everything on the page that answers or decides at once. */
const senders = (page: Page) => page.locator("[data-waiting-option], [data-send-decision], [data-request-option]");

describeWeb("The request chosen in Overview (T-1711)", () => {
  for (const [name, size] of [["desktop", DESKTOP], ["phone", PHONE]] as const) {
    it(`is the one shown and answered, however old the waiting list is (${name})`, { timeout: 90_000 }, async ({
      web: { api, browser, server, signIn, workspace: { agent, owner } },
    }) => {
      const { ask, now, cancelAll } = asker(api, agent, owner);
      // Waits the whole time. Before T-1711 it took the place of the one chosen, with its buttons.
      const other = await ask("answer", "Build the other release");
      const context = await browser.newContext({ serviceWorkers: "block", ...size });
      let held: PromiseWithResolvers<void> | undefined;
      let older = false;
      try {
        const page = await context.newPage();
        const waiting = "**/api/tasks?waiting_for=me*";
        await page.route(waiting, async (route) => {
          await held?.promise;
          if (older) await route.fulfill({ json: { tasks: [other], truncated: false } });
          else await route.continue();
        });
        await signIn(page);
        await page.goto(`${server.url}/#/board`);
        for (const [when, kind] of ROUNDS[name]) {
          const label = `${kind}, ${when}`;
          await overview(page).click();
          await page.getByRole("button", { name: "Decisions 1", exact: true }).waitFor();
          older = when === "older list";
          const chosen = await ask(kind, `Ship the ${when} (${kind})`);
          if (when === "first load") {
            held = Promise.withResolvers<void>();
            await page.reload({ waitUntil: "commit" });
          }
          if (when === "list refreshed") await page.getByRole("button", { name: "Decisions 2", exact: true }).waitFor();
          await pick(page, chosen.ref);
          const send = requests(page).locator(`[data-decision="${chosen.ref}"]`).getByRole("button", { name: SEND[kind] });
          await send.waitFor();
          expect(await senders(page).count(), label).toBe(2);
          // Answer one before the list arrives and the other after.
          if (kind === "answer" && when !== "list refreshed") {
            held?.resolve();
            older = false;
            // The older list is read again once something changes.
            if (when === "older list") await api("PATCH", `/api/tasks/${other.ref}`, { title: "Build the other release next" });
            await page.getByRole("button", { name: "Decisions 2", exact: true }).waitFor();
            expect(await opened(page), label).toBe(chosen.ref);
          }
          await send.click();
          // The next one comes by itself after a reply.
          await requests(page).locator(`[data-decision="${other.ref}"]`).waitFor();
          held?.resolve();
          held = undefined;
          expect((await now(chosen.ref)).status, label).toBe("in_progress");
          expect(await now(other.ref), label).toMatchObject({ status: "waiting", waiting_event_id: other.waiting_event_id });
        }
      } finally {
        held?.resolve();
        await context.close();
        await cancelAll();
      }
    });

    it(`is the message approval decided, and says so when that one was decided elsewhere (${name})`, { timeout: 60_000 }, async ({
      web: { api, browser, database, server, signIn, workspace },
    }) => {
      const admins = await database.db.transaction(async (tx) => {
        const make = () => createActor(tx, "agent", { role: "admin", defaultRunnerId: workspace.runnerId, runtime: "claude" });
        return [await make(), await make(), await make()] as const;
      });
      let made = 0;
      const ask = async (token: string) => (await api<AskOwnerResponse>("POST", `/api/conversations/${encodeURIComponent(`@${workspace.owner.handle}`)}/requests`, {
        action: { kind: "create_agent", handle: `helper-${name}-${++made}`, runtime: "claude", runner: `laptop-${workspace.owner.handle}` },
        reason: "Review the release.",
      }, token)).message.id;
      const other = await ask(admins[0].token);
      const chosen = await ask(admins[1].token);
      const open = async () => ((await api<InboxResponse>("GET", "/api/inbox")).requests ?? []).map(({ message }) => message.id);
      const context = await browser.newContext({ serviceWorkers: "block", ...size });
      const held = Promise.withResolvers<void>();
      try {
        const page = await context.newPage();
        await signIn(page);
        await page.goto(`${server.url}/#/board`);
        const line = (id: string) => page.locator(`[data-board-overview] [data-waiting-request="${id}"] .overview-subject a`);
        await line(other).waitFor();
        await line(chosen).click();
        const shown = (id: string) => requests(page).locator(`[data-decision="${id}"]`);
        await shown(chosen).locator('[data-request-option="declined"]').waitFor();

        // Decided from another window. Neither the other request nor a new one takes its place.
        await api("POST", `/api/messages/${chosen}/decline`, {});
        await shown(chosen).locator("[data-request-left]").waitFor();
        const newer = await ask(admins[2].token);
        await page.getByRole("button", { name: "Decisions 2", exact: true }).waitFor();
        expect(await opened(page)).toBe(chosen);
        expect(await senders(page).count()).toBe(0);
        await overview(page).click();

        // The reply goes to the one chosen, and while it is on its way nothing else can be answered.
        await page.route(`**/api/messages/${newer}/decline`, async (route) => {
          await held.promise;
          await route.continue();
        });
        await line(newer).click();
        await shown(newer).locator('[data-request-option="declined"]').click();
        await shown(newer).locator('[data-request-option="declined"]:disabled').waitFor();
        expect(await opened(page)).toBe(newer);
        held.resolve();
        await shown(other).waitFor();
        expect(await open()).toEqual([other]);
      } finally {
        held.resolve();
        await context.close();
        for (const id of await open()) await api("POST", `/api/messages/${id}/decline`, {});
      }
    });
  }

  it("keeps its place when it is withdrawn or asked anew, until the reader goes on", { timeout: 60_000 }, async ({
    web: { api, browser, server, signIn, workspace: { agent, owner } },
  }) => {
    const { ask, again, now, cancelAll } = asker(api, agent, owner);
    const next = await ask("approval", "Ship the next one");
    const chosen = await ask("answer", "Test the chosen one");
    const first = await ask("approval", "Build the first one");
    const context = await browser.newContext({ serviceWorkers: "block", ...PHONE });
    try {
      const page = await context.newPage();
      await signIn(page);
      await page.goto(`${server.url}/#/board`);
      await pick(page, chosen.ref);
      const decision = requests(page).locator(`[data-decision="${chosen.ref}"]`);
      await decision.getByRole("button", { name: SEND.answer }).waitFor();

      await again(chosen.ref, "answer", "Test it on the phone instead?");
      await decision.getByText("Asked again").waitFor();
      expect(await decision.locator(".decision-note").innerText()).toBe("Test it on the phone instead?");

      await api("PATCH", `/api/tasks/${chosen.ref}`, { status: "in_progress" }, agent.token);
      const notice = decision.locator("[data-request-left]");
      await notice.getByText("This request no longer waits on you.").waitFor();
      await page.getByRole("button", { name: "Decisions 2", exact: true }).waitFor();
      expect(await opened(page)).toBe(chosen.ref);
      expect(await senders(page).count()).toBe(0);
      await notice.getByRole("button", { name: "Go to the next request" }).click();
      await requests(page).locator(`[data-decision="${next.ref}"]`).getByRole("button", { name: SEND.approval }).waitFor();

      // One whose turn only came still gives way to the next: here the first, as it was the last in the queue.
      await api("PATCH", `/api/tasks/${next.ref}`, { status: "in_progress" }, agent.token);
      await requests(page).locator(`[data-decision="${first.ref}"]`).waitFor();
      expect((await now(first.ref)).status).toBe("waiting");

      // Later is the reader's own doing, so it goes on by itself. Brought back and chosen anew, it holds its place again.
      await overview(page).click();
      const { waiting_event_id } = await again(next.ref, "approval", "Ship it now?");
      await pick(page, next.ref);
      await page.getByRole("button", { name: `Later: put off ${next.ref}` }).click();
      await page.getByRole("menuitem", { name: "1 hour" }).click();
      await requests(page).locator(`[data-decision="${first.ref}"]`).waitFor();
      await overview(page).click();
      await page.getByRole("button", { name: `Bring back ${next.ref} now` }).click();
      await page.locator(`[data-desk-section="requests"] [data-task-card="${next.ref}"]`).click();
      await requests(page).locator(`[data-decision="${next.ref}"]`).getByRole("button", { name: SEND.approval }).waitFor();
      expect((await now(next.ref)).waiting_event_id).toBe(waiting_event_id);
      await api("PATCH", `/api/tasks/${next.ref}`, { status: "in_progress" }, agent.token);
      await requests(page).locator(`[data-decision="${next.ref}"] [data-request-left]`).waitFor();
      // It was the last one, so the one before it is all there is to go to.
      await page.keyboard.press("k");
      await requests(page).locator(`[data-decision="${first.ref}"]`).waitFor();
    } finally {
      await context.close();
      await cancelAll();
    }
  });

  it("stays when its Task changes hands, and goes once the reader filters it out", { timeout: 60_000 }, async ({
    web: { api, browser, database, server, signIn, workspace: { agent, owner, runnerId } },
  }) => {
    const { ask, now, cancelAll } = asker(api, agent, owner);
    const taker = await database.db.transaction((tx) => createActor(tx, "agent", { defaultRunnerId: runnerId, runtime: "claude" }));
    const other = await ask("approval", "Build the other release");
    // A question: a request for approval ends when its Task changes hands.
    const chosen = await ask("answer", "Ship the chosen release");
    const context = await browser.newContext({ serviceWorkers: "block", ...DESKTOP });
    try {
      const page = await context.newPage();
      const filter = async (option: string | RegExp) => {
        await page.getByRole("combobox", { name: "Filter Tasks by assignee" }).click();
        await page.getByRole("option", { name: option }).click();
      };
      await signIn(page);
      await page.goto(`${server.url}/#/board`);
      await filter(new RegExp(`^@${agent.handle}`));
      await pick(page, chosen.ref);
      const send = requests(page).locator(`[data-decision="${chosen.ref}"]`).getByRole("button", { name: SEND.answer });
      await send.waitFor();

      await api("PATCH", `/api/tasks/${chosen.ref}`, { assignee: taker.handle });
      await api("PATCH", `/api/tasks/${other.ref}`, { title: "Build the other release next" });
      // The list that brings the new title also has the chosen one in its new hands.
      await requests(page).getByText("Build the other release next").waitFor();
      expect(await opened(page)).toBe(chosen.ref);
      expect(await now(chosen.ref)).toMatchObject({ assignee: taker.handle, status: "waiting" });

      await filter("All assignees");
      await send.waitFor();
      await filter(new RegExp(`^@${agent.handle}`));
      await requests(page).locator(`[data-decision="${other.ref}"]`).getByRole("button", { name: SEND.approval }).waitFor();
      expect(await requests(page).getByText("Ship the chosen release").count()).toBe(0);
    } finally {
      await context.close();
      await cancelAll();
    }
  });
});
