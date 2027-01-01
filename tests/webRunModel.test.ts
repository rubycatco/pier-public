/** Every line of a Task at work says which model works on it: what its Run was started with, not the agent's own (T-2546). */

import { expect } from "vitest";

import type { RunDto, RunsResponse, SendMessageResponse, TaskModelDto, TaskResponse } from "../packages/shared/src/protocol/index.ts";
import { describeWeb, webTest as it } from "./web/harness.ts";

const ASTRA = { runtime: "codex", name: "codex-gpt-6.3-astra-xhigh", effort: "xhigh" };
const FABLE = { runtime: "claude", name: "claude-fable-5.2-xhigh", effort: "xhigh" };
const OPUS = { runtime: "claude", name: "claude-opus-5.6-high", effort: "high" };

describeWeb("The model of the Run at work", () => {
  it("stands in Runs, under a message and on the Board, with words where there is room", { timeout: 60_000 }, async ({
    web: { api, browser, server, signIn, workspace },
  }) => {
    const channel = `#${workspace.channelName}`;
    const make = async (title: string) => {
      const { message } = await api<SendMessageResponse>("POST", `/api/conversations/${encodeURIComponent(channel)}/messages`, { content: title, force: true });
      const { task } = await api<TaskResponse>("POST", "/api/tasks", { title, assignee: workspace.agent.handle, from_message: { target: channel, seq: message.conv_seq } });
      await api("PATCH", `/api/tasks/${task.ref}`, { status: "in_progress" });
      return task;
    };
    // The same agent is at work on all of them, two with models of one runtime. An older server says nothing of a Run's model.
    const [codex, claude, fable, untold] = [await make("Load the page faster"), await make("Keep the order"), await make("Draw the empty page"), await make("Find the flaky test")];
    const now = new Date().toISOString();
    const run = (task: typeof codex, model?: TaskModelDto): RunDto => ({
      id: crypto.randomUUID(), agent_handle: workspace.agent.handle, runner_id: workspace.runnerId, runner_name: "harbour", runtime: "claude", for_task: true,
      status: "running", started_at: now, last_activity_at: now, side_question: { available: true }, activity: "Running command",
      last_said: { text: "The list is split in two requests now, and the first of them is what I measure next on a slow phone.", at: now },
      conversation: { id: task.workroom_conversation_id, kind: "task", name: null, target: task.ref }, ...(model && { model, runtime: model.runtime }),
    });
    const runs = [run(codex, ASTRA), run(claude, OPUS), run(fable, FABLE), run(untold)];
    const open = async (width: number) => {
      const context = await browser.newContext({ serviceWorkers: "block", viewport: { width, height: 900 }, ...(width < 640 && { isMobile: true, hasTouch: true }) });
      const page = await context.newPage();
      page.setDefaultTimeout(15_000);
      await page.route("**/api/runs", (route) => route.fulfill({ json: { runs, limits: [], queued: [] } satisfies RunsResponse }));
      await signIn(page);
      return { context, page };
    };
    type Page = Awaited<ReturnType<typeof open>>["page"];
    const rows = {
      // By the id of its Run: the text of a row also has the handle, and `@agent-1…` would pass for T-1.
      runs: (page: Page, ref: string) => page.locator(`[data-run-row="${runs.find((one) => one.conversation?.target === ref)!.id}"]`),
      channel: (page: Page, ref: string) => page.locator(`a[data-origin-task="${ref}"]`),
      board: (page: Page, ref: string) => page.locator(".overview-line").filter({ has: page.locator(`[data-task-card="${ref}"]`) }),
    };
    const hashes = { runs: "#/runs", channel: `#/c/${workspace.channelName}`, board: "#/board" };

    for (const width of [1440, 360, 320]) {
      const { context, page } = await open(width);
      try {
        for (const where of width === 320 ? (["channel", "board"] as const) : (["runs", "channel", "board"] as const)) {
          await page.goto(`${server.url}/${hashes[where]}`);
          const model = (ref: string) => rows[where](page, ref).locator("[data-model]");
          const said = `${where} at ${width}`;
          await model(codex.ref).waitFor();
          expect(await model(codex.ref).getAttribute("data-model"), said).toBe(ASTRA.name);
          expect(await model(claude.ref).getAttribute("data-model"), said).toBe(OPUS.name);
          expect(await model(claude.ref).textContent(), said).toBe("opus-5.6 high");
          await rows[where](page, untold.ref).waitFor();
          expect(await model(untold.ref).count(), said).toBe(0);
          for (const { ref } of [codex, claude, fable]) {
            const icon = (await model(ref).locator("[data-runtime-icon]").first().boundingBox())!;
            expect(icon.width, said).toBe(14);
            const words = (await model(ref).locator("[data-model-words]").boundingBox())!;
            if (where !== "board" && width !== 320) expect(words.width, said).toBeGreaterThan(30);
            const row = (await rows[where](page, ref).boundingBox())!;
            // Whole, or out of sight below the line: never cut to a letter.
            if (where === "board") expect(await model(ref).evaluate((element) => {
              const [box, name] = [element.getBoundingClientRect(), element.lastElementChild!.getBoundingClientRect()];
              return name.top >= box.bottom || name.right <= box.right + 1;
            }), said).toBe(true);
            expect(words.x + words.width, said).toBeLessThanOrEqual(row.x + row.width);
          }
          // On a phone the Board leaves out the version and the effort, and still tells two models of one runtime apart.
          if (where === "board") {
            const drawn = (ref: string) => model(ref).locator("[data-model-words]").evaluate((element) => [...element.childNodes]
              .filter((node) => node.nodeType === 3 || element.ownerDocument.defaultView!.getComputedStyle(node as typeof element).fontSize !== "0px")
              .map((node) => node.textContent).join(""));
            expect([await drawn(claude.ref), await drawn(fable.ref), await drawn(codex.ref)], said)
              .toEqual(width === 1440 ? ["opus-5.6 high", "fable-5.2 xhigh", "gpt-6.3-astra xhigh"] : ["opus", "fable", "gpt-astra"]);
            // At 320 px a long handle may leave room for the icon alone.
            if (width !== 320) for (const { ref } of [claude, fable]) {
              const cell = rows.board(page, ref).locator(".overview-status");
              const words = model(ref).locator("[data-model-words]");
              expect(await words.evaluate((element) => element.scrollWidth <= element.clientWidth), said).toBe(true);
              const [box, shown, name] = [(await cell.boundingBox())!, (await model(ref).boundingBox())!, (await words.boundingBox())!];
              // In sight, not wrapped below the line, which `drawn` does not notice.
              expect(name.y + name.height / 2, said).toBeLessThan(shown.y + shown.height);
              expect(name.x + name.width, said).toBeLessThanOrEqual(shown.x + shown.width + 1);
              // What the agent last said still begins behind it.
              expect(box.x + box.width - name.x - name.width, said).toBeGreaterThan(30);
            }
          }
          expect(await page.evaluate("document.documentElement.scrollWidth - innerWidth"), said).toBe(0);
        }
        // A click on it opens the Task, as one anywhere else on the line does.
        await rows.board(page, codex.ref).locator("[data-model]").click();
        await expect.poll(() => page.url()).toContain(codex.ref);
      } finally {
        await context.close();
      }
    }
  });
});
