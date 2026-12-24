/**
 * What a Run is doing, from its daemon's report to the page, with nothing read again for it (T-1742).
 */

import { expect } from "vitest";

import { connectToServer } from "../packages/daemon/src/link/serverLink.ts";
import type { ServerFrame } from "../packages/shared/src/protocol/index.ts";

import { describeWeb, webTest as it } from "./web/harness.ts";

describeWeb("what a Run is doing", () => {
  it("shows on the Runs page as it is reported, without the page asking for the Runs again", async ({ web: { api, browser, server, signIn, workspace } }) => {
    const received: ServerFrame[] = [];
    const daemon = connectToServer({
      serverUrl: server.url,
      runnerToken: workspace.runnerToken,
      ready: () => ({ type: "runner:ready", runner_version: "test", active_run_ids: [] }),
      onFrame: (frame) => received.push(frame),
    });
    const sent = async <T extends ServerFrame["type"]>(type: T) => {
      const found = () => received.find((frame): frame is Extract<ServerFrame, { type: T }> => frame.type === type);
      await expect.poll(found, { timeout: 10_000 }).toBeDefined();
      return found()!;
    };
    const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
    try {
      await sent("runner:welcome");
      await api("POST", `/api/conversations/${encodeURIComponent(`#${workspace.channelName}`)}/messages`, { content: `@${workspace.agent.handle} run the tests`, force: true });
      const { run_id } = await sent("run:start");
      const doing = (summary: string, ago = 0) =>
        daemon.send({ type: "run:event", run_id, summary, last_activity_at: new Date(Date.now() - ago).toISOString() });
      doing("Thinking…", 60_000);

      await signIn(page);
      await page.goto(`${server.url}/#/runs`);
      await page.getByText("Thinking…").first().waitFor();
      // Whatever opening the page reads is over: nothing was asked for in the last second.
      let [reads, lastAt] = [0, Date.now()];
      page.on("request", (request) => {
        if (!new URL(request.url()).pathname.startsWith("/api/")) return;
        reads += 1;
        lastAt = Date.now();
      });
      await expect.poll(() => Date.now() - lastAt, { timeout: 15_000 }).toBeGreaterThan(1_000);

      reads = 0;
      for (const [index, step] of ["Reading a.ts", "Editing a.ts", "Running pnpm test"].entries()) {
        doing(step, 30_000 - index * 1_000);
        await page.getByText(step).first().waitFor();
      }
      expect(reads).toBe(0);

      // The turn's end is a change of the Run itself, and is read.
      daemon.send({ type: "run:turn_end", run_id, outcome: "ok", usage: { input_new: 1, cache_read: 0, cache_write: 0, output: 1 } });
      await page.getByText("Running pnpm test").first().waitFor({ state: "detached" });
      expect(reads).toBeGreaterThan(0);
    } finally {
      await page.close();
      await daemon.close();
    }
  }, 30_000);
});
