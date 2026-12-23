import { expect } from "vitest";

import { createActor, joinConversation } from "../packages/server/src/db/testing.ts";
import type { TaskResponse } from "../packages/shared/src/protocol/index.ts";
import { describeWeb, webTest as it } from "./web/harness.ts";

// CI runs a failed test once more, on the same database. So each attempt has names of its own, all of one length, as the
// layout is what they are for.
let attempts = 0;
const attempt = () => String(++attempts).padStart(2, "0");
/** What the first test asked: an attempt closes what the one before it left, as it counts and measures its own seven. */
const asked: string[] = [];

describeWeb("Desktop Board requests (T-1096)", () => {
  it("keeps the full question beside one-click answers and separates a Later answer from the reminder", { timeout: 60_000 }, async ({
    web: { api, browser, server, signIn, workspace: { agent, owner } },
  }) => {
    const lead = "When should we switch to the new export format?";
    const explanation = "We have checked the sample output and can switch today or wait for the next scheduled run. The switch affects all reports.";
    const note = `${lead} ${explanation}`;
    for (const ref of asked.splice(0)) await api("PATCH", `/api/tasks/${ref}`, { status: "canceled" });
    for (let i = 1; i <= 7; i++) {
      const { task } = await api<TaskResponse>("POST", "/api/tasks", { title: `Choose the export date for group ${i}`, assignee: agent.handle });
      asked.push(task.ref);
      await api("PATCH", `/api/tasks/${task.ref}`, { status: "in_progress" }, agent.token);
      await api("PATCH", `/api/tasks/${task.ref}`, {
        status: "waiting", waiting_on: "answer", waiting_for: owner.handle, waiting_note: note,
        waiting_options: [{ text: "Today" }, { text: "Later" }],
      }, agent.token);
    }

    const context = await browser.newContext({ serviceWorkers: "block", viewport: { width: 1475, height: 803 } });
    try {
      const page = await context.newPage();
      await signIn(page);
      await page.goto(`${server.url}/#/board`, { waitUntil: "networkidle" });
      const requests = page.locator('[data-desk-section="requests"]');
      const rows = requests.getByRole("listitem");
      await rows.nth(6).waitFor();
      expect(await requests.getByRole("heading").innerText()).toMatch(/Decisions\s*7/);
      const last = (await rows.last().boundingBox())!;
      expect(last.y + last.height).toBeLessThanOrEqual(803);

      expect(await requests.locator("[data-later-menu], a.overview-ref").count()).toBe(0);
      const row = rows.nth(2);
      const ref = await row.locator("[data-task-card]").getAttribute("data-task-card");
      expect(await row.locator(`[data-who="${agent.handle}"]`).count()).toBe(1);
      const prompt = (await row.locator(".overview-note").boundingBox())!;
      const title = (await row.locator("[data-task-card]").boundingBox())!;
      // One line, what is asked before the Task it is asked in (T-1536).
      expect(prompt.x + prompt.width).toBeLessThanOrEqual(title.x);
      expect(Math.abs(prompt.y + prompt.height / 2 - (title.y + title.height / 2))).toBeLessThan(4);
      expect(await row.locator(".overview-note").getAttribute("title")).toBe(note);
      const next = await rows.nth(3).locator("[data-task-card]").getAttribute("data-task-card");
      await row.locator("[data-task-card]").click();
      const current = page.locator(`[data-decision="${ref}"]`);
      const question = current.locator(".decision-note");
      expect(await question.textContent()).toBe(note);
      expect(await question.innerText()).toBe(`${lead}\n${explanation}`);
      expect(await question.evaluate((node) => node.scrollHeight <= node.clientHeight + 1)).toBe(true);
      const later = current.getByRole("button", { name: "Answer: Later" });
      const reminder = current.getByRole("button", { name: `Later: put off ${ref}` });
      await later.waitFor();
      expect(await current.getByText("Preset replies send immediately.").isVisible()).toBe(true);
      const first = (await current.getByRole("button", { name: "Answer: Today" }).boundingBox())!;
      const second = (await later.boundingBox())!;
      // Both choices share one row. The field for a written answer follows them.
      expect(first.y).toBe(second.y);
      expect(first.height).toBe(second.height);
      expect(first.x + first.width).toBeLessThanOrEqual(second.x);
      expect(second.y + second.height).toBeLessThanOrEqual((await current.getByRole("button", { name: "Other…" }).boundingBox())!.y);
      expect((await reminder.boundingBox())!.y).toBeLessThan((await question.boundingBox())!.y);
      // The question starts the answer column. Its choices follow directly below.
      const promptBox = (await question.boundingBox())!;
      expect(promptBox.y + promptBox.height).toBeLessThanOrEqual(first.y);
      expect(promptBox.x).toBe(first.x);
      await reminder.click();
      await page.getByRole("menuitem", { name: "1 hour" }).waitFor();
      await page.keyboard.press("Escape");
      await later.click();
      await page.locator(`[data-decision="${next}"]`).waitFor();
      expect(await page.getByRole("navigation", { name: "Decision queue" }).getByRole("button").count()).toBe(5);
      await page.getByRole("button", { name: "Overview", exact: true }).click();
      await expect.poll(() => rows.count()).toBe(6);
      const { task } = await api<TaskResponse>("GET", `/api/tasks/${ref}`);
      expect(task.status).toBe("in_progress");
    } finally {
      await context.close();
    }
  });

  it("keeps each request's title, Home, unread count and age apart at every width (T-1336)", { timeout: 90_000 }, async ({
    web: { api, browser, database, server, signIn, workspace },
  }) => {
    const { channelName, owner, runnerId } = workspace;
    // A long name, two Homes, so each line names its own, one of them long, and a reply on each, so each has an unread count.
    const nth = attempt();
    const planning = `harbour-release-plans-${nth}`;
    const agent = await database.db.transaction(async (tx) => {
      const made = await createActor(tx, "agent", { handle: `release-lead-${nth}`, defaultRunnerId: runnerId, runtime: "claude" });
      await joinConversation(tx, workspace.channelId, made.id);
      return made;
    });
    await api("POST", "/api/channels", { name: planning, private: false, members: [agent.handle] });
    const refs: string[] = [];
    for (const home of [`#${planning}`, `#${channelName}`]) {
      const { task } = await api<TaskResponse>("POST", "/api/tasks", { title: "Group the board by assignee or by status by default?", assignee: agent.handle, home });
      await api("PATCH", `/api/tasks/${task.ref}`, { status: "in_progress" }, agent.token);
      await api("PATCH", `/api/tasks/${task.ref}`, {
        status: "waiting", waiting_on: "answer", waiting_for: owner.handle, waiting_note: "Answer these about the default grouping, and the work starts today.",
        waiting_questions: ["Which grouping?", "Which order?", "Which colour?"].map((text) => ({ text, options: [{ text: "The first" }, { text: "The second" }] })),
      }, agent.token);
      await api("POST", `/api/conversations/${task.ref}/messages`, { content: "The questions are in the brief." }, agent.token);
      refs.push(task.ref);
    }
    // Something in another group, whose columns are the same ones.
    const { task: idle } = await api<TaskResponse>("POST", "/api/tasks", { title: "Write the release notes", assignee: owner.handle, home: `#${channelName}` });
    // One line from 46rem of overview on (T-1536): a laptop's, a small window's, and 736px, the narrowest. Below it, on a
    // window or a phone, three: what is asked, the Task, then who asks.
    const sizes = [
      { width: 1475, height: 803, tiers: 1 }, { width: 1224, height: 800, tiers: 1 }, { width: 1100, height: 800, tiers: 1, desk: 736 },
      { width: 1100, height: 800, tiers: 3, desk: 735 }, { width: 504, height: 800, tiers: 3 },
      { width: 390, height: 844, tiers: 3, isMobile: true, hasTouch: true },
    ];
    for (const { tiers, desk, ...size } of sizes) {
      const { width, height, ...touch } = size;
      const context = await browser.newContext({ serviceWorkers: "block", viewport: { width, height }, ...touch });
      try {
        const page = await context.newPage();
        await signIn(page);
        await page.goto(`${server.url}/#/board`, { waitUntil: "networkidle" });
        const requests = page.locator('[data-desk-section="requests"]');
        await requests.waitFor();
        // The desk is as light or dark as the text on it is made for.
        const lightness = () => page.locator("[data-board-desk]").evaluate((element) => {
          const [red = 0, green = 0, blue = 0] = (element.ownerDocument.defaultView!.getComputedStyle(element).backgroundColor.match(/[\d.]+/g) ?? []).map(Number);
          return (red + green + blue) / 3;
        });
        await page.emulateMedia({ colorScheme: "dark" });
        await expect.poll(lightness).toBeLessThan(80);
        await page.emulateMedia({ colorScheme: "light" });
        await expect.poll(lightness).toBeGreaterThan(200);
        if (desk !== undefined) {
          // The sidebar takes a share of the window, so the exact width is set on the desk itself.
          await page.locator("[data-board-overview]").evaluate((overview, wide) => { (overview.parentElement as unknown as { style: { width: string } }).style.width = `${wide}px`; }, desk);
          expect((await page.locator("[data-board-overview]").boundingBox())!.width).toBe(desk);
        }
        const lefts: number[][] = [];
        for (const ref of refs) {
          const row = requests.getByRole("listitem").filter({ has: page.locator(`[data-task-card="${ref}"]`) });
          await row.waitFor();
          const box = async (selector: string) => {
            const found = await row.locator(selector).first().boundingBox();
            if (found === null) throw new Error(`${selector} should show at ${width}px`);
            return found;
          };
          const line = await box(".overview-line");
          const cells = {
            question: await box(".overview-primary"), title: await box("[data-task-card]"), home: await box(".overview-home"), badge: await box(".overview-badge"),
            who: await box(".overview-who"), status: await box(".overview-status"), since: await box(".overview-since"),
          };
          const { question, title, who, status, home, since } = cells;
          const label = `${width}px: ${JSON.stringify(cells)}`;
          // What is asked can be read, or the title where it leads, and nothing is drawn over anything else or out of the line.
          expect((tiers === 1 ? question : title).width, label).toBeGreaterThanOrEqual(Math.min(160, line.width / 3));
          // What to do is never cut, however long the name and the Home are.
          expect(await row.locator(".overview-status").innerText()).toBe("Answer 3 questions");
          expect(await row.locator(".overview-status").evaluate((node) => node.scrollWidth <= node.clientWidth), label).toBe(true);
          const entries = Object.entries(cells);
          for (const [i, [a, first]] of entries.entries()) {
            expect(first.x + first.width, `${a} at ${label}`).toBeLessThanOrEqual(line.x + line.width + 0.5);
            for (const [b, second] of entries.slice(i + 1)) {
              const apart = first.x + first.width <= second.x + 0.5 || second.x + second.width <= first.x + 0.5
                || first.y + first.height <= second.y + 0.5 || second.y + second.height <= first.y + 0.5;
              expect(apart, `${a} and ${b} at ${label}`).toBe(true);
            }
          }
          if (tiers === 1) {
            expect(line.height, label).toBeLessThanOrEqual(36);
            lefts.push([who.x, question.x, status.x, home.x, since.x + since.width].map(Math.round));
          } else {
            // Where the column is narrow, the Task has a line of its own between the question and who asks.
            expect(question.y + question.height, label).toBeLessThanOrEqual(title.y + 0.5);
            expect(title.y + title.height <= who.y + 0.5, label).toBe(tiers === 3);
          }
        }
        if (tiers === 1) {
          // Every line starts its cells at the same places, in this group and in the next.
          expect(lefts[1]).toEqual(lefts[0]);
          const other = page.locator(".overview-line").filter({ has: page.locator(`[data-task-card="${idle.ref}"]`) });
          const x = async (cell: string) => Math.round((await other.locator(cell).boundingBox())!.x);
          expect([await x(".overview-who"), await x("[data-task-card]"), await x(".overview-status")]).toEqual(lefts[0]!.slice(0, 3));
          // A click on what is asked opens that request.
          await requests.locator("li").filter({ has: page.locator(`[data-task-card="${refs[0]}"]`) }).locator(".overview-primary").click();
          await page.locator(`[data-decision="${refs[0]}"]`).waitFor();
          await page.getByRole("button", { name: "Overview", exact: true }).click();
          // Decisions is a `requests` section too, so only the lines say that the overview is back.
          for (const ref of refs) await requests.locator(`[data-task-card="${ref}"]`).waitFor();
        }
        // The one that has waited longest, wherever it is in the list, opens from the title of what waits (T-1192).
        const listed = await requests.locator("[data-task-card]").evaluateAll((links) => links.map((link) => link.getAttribute("data-task-card") ?? ""));
        const waits = await Promise.all(listed.map(async (ref) => ({ ref, at: Date.parse((await api<TaskResponse>("GET", `/api/tasks/${ref}`)).task.waiting_since ?? "") })));
        const longest = waits.reduce((a, b) => (b.at < a.at ? b : a));
        const oldest = page.locator("[data-board-oldest]");
        expect(await oldest.innerText()).toMatch(new RegExp(`^Oldest .+ · ${longest.ref}$`));
        expect(await oldest.getAttribute("href")).toBe(`#/t/${longest.ref}`);
      } finally {
        await context.close();
      }
    }
  });

  it("keeps a long note and a long Home in Upcoming inside their line at every width (T-1536)", { timeout: 60_000 }, async ({
    web: { api, browser, server, signIn, workspace: { agent, channelName, owner } },
  }) => {
    const letters = `harbour-provider-mail-${attempt()}`;
    await api("POST", "/api/channels", { name: letters, private: false, members: [agent.handle] });
    const make = async (home: string, waiting: object) => {
      const { task } = await api<TaskResponse>("POST", "/api/tasks", { title: "Move payments to the new provider", assignee: agent.handle, home });
      await api("PATCH", `/api/tasks/${task.ref}`, { status: "in_progress" }, agent.token);
      await api("PATCH", `/api/tasks/${task.ref}`, { status: "waiting", ...waiting }, agent.token);
      return task.ref;
    };
    const note = "The provider sends its confirmation by letter, which takes two working days, and the account opens on the day after it is signed and sent back.";
    const refs = [
      await make(`#${letters}`, { waiting_on: "external", waiting_note: note }),
      await make(`#${channelName}`, { waiting_on: "external", waiting_note: note }),
      await make(`#${letters}`, { waiting_on: "answer", waiting_for: owner.handle, waiting_note: note }),
    ];
    const context = await browser.newContext({ serviceWorkers: "block", viewport: { width: 1280, height: 900 } });
    try {
      const page = await context.newPage();
      await signIn(page);
      await page.goto(`${server.url}/#/board`, { waitUntil: "networkidle" });
      // The last one is put off, so that its line has a countdown and a button.
      await page.locator(`[data-desk-section="requests"] [data-task-card="${refs[2]}"]`).click();
      await page.getByRole("button", { name: `Later: put off ${refs[2]}` }).click();
      await page.getByRole("menuitem", { name: "1 hour" }).click();
      // Leaving the page sooner could cut the request off.
      await page.locator(`[data-decision="${refs[2]}"]`).waitFor({ state: "detached" });
      await page.goto("about:blank");
      await page.goto(`${server.url}/#/board`, { waitUntil: "networkidle" });
      const upcoming = page.locator('[data-desk-section="upcoming"]');
      for (const ref of refs) await upcoming.locator(`[data-task-card="${ref}"]`).waitFor();

      // Phones, by their window; then the desk itself, on both sides of each width at which its layout changes.
      const widths = [{ window: 320 }, { window: 375 }, ...[479, 480, 490, 735, 736, 900].map((desk) => ({ window: 1280, desk }))];
      for (const { window, desk } of widths as { window: number; desk?: number }[]) {
        await page.setViewportSize({ width: window, height: 900 });
        await page.locator("[data-board-overview]").evaluate((overview, wide) => {
          (overview.parentElement as unknown as { style: { width: string } }).style.width = wide === undefined ? "" : `${wide}px`;
        }, desk);
        const label = desk === undefined ? `a window of ${window}px` : `a desk of ${desk}px`;
        expect(await page.locator("[data-board-desk]").evaluate((element) => element.scrollWidth <= element.clientWidth), label).toBe(true);
        for (const ref of refs) {
          const line = upcoming.locator(".overview-line").filter({ has: page.locator(`[data-task-card="${ref}"]`) });
          const box = async (selector: string) => (await line.locator(selector).boundingBox())!;
          const [all, title, status, words] = [(await line.boundingBox())!, await box("[data-task-card]"), await box(".overview-status"), await box(".overview-note")];
          for (const cell of [title, status, words, await box(".overview-home"), await box(".overview-who")]) {
            expect(cell.x + cell.width, `${ref} in ${label}`).toBeLessThanOrEqual(all.x + all.width + 0.5);
            expect(cell.y + cell.height, `${ref} in ${label}`).toBeLessThanOrEqual(all.y + all.height + 0.5);
          }
          // When it comes back is whole, but for the empty edge of its button on the narrowest phone; it stands above the
          // title, or after it where a Task is one line.
          expect(await line.locator(".overview-status").evaluate((cell) => cell.scrollWidth <= cell.clientWidth && cell.scrollHeight <= cell.clientHeight + 6), `${ref} in ${label}`).toBe(true);
          if (desk !== undefined && desk >= 736) expect(status.x, `${ref} in ${label}`).toBeGreaterThanOrEqual(title.x + title.width);
          else expect(status.y + status.height, `${ref} in ${label}`).toBeLessThanOrEqual(title.y + 0.5);
          // The note is cut with an ellipsis rather than let out.
          expect(await line.locator(".overview-note").evaluate((cell) => cell.ownerDocument.defaultView!.getComputedStyle(cell).textOverflow)).toBe("ellipsis");
        }
      }
      // A click on the button there is not taken by the line's own link.
      await page.locator("[data-board-overview]").evaluate((overview) => { (overview.parentElement as unknown as { style: { width: string } }).style.width = "490px"; });
      await upcoming.getByRole("button", { name: `Bring back ${refs[2]} now` }).click();
      await page.locator(`[data-desk-section="requests"] [data-task-card="${refs[2]}"]`).waitFor();
    } finally {
      await context.close();
    }
  });
});
