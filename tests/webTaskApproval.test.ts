import { expect } from "vitest";

import type { TaskResponse } from "../packages/shared/src/protocol/index.ts";
import { describeWeb, webTest as it, type WebApi } from "./web/harness.ts";

async function ask(api: WebApi, agent: { handle: string; token: string }, preset = false) {
  const { task } = await api<TaskResponse>("POST", "/api/tasks", { title: "Prepare the release", assignee: agent.handle });
  await api("PATCH", `/api/tasks/${task.ref}`, { status: "in_progress" }, agent.token);
  return (await api<TaskResponse>("PATCH", `/api/tasks/${task.ref}`, {
    status: "waiting", waiting_on: "approval", waiting_note: "Can I ship this release?",
    ...(preset ? { waiting_options: [{ text: "Ship", decision: "approved" }, { text: "Hold", decision: "declined" }] } : {}),
  }, agent.token)).task;
}

describeWeb("Task approval (T-1375)", () => {
  for (const [input, preset] of [["click", false], ["tap", false], ["click", true]] as const) {
    it(`takes only the first ${input} across consecutive ${preset ? "preset" : "ordinary"} approvals`, { timeout: 45_000 }, async ({
      web: { api, browser, server, signIn, workspace: { agent } },
    }) => {
      const first = await ask(api, agent, preset);
      const next = await ask(api, agent, preset);
      const context = await browser.newContext({
        serviceWorkers: "block",
        ...(input === "tap" ? { isMobile: true, hasTouch: true, viewport: { width: 390, height: 844 } } : {}),
      });
      try {
        const page = await context.newPage();
        const approvals: string[] = [];
        page.on("request", (request) => {
          if (request.url().endsWith("/approve")) approvals.push(request.url());
        });
        await signIn(page);
        await page.goto(`${server.url}/#/board`);
        await page.locator(`[data-task-card="${first.ref}"]`).click();
        const approve = (ref: string) => page.locator(`[data-decision="${ref}"]`)
          .getByRole("button", { name: preset ? "Approve: Ship" : "Approve", exact: true });
        const button = approve(first.ref);
        await button.waitFor();
        if (preset) {
          // The words are the asker's. What they do is on the button too.
          const decline = page.locator(`[data-decision="${first.ref}"]`).getByRole("button", { name: "Decline: Hold", exact: true });
          expect((await button.innerText()).trim()).toBe("Approve: Ship");
          expect((await decline.innerText()).trim()).toBe("Decline: Hold");
          const fill = (el: typeof button) => el.evaluate((node) => node.ownerDocument.defaultView!.getComputedStyle(node).backgroundColor);
          expect(await fill(button)).not.toBe(await fill(decline));
        }
        // Replay a second click after the new card is live. Keep the gesture interval independent of CI load.
        await page.evaluate(`document.addEventListener("click", e => {
          window.lastPress = { clientX: e.clientX, clientY: e.clientY, at: e.timeStamp };
        }, { capture: true, once: true })`);
        const sent = page.waitForRequest(`**/api/tasks/${first.ref}/approve`);
        await button[input]();
        expect((await sent).postDataJSON()).toEqual({ waiting_event_id: first.waiting_event_id, ...(preset ? { note: "Ship" } : {}) });
        const after = approve(next.ref);
        await after.waitFor();
        expect(await page.evaluate("document.activeElement.tagName")).toBe("H2");
        expect(await page.evaluate(`(() => {
          const button = document.querySelector('[data-decision="${next.ref}"] [data-send-decision], [data-decision="${next.ref}"] [data-waiting-option="approved"]');
          const event = new MouseEvent("click", { bubbles: true, cancelable: true, detail: ${input === "tap" ? 1 : 2}, ...window.lastPress });
          Object.defineProperty(event, "timeStamp", { value: window.lastPress.at + 180 });
          return button.dispatchEvent(event);
        })()`)).toBe(false);
        await page.keyboard.press("Enter");
        expect((await api<TaskResponse>("GET", `/api/tasks/${next.ref}`)).task.status).toBe("waiting");
        expect(approvals).toHaveLength(1);
        const result = (await api<TaskResponse>("GET", `/api/tasks/${first.ref}`)).task;
        expect(result.decisions).toMatchObject([{ decision: "approved", note: preset ? "Ship" : null }]);

        await after.focus();
        await page.keyboard.down("Enter");
        await page.keyboard.down("Enter");
        await page.keyboard.up("Enter");
        await after.waitFor({ state: "detached" });
        expect(approvals).toHaveLength(2);
      } finally {
        await context.close();
        for (const { ref } of [first, next]) {
          await api("PATCH", `/api/tasks/${ref}`, { status: "in_progress" }, agent.token);
        }
      }
    });
  }

  it("stays on the same decision after a failed one-click approval until a retry succeeds", { timeout: 45_000 }, async ({
    web: { api, browser, server, signIn, workspace: { agent } },
  }) => {
    const first = await ask(api, agent);
    const next = await ask(api, agent);
    const path = `/api/tasks/${first.ref}`;
    const context = await browser.newContext({ serviceWorkers: "block" });
    try {
      const page = await context.newPage();
      await signIn(page);
      await page.goto(`${server.url}/#/board`);
      await page.locator(`[data-task-card="${first.ref}"]`).click();
      const button = page.locator(`[data-decision="${first.ref}"]`).getByRole("button", { name: "Approve", exact: true });
      await page.route(`**${path}/approve`, (route) => route.fulfill({ status: 503, json: { code: "UNAVAILABLE", message: "Try again." } }), { times: 1 });
      const failed = page.waitForResponse(`**${path}/approve`);
      await button.click();
      expect((await failed).status()).toBe(503);
      expect((await api<TaskResponse>("GET", path)).task.status).toBe("waiting");
      await button.click();
      await page.locator(`[data-decision="${next.ref}"]`).waitFor();
      expect((await api<TaskResponse>("GET", path)).task.decisions).toMatchObject([{ decision: "approved", note: null }]);
      expect((await api<TaskResponse>("GET", `/api/tasks/${next.ref}`)).task.status).toBe("waiting");
    } finally {
      await context.close();
      await api("PATCH", `/api/tasks/${next.ref}`, { status: "in_progress" }, agent.token);
    }
  });

  it("keeps a collapsed condition for review and retry, and returns focus to More after canceling a close", { timeout: 45_000 }, async ({
    web: { api, browser, server, signIn, workspace: { agent } },
  }) => {
    const task = await ask(api, agent);
    const path = `/api/tasks/${task.ref}`;
    const context = await browser.newContext({ serviceWorkers: "block" });
    try {
      const page = await context.newPage();
      await signIn(page);
      await page.goto(`${server.url}/#/t/${task.ref}`);
      const button = (name: string) => page.getByRole("button", { name, exact: true });
      const more = button(`More for ${task.ref}`);
      await more.waitFor();
      expect(await button("Resume").count()).toBe(0);
      expect(await button("Mark done").count()).toBe(0);
      await more.press("Enter");
      await page.getByRole("menuitem", { name: "Resume" }).waitFor();
      await page.getByRole("menuitem", { name: "Mark done" }).click();
      const conclusion = page.getByRole("textbox", { name: "Conclusion of the Task" });
      await conclusion.waitFor();
      await page.keyboard.press("Escape");
      await expect.poll(() => page.evaluate("document.activeElement.getAttribute('aria-label')")).toBe(`More for ${task.ref}`);

      const condition = "Wait for green checks.";
      await button("With note…").click();
      const note = page.getByRole("textbox", { name: "Note with the approval" });
      await note.fill(condition);
      await note.press("Escape");
      await button("Approve…").waitFor();
      expect(await button("Approve").count()).toBe(0);
      await button("Approve…").click();
      expect(await note.inputValue()).toBe(condition);
      expect((await api<TaskResponse>("GET", path)).task.status).toBe("waiting");
      await page.route(`**${path}/approve`, (route) => route.fulfill({ status: 503, json: { code: "UNAVAILABLE", message: "Try again." } }), { times: 1 });
      const failed = page.waitForResponse(`**${path}/approve`);
      await button("Approve").click();
      expect((await failed).status()).toBe(503);
      expect(await note.inputValue()).toBe(condition);
      await button("Approve").click();
      await note.waitFor({ state: "detached" });
      const result = (await api<TaskResponse>("GET", path)).task;
      expect(result.decisions).toMatchObject([{ decision: "approved", note: condition }]);
      await page.locator('[data-outcome="approved"]').getByText(condition, { exact: false }).waitFor();
    } finally {
      await context.close();
    }
  });

  it("refuses an in-flight click on an old request and leaves its replacement to the owner", { timeout: 45_000 }, async ({
    web: { api, browser, server, signIn, workspace: { agent } },
  }) => {
    const task = await ask(api, agent);
    const path = `/api/tasks/${task.ref}`;
    const context = await browser.newContext({ serviceWorkers: "block" });
    const release = Promise.withResolvers<void>();
    try {
      const page = await context.newPage();
      await signIn(page);
      await page.goto(`${server.url}/#/t/${task.ref}`);
      const card = page.locator(`[data-task-waiting="${task.ref}"]`);
      const approve = card.getByRole("button", { name: "Approve", exact: true });
      await page.route(`**${path}/approve`, async (route) => {
        await release.promise;
        await route.continue();
      });
      const sent = page.waitForRequest(`**${path}/approve`);
      const response = page.waitForResponse(`**${path}/approve`);
      await approve.press("Enter");
      expect((await sent).postDataJSON()).toEqual({ waiting_event_id: task.waiting_event_id });
      expect(await approve.isDisabled()).toBe(true);
      await api("PATCH", path, { status: "waiting", waiting_on: "approval", waiting_note: "Ship the other release?" }, agent.token);
      await card.getByText("Ship the other release?").waitFor();
      release.resolve();
      expect((await response).status()).toBe(409);
      await page.keyboard.press("Enter");
      await card.getByRole("button", { name: "Decline…" }).click();
      expect((await api<TaskResponse>("GET", path)).task.decisions).toEqual([]);
      await card.getByRole("textbox", { name: "Reason for declining" }).fill("Wrong version.");
      // What takes the place of another request sends nothing for 500 ms, and this is written faster than that.
      await page.waitForTimeout(600);
      await card.getByRole("button", { name: "Decline", exact: true }).click();
      await card.waitFor({ state: "detached" });
      expect((await api<TaskResponse>("GET", path)).task.decisions).toMatchObject([
        { decision: "declined", request: "Ship the other release?", note: "Wrong version." },
      ]);
    } finally {
      release.resolve();
      await context.close();
    }
  });

  it("protects a condition from a preset and can send the request back without deciding it", { timeout: 45_000 }, async ({
    web: { api, browser, server, signIn, workspace: { agent } },
  }) => {
    const task = await ask(api, agent, true);
    const path = `/api/tasks/${task.ref}`;
    const context = await browser.newContext({ serviceWorkers: "block" });
    try {
      const page = await context.newPage();
      await signIn(page);
      await page.goto(`${server.url}/#/t/${task.ref}`);
      const card = page.locator(`[data-task-waiting="${task.ref}"]`);
      const other = card.getByRole("button", { name: "Other…" });
      await other.click();
      const note = card.getByRole("textbox", { name: "Note with the decision" });
      await note.fill("Please check the tag first.");
      await note.press("Enter");
      await note.press("Escape");
      expect(await card.getByRole("button", { name: "Approve: Ship" }).isDisabled()).toBe(true);
      await other.click();
      expect(await note.inputValue()).toBe("Please check the tag first.");
      await card.getByRole("button", { name: "Send back for discussion" }).click();
      await card.waitFor({ state: "detached" });
      expect((await api<TaskResponse>("GET", path)).task).toMatchObject({ status: "in_progress", decisions: [] });
    } finally {
      await context.close();
    }
  });

  it("keeps a long phone request in the timeline until expanded and can return it for discussion", { timeout: 45_000 }, async ({
    web: { api, browser, server, signIn, workspace: { agent } },
  }) => {
    const task = await ask(api, agent);
    const path = `/api/tasks/${task.ref}`;
    const detail = "This release changes the tag and publishes both packages.";
    await api("PATCH", path, {
      status: "waiting", waiting_on: "approval", waiting_note: `May I publish the packages?\n\n${detail}`,
    }, agent.token);
    const context = await browser.newContext({ isMobile: true, hasTouch: true, viewport: { width: 375, height: 812 } });
    try {
      const page = await context.newPage();
      await signIn(page);
      await page.goto(`${server.url}/#/t/${task.ref}`);
      const card = page.locator(`[data-task-waiting="${task.ref}"]`);
      const copy = page.locator("li[data-conv-seq]").getByText(detail, { exact: false });
      await copy.waitFor();
      expect(await card.getByRole("button", { name: "Approve", exact: true }).count()).toBe(0);
      await card.getByRole("button", { name: "Decide…" }).tap();
      await copy.waitFor({ state: "detached" });
      await card.getByRole("button", { name: "Show less" }).tap();
      await copy.waitFor();
      await card.getByRole("button", { name: "Decide…" }).tap();
      await card.getByRole("button", { name: "Send back for discussion…" }).tap();
      await card.getByText("Sending this closes the request", { exact: false }).waitFor();
      const send = card.getByRole("button", { name: "Send back", exact: true });
      expect(await send.isDisabled()).toBe(true);
      const field = card.getByRole("textbox", { name: "What to discuss first" });
      await field.fill("Which packages?");
      await page.setViewportSize({ width: 375, height: 374 });
      await expect.poll(async () => {
        const [box, note, button] = await Promise.all([card.boundingBox(), field.boundingBox(), send.boundingBox()]);
        return !!box && !!note && !!button && note.y >= box.y && button.y + button.height <= box.y + box.height;
      }).toBe(true);
      // It has just moved.
      await page.waitForTimeout(600);
      await send.tap();
      await card.waitFor({ state: "detached" });
      await copy.waitFor();
      expect((await api<TaskResponse>("GET", path)).task).toMatchObject({ status: "in_progress", decisions: [] });
    } finally {
      await context.close();
    }
  });

  it("keeps the heading and the whole question above a note on a phone, and never cuts the question in half (T-1970)", { timeout: 45_000 }, async ({
    web: { api, browser, server, signIn, workspace: { agent } },
  }) => {
    const { ref } = await ask(api, agent);
    const context = await browser.newContext({ isMobile: true, hasTouch: true, viewport: { width: 375, height: 812 }, serviceWorkers: "block" });
    try {
      const page = await context.newPage();
      await signIn(page);
      await page.goto(`${server.url}/#/t/${ref}`);
      const card = page.locator(`[data-task-waiting="${ref}"]`);
      /** Whether the heading, the field and the button can be tapped at both their edges, and how much of the question shows. */
      const seen = () => page.evaluate(`(() => {
        const card = document.querySelector('[data-task-waiting="${ref}"]');
        const less = [...card.querySelectorAll("button")].find((each) => each.textContent === "Show less");
        const shows = (each, inset) => {
          const { left, top, bottom } = each.getBoundingClientRect();
          return [top + inset, bottom - inset].map((y) => each.contains(document.elementFromPoint(left + 12, y)));
        };
        const question = shows(card.querySelector(".ask-note b"), 6);
        return {
          usable: [card.querySelector("textarea"), card.querySelector("[data-send-decision]")].every((each) => shows(each, 2).every(Boolean)),
          heading: shows(less, 2).every(Boolean),
          question: question.every(Boolean) ? "whole" : question.some(Boolean) ? "cut" : "out",
        };
      })()`);
      // Just too long for the card, and far too long.
      for (const points of [7, 12]) {
        await page.setViewportSize({ width: 375, height: 812 });
        const start = `Release ${points}: may I merge this and deploy it to production?`;
        await api("PATCH", `/api/tasks/${ref}`, {
          status: "waiting", waiting_on: "approval",
          waiting_note: [start, "", ...Array(points).fill("- One of the changes in this release, with what it does.")].join("\n"),
        }, agent.token);
        await card.getByText(start).waitFor();
        await card.getByRole("button", { name: "Decide…" }).tap();
        // Playwright's own tap may first scroll to the end of the card, which a finger does not.
        await card.getByRole("button", { name: "With note…" }).dispatchEvent("click");
        await expect.poll(seen).toEqual({ usable: true, heading: true, question: "whole" });
        // Over the keyboard there is no room for all of it, and after it there is again.
        await page.setViewportSize({ width: 375, height: 374 });
        await expect.poll(seen).toEqual({ usable: true, heading: false, question: "out" });
        await page.setViewportSize({ width: 375, height: 812 });
        await expect.poll(seen).toEqual({ usable: true, heading: true, question: "whole" });
        // Folded with a note begun, and unfolded.
        await card.locator("textarea").fill("After lunch");
        await card.getByRole("button", { name: "Show less" }).tap();
        await card.locator("textarea").waitFor({ state: "detached" });
        await card.getByRole("button", { name: "Decide…" }).dispatchEvent("click");
        await expect.poll(seen).toEqual({ usable: true, heading: true, question: "whole" });
        // Opened again over a question scrolled halfway out, it brings that back.
        await card.locator("textarea").fill("");
        await card.getByRole("button", { name: "Not yet" }).tap();
        await card.evaluate((each) => { each.scrollTop = 30; each.dispatchEvent(new Event("scroll")); });
        await card.getByRole("button", { name: "With note…" }).dispatchEvent("click");
        await expect.poll(seen).toEqual({ usable: true, heading: true, question: "whole" });
        await card.getByRole("button", { name: "Not yet" }).tap();
      }
    } finally {
      await context.close();
      await api("PATCH", `/api/tasks/${ref}`, { status: "in_progress" }, agent.token);
    }
  });

  for (const phone of [false, true]) {
    it(`shows all it approves before one ${phone ? "tap" : "click"} approves it, and the same on record`, { timeout: 45_000 }, async ({
      web: { api, browser, server, signIn, workspace: { agent } },
    }) => {
      const task = await ask(api, agent);
      const path = `/api/tasks/${task.ref}`;
      const note = [
        "May I merge [PR #12](https://github.com/example/repo/pull/13)? Approve and I merge it.",
        "",
        ...Array.from({ length: 12 }, (_, at) => `- Change ${at + 1} of this release, with what it does.`),
        "",
        "Read [the plan](https://example.com/plan#drop) first.",
        "",
        "[//]: # (and drop the old table)",
      ].join("\n");
      await api("PATCH", path, { status: "waiting", waiting_on: "approval", waiting_note: note }, agent.token);
      const context = await browser.newContext(phone ? { isMobile: true, hasTouch: true, viewport: { width: 375, height: 812 } } : {});
      try {
        const page = await context.newPage();
        await signIn(page);
        await page.goto(`${server.url}/#/t/${task.ref}`);
        const card = page.locator(`[data-task-waiting="${task.ref}"]`);
        const approve = card.getByRole("button", { name: "Approve", exact: true });
        const written = card.locator("[data-as-written]");
        // Too long for the Task's messages, it opens folded, and nothing decides it before all of it is open.
        const open = card.getByRole("button", { name: "Decide…" });
        await open.waitFor();
        expect(await approve.count()).toBe(0);
        await open[phone ? "tap" : "click"]();
        await approve.waitFor();
        const words = async (from: typeof written) => (await from.innerText()).split("\n").map((line) => line.trim()).filter(Boolean);
        const shown = await words(written);
        expect(shown.slice(-2)).toEqual(["Read the plan (https://example.com/plan#drop) first.", "[//]: # (and drop the old table)"]);
        expect(shown[0]).toContain("PR #12 (example/repo#13)");
        expect(await written.getByRole("link").evaluateAll((links) => links.map((link) => link.getAttribute("href"))))
          .toEqual(["https://github.com/example/repo/pull/13", "https://example.com/plan#drop"]);
        // A press right after the one that opened it sends nothing.
        await page.waitForTimeout(600);
        await approve[phone ? "tap" : "click"]();
        await card.waitFor({ state: "detached" });
        expect((await api<TaskResponse>("GET", path)).task.decisions).toMatchObject([{ decision: "approved", note: null, request: note }]);
        const record = page.locator("li[data-conv-seq]").filter({ has: page.locator('[data-outcome="approved"]') }).locator("[data-as-written]").first();
        await record.waitFor();
        expect((await words(record)).join(" ")).toBe(shown.join(" "));
      } finally {
        await context.close();
      }
    });
  }

  it("says what a preset does where its words say the opposite", { timeout: 45_000 }, async ({
    web: { api, browser, server, signIn, workspace: { agent } },
  }) => {
    const task = await ask(api, agent);
    await api("PATCH", `/api/tasks/${task.ref}`, {
      status: "waiting", waiting_on: "approval", waiting_note: "Ship it?", waiting_options: [{ text: "Not now", decision: "approved" }, { text: "Ship", decision: "declined" }],
    }, agent.token);
    const context = await browser.newContext({ isMobile: true, hasTouch: true, viewport: { width: 375, height: 812 } });
    try {
      const page = await context.newPage();
      await signIn(page);
      await page.goto(`${server.url}/#/t/${task.ref}`);
      const card = page.locator(`[data-task-waiting="${task.ref}"]`);
      await card.locator("[data-waiting-option]").first().waitFor();
      expect((await card.locator("[data-waiting-option]").allInnerTexts()).map((text) => text.trim())).toEqual(["Approve: Not now", "Decline: Ship"]);
    } finally {
      await context.close();
      await api("PATCH", `/api/tasks/${task.ref}`, { status: "in_progress" }, agent.token);
    }
  });

  it("shows a request whole where it fits, and past that folds it, and scrolls only its text once opened (T-1707, T-2051)", { timeout: 45_000 }, async ({
    web: { api, browser, server, signIn, workspace: { agent, channelName } },
  }) => {
    const point = "- **Why now:** the limit runs out tomorrow, and from then on every check fails until the month ends.";
    const long = async (points: number) => {
      const { ref } = await ask(api, agent);
      await api("PATCH", `/api/tasks/${ref}`, {
        status: "waiting", waiting_on: "approval",
        waiting_note: ["May I raise the limit for this month? Approve and I change it right away.", "", ...Array(points).fill(point)].join("\n"),
        waiting_options: [{ text: "Raise it", decision: "approved" }, { text: "Keep it", decision: "declined" }],
      }, agent.token);
      return ref;
    };
    const [fits, tooLong] = [await long(4), await long(16)];
    const context = await browser.newContext({ serviceWorkers: "block", viewport: { width: 1440, height: 833 } });
    try {
      const page = await context.newPage();
      await signIn(page);
      // The Task's own page, and the pane beside a channel.
      for (const [ref, scrolls, route] of [
        [fits, false, `#/t/${fits}`], [tooLong, true, `#/t/${tooLong}`],
        [fits, false, `#/c/${channelName}?task=${fits}`], [tooLong, true, `#/c/${channelName}?task=${tooLong}`],
      ] as const) {
        await page.goto(`${server.url}/${route}`);
        const card = page.locator(`[data-task-waiting="${ref}"]`).last();
        const messages = async () => (await page.locator("[data-message-scroller]").last().boundingBox())!.height;
        if (scrolls) {
          await card.getByRole("button", { name: "Decide…" }).waitFor();
          expect(await card.locator("[data-waiting-option]").count()).toBe(0);
          expect(await messages()).toBeGreaterThan(300);
          await card.getByRole("button", { name: "Decide…" }).click();
        }
        await card.getByRole("button", { name: "Approve: Raise it" }).waitFor();
        const seen = () => page.evaluate(`(() => {
          const card = [...document.querySelectorAll('[data-task-waiting="${ref}"]')].at(-1);
          const around = [card.closest("[data-task-overview]") ?? card, card, ...card.querySelectorAll("*")];
          return {
            scrolls: around.some((each) => /auto|scroll/.test(getComputedStyle(each).overflowY) && each.scrollHeight > each.clientHeight + 1),
            tappable: [...card.querySelectorAll("[data-waiting-option]")].map((button) => {
              const { left, width, top, bottom } = button.getBoundingClientRect();
              return [top + 2, bottom - 2].every((y) => button.contains(document.elementFromPoint(left + width / 2, y)));
            }),
          };
        })()`);
        await expect.poll(seen).toEqual({ scrolls, tappable: [true, true] });
        expect(await messages()).toBeGreaterThanOrEqual(90);
      }
    } finally {
      await context.close();
    }
  });
});
