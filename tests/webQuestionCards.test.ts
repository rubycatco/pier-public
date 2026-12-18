import { expect } from "vitest";

import type { ReadMessagesResponse, TaskResponse } from "../packages/shared/src/protocol/index.ts";
import { describeWeb, webTest as it } from "./web/harness.ts";
import { buildSolidPng } from "./web/png.ts";

describeWeb("a card of several questions (T-473)", () => {
  it("is answered on a phone with taps and own words, points out what is left, and comes back as one numbered answer", { timeout: 60_000 }, async ({ web }) => {
    const { api, browser, server, signIn, workspace } = web;
    const { owner, agent } = workspace;
    const made = await api<TaskResponse>("POST", "/api/tasks", { title: "Ship question cards", assignee: agent.handle });
    const ref = made.task.ref;
    await api("PATCH", `/api/tasks/${ref}`, { status: "in_progress" }, agent.token);
    await api(
      "PATCH",
      `/api/tasks/${ref}`,
      {
        status: "waiting",
        waiting_on: "answer",
        waiting_for: owner.handle,
        waiting_note: "Three questions before I merge PR #312",
        waiting_questions: [
          { text: "Merge PR #312 now?", options: [{ text: "Merge now" }, { text: "After screenshots", detail: "About 20 minutes more" }] },
          { text: "Which docs change?", multi: true, options: [{ text: "pier manual" }, { text: "D-2" }, { text: "README" }] },
          { text: "Deploy after merging?", detail: "**Release notes**", options: [{ text: "Deploy now" }, { text: "Not yet" }] },
        ],
      },
      agent.token,
    );

    const context = await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
    try {
      const page = await context.newPage();
      await signIn(page);
      await page.goto(`${server.url}/#/t/${ref}`, { waitUntil: "networkidle" });
      // The card opens folded above the Task's messages, which keep the screen (T-711); its button opens it, and the
      // messages keep room beside it.
      const banner = page.locator(`[data-task-waiting="${ref}"]`);
      const listHeight = async () => (await page.locator("[data-message-scroller]").boundingBox())?.height ?? 0;
      await banner.getByRole("button", { name: "Answer 3 questions…" }).waitFor();
      expect(await banner.getAttribute("data-folded")).toBe("true");
      expect(await listHeight()).toBeGreaterThan(400);
      await banner.getByRole("button", { name: "Answer 3 questions…" }).tap();
      const card = page.locator(`[data-question-card="${ref}"]`).first();
      await card.waitFor();
      expect(await listHeight()).toBeGreaterThan(200);
      const question = (index: number) => card.locator(`[data-question-index="${index}"]`);

      await question(0).getByRole("radio", { name: /After screenshots/ }).tap();
      await question(1).getByRole("checkbox", { name: "README" }).tap();
      await question(1).getByRole("checkbox", { name: "pier manual" }).tap();
      await question(1).getByRole("checkbox", { name: "Other…" }).tap();
      await question(1).getByRole("textbox").fill('the "API" doc');
      expect(await card.innerText()).toContain("2 of 3 answered");

      // Sending with the third left out sends nothing, and says which.
      await card.getByRole("button", { name: "Send answers" }).tap();
      await question(2).getByText("Choose an option, or write your own.").waitFor();
      expect(await page.evaluate('document.activeElement.getAttribute("data-question-option")')).toBe("Deploy now");
      expect(await question(0).getAttribute("aria-invalid")).toBeNull();
      expect((await api<TaskResponse>("GET", `/api/tasks/${ref}`)).task.status).toBe("waiting");

      // What was chosen is kept across a reload, and the card opens again to show it.
      await page.reload({ waitUntil: "networkidle" });
      await card.waitFor();
      expect(await question(1).getByRole("checkbox", { name: "README" }).getAttribute("aria-checked")).toBe("true");
      await question(2).getByRole("radio", { name: "Not yet" }).tap();
      await card.getByRole("button", { name: "Send answers" }).tap();

      const answer = [
        '1. Merge PR #312 now? → "After screenshots"',
        '2. Which docs change? → "pier manual", "README"; other: "the \\"API\\" doc"',
        '3. Deploy after merging? → "Not yet"',
      ].join("\n");
      await expect.poll(async () => (await api<TaskResponse>("GET", `/api/tasks/${ref}`)).task.status).toBe("in_progress");
      // The stored event still has every quote and separator that an agent reads.
      const history = await api<ReadMessagesResponse>("GET", `/api/conversations/${ref}/messages`);
      expect(history.messages.at(-1)?.content).toBe(`answered: ${answer}; waiting → in progress`);
      const answered = page.locator("li[data-conv-seq]").filter({ has: page.locator("dl") }).last();
      await answered.waitFor();
      expect(await answered.locator("dt").allTextContents()).toEqual(["Merge PR #312 now?", "Which docs change?", "Deploy after merging?"]);
      expect(await answered.locator("dd [data-answer]").allTextContents()).toEqual(["After screenshots", "pier manual", "README", 'the "API" doc', "Not yet"]);
      expect(await answered.innerText()).not.toContain("Merge now");

      const request = page.getByRole("button", { name: `@${agent.handle} asked @${owner.handle} 3 questions` });
      expect(await request.getAttribute("aria-expanded")).toBe("false");
      const detail = page.getByText("About 20 minutes more", { exact: true });
      expect(await detail.count()).toBe(0);
      await request.tap();
      await detail.waitFor();
      expect(await request.getAttribute("aria-expanded")).toBe("true");
      await request.tap();
      await detail.waitFor({ state: "hidden" });
      expect(await page.locator(`[data-question-card="${ref}"]`).count()).toBe(0);
      expect(await page.evaluate("document.documentElement.scrollWidth")).toBe(390);
    } finally {
      await context.close();
    }
  });

  it("lets a phone reader inspect and fold Markdown without sending a one-tap answer", { timeout: 60_000 }, async ({ web }) => {
    const { api, browser, server, signIn, workspace: { owner, agent } } = web;
    const { task: { ref } } = await api<TaskResponse>("POST", "/api/tasks", { title: "Review the draft", assignee: agent.handle });
    await api("PATCH", `/api/tasks/${ref}`, { status: "in_progress" }, agent.token);
    const upload = await fetch(`${server.url}/api/attachments?to=${ref}&name=sample.png`, {
      method: "POST",
      headers: { authorization: `Bearer ${agent.token}`, "content-type": "image/png" },
      body: new Uint8Array(buildSolidPng(1200, 450)),
    });
    const { attachment } = await upload.json() as { attachment: { markdown: string } };
    const detail = [
      "**Draft**\n\n这段可以用吗？ <button>Fake answer</button>",
      "```text\n  A ---> " + "B".repeat(80) + "\n```",
      "| Version | Notes |\n| --- | --- |\n| 1 | " + "C".repeat(80) + " |",
      "```mermaid\nflowchart LR\nA --> B\n```",
      attachment.markdown,
    ].join("\n\n");
    await api("PATCH", `/api/tasks/${ref}`, {
      status: "waiting", waiting_on: "answer", waiting_for: owner.handle, waiting_note: "Check the draft.",
      waiting_questions: [{ text: "Use it?", detail, options: [{ text: "Yes" }, { text: "No" }] }],
    }, agent.token);

    const context = await browser.newContext({ viewport: { width: 375, height: 812 }, isMobile: true, hasTouch: true });
    try {
      const page = await context.newPage();
      await signIn(page);
      await page.goto(`${server.url}/#/t/${ref}`, { waitUntil: "networkidle" });
      await page.getByRole("button", { name: "Answer the question…" }).tap();
      const card = page.locator(`[data-question-card="${ref}"]`).first();
      await card.locator('.diagram-frame[data-drawn="true"]').waitFor();
      expect(await card.locator("strong").textContent()).toBe("Draft");
      expect(await card.getByRole("button", { name: "Fake answer" }).count()).toBe(0);
      expect(await card.locator("pre code").textContent()).toContain("  A ---> B");
      expect(await card.locator("table th").allTextContents()).toEqual(["Version", "Notes"]);
      expect(await page.evaluate(`(() => {
        const card = document.querySelector("[data-question-card]");
        return card.scrollWidth <= card.clientWidth && card.clientWidth <= innerWidth;
      })()`)).toBe(true);
      await card.locator('button[title="Preview sample.png"]').tap();
      const viewer = page.getByRole("dialog");
      await viewer.locator("[data-image-stage] img").waitFor();
      await viewer.getByRole("button", { name: "Close preview" }).tap();
      await card.getByRole("button", { name: "Hide details" }).tap();
      expect(await card.locator("table").count()).toBe(0);
      await card.getByRole("button", { name: "Show details" }).tap();
      await card.locator("table").waitFor();
      expect((await api<TaskResponse>("GET", `/api/tasks/${ref}`)).task.status).toBe("waiting");
      await card.getByRole("radio", { name: "Yes" }).tap();
      await expect.poll(async () => (await api<TaskResponse>("GET", `/api/tasks/${ref}`)).task.status).toBe("in_progress");
      const history = await api<ReadMessagesResponse>("GET", `/api/conversations/${ref}/messages`);
      expect(history.messages.at(-1)?.content).toBe('answered: 1. Use it? → "Yes"; waiting → in progress');
      await page.getByRole("button", { name: `@${agent.handle} asked @${owner.handle} 1 question` }).tap();
      await page.locator("li[data-conv-seq] table").waitFor();
    } finally {
      await context.close();
    }
  });

  it("answers one question with one tap, and opens the card from the Board", { timeout: 60_000 }, async ({ web }) => {
    const { api, browser, server, signIn, workspace } = web;
    const { owner, agent } = workspace;
    const ask = async (questions: unknown) => {
      const ref = (await api<TaskResponse>("POST", "/api/tasks", { title: "Pick one", assignee: agent.handle })).task.ref;
      await api("PATCH", `/api/tasks/${ref}`, { status: "in_progress" }, agent.token);
      await api(
        "PATCH",
        `/api/tasks/${ref}`,
        { status: "waiting", waiting_on: "answer", waiting_for: owner.handle, waiting_note: "Pick one", waiting_questions: questions },
        agent.token,
      );
      return ref;
    };
    const one = await ask([{ text: "Which port?", options: [{ text: "8080" }, { text: "3000" }] }]);
    const two = await ask([
      { text: "Which port?", options: [{ text: "8080" }, { text: "3000" }] },
      { text: "Which host?", options: [{ text: "mini" }, { text: "pro16" }] },
    ]);

    const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
    try {
      const page = await context.newPage();
      await signIn(page);
      await page.goto(`${server.url}/#/t/${one}`, { waitUntil: "networkidle" });
      const card = page.locator(`[data-question-card="${one}"]`).first();
      expect(await card.getByRole("button", { name: /^Send/ }).count()).toBe(0);
      await card.getByRole("radio", { name: "3000" }).click();
      await expect.poll(async () => (await api<TaskResponse>("GET", `/api/tasks/${one}`)).task.status).toBe("in_progress");

      // A ready answer to one question shows its detail before it is tapped, on the Task and on the Board.
      const deploy = (await api<TaskResponse>("POST", "/api/tasks", { title: "Deploy it", assignee: agent.handle })).task.ref;
      await api("PATCH", `/api/tasks/${deploy}`, { status: "in_progress" }, agent.token);
      await api(
        "PATCH",
        `/api/tasks/${deploy}`,
        {
          status: "waiting",
          waiting_on: "answer",
          waiting_for: owner.handle,
          waiting_note: "Deploy now?",
          waiting_options: [{ text: "Deploy now", detail: "Also restarts production" }, { text: "Not yet" }],
        },
        agent.token,
      );
      await page.goto(`${server.url}/#/t/${deploy}`, { waitUntil: "networkidle" });
      const detailed = page.getByRole("button", { name: "Answer: Deploy now (Also restarts production)" }).first();
      expect(await detailed.innerText()).toContain("Also restarts production");

      // Selecting the request opens the card directly on the Board.
      await page.goto(`${server.url}/#/board`, { waitUntil: "networkidle" });
      await page.locator(`[data-task-card="${two}"]`).click();
      const questions = page.locator(`[data-question-card="${two}"]`).first();
      await questions.waitFor();
      const port = questions.getByRole("radio", { name: "8080" });
      const otherPort = questions.getByRole("radio", { name: "3000" });
      expect((await port.boundingBox())!.y).toBeLessThan((await otherPort.boundingBox())!.y);
      await port.click();
      expect(await port.getAttribute("aria-checked")).toBe("true");
      expect(await page.getByText("Preset replies send immediately.").count()).toBe(0);
      expect(await questions.getByRole("button", { name: "Send answers" }).isVisible()).toBe(true);
      expect(await page.getByRole("textbox", { name: "Answer" }).count()).toBe(0);
    } finally {
      await context.close();
    }
  });

  it("folds a long phone request, even one shown whole with ready answers, and folds an open reply without losing it (T-711)", { timeout: 60_000 }, async ({ web }) => {
    const { api, browser, server, signIn, workspace: { owner, agent } } = web;
    const note = `Which release goes out first?\n\n${"The background, step by step, with what each choice costs. ".repeat(8)}`;
    const ask = async (options?: unknown) => {
      const { task } = await api<TaskResponse>("POST", "/api/tasks", { title: "Plan the release", assignee: agent.handle });
      await api("PATCH", `/api/tasks/${task.ref}`, { status: "in_progress" }, agent.token);
      await api("PATCH", `/api/tasks/${task.ref}`, {
        status: "waiting", waiting_on: "answer", waiting_for: owner.handle, waiting_note: note,
        ...(options === undefined ? {} : { waiting_options: options }),
      }, agent.token);
      return task.ref;
    };
    const withOptions = await ask([{ text: "Runner first" }, { text: "Server first" }]);
    const plain = await ask();

    const context = await browser.newContext({ viewport: { width: 375, height: 812 }, isMobile: true, hasTouch: true, serviceWorkers: "block" });
    try {
      const page = await context.newPage();
      await signIn(page);
      await page.goto(`${server.url}/#/t/${withOptions}`, { waitUntil: "networkidle" });
      const optionsBanner = page.locator(`[data-task-waiting="${withOptions}"]`);
      await optionsBanner.getByRole("button", { name: "Answer…" }).waitFor();
      expect(await optionsBanner.getAttribute("data-folded")).toBe("true");
      expect(await optionsBanner.locator("[data-waiting-option]").count()).toBe(0);
      await optionsBanner.getByRole("button", { name: "Answer…" }).tap();
      await optionsBanner.getByRole("button", { name: "Answer: Runner first" }).waitFor();

      await page.goto(`${server.url}/#/t/${plain}`, { waitUntil: "networkidle" });
      const banner = page.locator(`[data-task-waiting="${plain}"]`);
      await banner.getByRole("button", { name: "Answer…" }).tap();
      const box = banner.getByRole("textbox", { name: "Answer" });
      await box.fill("Runner first, then the server");
      await banner.getByRole("button", { name: "Show less" }).tap();
      expect(await banner.getAttribute("data-folded")).toBe("true");
      expect(await box.count()).toBe(0);
      await banner.getByRole("button", { name: "Answer…" }).tap();
      expect(await box.inputValue()).toBe("Runner first, then the server");
      expect((await api<TaskResponse>("GET", `/api/tasks/${plain}`)).task.status).toBe("waiting");
    } finally {
      await context.close();
    }
  });
});
