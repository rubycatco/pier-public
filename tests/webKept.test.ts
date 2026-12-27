import { expect } from "vitest";

import type { TaskResponse, TasksResponse } from "../packages/shared/src/protocol/index.ts";
import { describeWeb, webTests } from "./web/harness.ts";
import { A_CHANNEL, DESK, hold, kept, keptIn, PHONE, putAway, requestsOf, said, signInAndReload, textIn } from "./web/kept.ts";
import { taskReportHelpers } from "./web/taskReports.ts";

// The messages have fixed names, and some are not to be there yet: a second attempt needs a Pier without the first one's.
const it = webTests({ ownPier: true });

describeWeb("What the browser keeps to open at once (T-2117)", () => {
  it("shows the inbox, the Board and a channel before the server answers, lets nothing be done with them, and then brings them up to date in place", { timeout: 90_000 }, async ({ web }) => {
    const { api, newContextOnDisk, server, signIn, workspace: { agent, owner, channelName } } = web;
    const say = (content: string) => api("POST", `/api/conversations/%23${channelName}/messages`, { content }, agent.token);
    await say("The tide table is ready.");
    const { task } = await api<TaskResponse>("POST", "/api/tasks", { title: "Paint the harbour wall", assignee: agent.handle });
    await api("PATCH", `/api/tasks/${task.ref}`, { status: "in_progress" }, agent.token);
    await api("PATCH", `/api/tasks/${task.ref}`, { status: "waiting", waiting_on: "approval", waiting_for: owner.handle, waiting_note: "May I use blue?" }, agent.token);

    const context = await newContextOnDisk(DESK);
    try {
      let page = await context.newPage();
      await signInAndReload(page, signIn);
      const places = [
        [`#/c/${channelName}`, page.getByText("The tide table is ready.")],
        ["#/board", page.locator(`[data-task-card="${task.ref}"], [data-decision="${task.ref}"]`)],
        ["#/activity", page.locator(`[data-activity-target="${task.ref}"]`)],
      ] as const;
      for (const [hash, shown] of places) {
        await page.goto(`${server.url}/${hash}`);
        await shown.first().waitFor();
      }
      await kept(page, "owner", '["inbox"]', '["inbox","activity"]', '["tasks","open"]', '["channels"]', '["actors"]', A_CHANNEL);
      await page.close();
      await say("High water is at nine.");

      const answer = await hold(context, "**/api/me");
      // Drawing takes a while on a slow phone, and every read waits for the socket: it opens first.
      await context.addInitScript(`globalThis.WebSocket = class extends WebSocket {
        constructor(...given) {
          super(...given);
          globalThis.drawnBeforeSocket ??= document.querySelector("main") !== null;
        }
      };`);
      for (const [hash, text] of [["#/board", "Paint the harbour wall"], ["#/activity", "Paint the harbour wall"], [`#/c/${channelName}`, "The tide table is ready."]] as const) {
        page = await context.newPage();
        const asked = requestsOf(page);
        await page.goto(`${server.url}/${hash}`);
        await page.locator("main").getByText(text).first().waitFor();
        for (const name of [/^Approve/, /^Answer/, /^Reject/]) {
          for (const button of await page.locator("main").getByRole("button", { name }).all()) expect(await button.isDisabled(), `${hash} ${name}`).toBe(true);
        }
        // What waits on the reader may be answered elsewhere by now: the title counts it once the server has said so.
        expect(await page.title(), hash).toBe("Pier");
        await page.waitForTimeout(700);
        expect(asked.filter((each) => each !== "GET /api/me"), hash).toEqual([]);
        expect(await page.evaluate("globalThis.drawnBeforeSocket"), hash).toBe(false);
        if (!hash.startsWith("#/c/")) await page.close();
      }

      // Saving a message sends as well.
      const row = page.locator("[data-chat-row]").filter({ hasText: "The tide table is ready." }).first();
      const save = async () => {
        await row.hover();
        await row.getByRole("button", { name: /^More actions for message/ }).first().click();
        const off = await page.getByRole("menuitem", { name: "Save", exact: true }).getAttribute("aria-disabled");
        await page.keyboard.press("Escape");
        return off === "true" ? "off" : "on";
      };
      expect(await save()).toBe("off");

      // The composer works meanwhile, and nothing written in it is sent yet.
      const box = page.locator(`textarea[aria-label="Message #${channelName}"]`);
      await box.fill("Thank you, noted");
      expect(await page.getByRole("button", { name: "Send", exact: true }).isDisabled()).toBe(true);
      expect(await page.getByText("High water is at nine.").count()).toBe(0);
      const asked = requestsOf(page);
      await answer();
      await page.getByText("High water is at nine.").first().waitFor();
      expect(await box.inputValue()).toBe("Thank you, noted");
      expect(await box.evaluate((node) => node === node.ownerDocument.activeElement)).toBe(true);
      // What was read is there: the first message was read before, the second is what is new.
      await expect.poll(() => asked.filter((each) => each.startsWith("POST") && each.includes("/read")).length).toBeGreaterThan(0);
      // Each list is read once. What was read since then changes the inbox, which is read anew.
      const first = asked.slice(0, asked.findIndex((each) => each.startsWith("POST") && each.includes("/read")));
      expect(first.length).toBeGreaterThan(0);
      expect(first.filter((each, index) => first.indexOf(each) !== index)).toEqual([]);
      await expect.poll(() => page.getByRole("button", { name: "Send", exact: true }).isEnabled()).toBe(true);
      expect(await save()).toBe("on");
      await expect.poll(() => page.title()).toMatch(/^\(\d+\) Pier$/);
    } finally {
      await context.close();
    }
  });

  it("reads each list once whether the server says first who is signed in or that its events are ready, and lets one slow list hold up nothing else", { timeout: 90_000 }, async ({ web }) => {
    const { api, newContextOnDisk, server, signIn, workspace: { agent, owner, channelName } } = web;
    const { task } = await api<TaskResponse>("POST", "/api/tasks", { title: "Mend the net", assignee: agent.handle });
    await api("PATCH", `/api/tasks/${task.ref}`, { status: "in_progress" }, agent.token);
    await api("PATCH", `/api/tasks/${task.ref}`, { status: "waiting", waiting_on: "approval", waiting_for: owner.handle, waiting_note: "May I cut it?" }, agent.token);
    const context = await newContextOnDisk(DESK);
    try {
      let page = await context.newPage();
      await signInAndReload(page, signIn);
      const card = () => page.locator(`[data-task-card="${task.ref}"], [data-decision="${task.ref}"]`).first();
      for (const hash of [`#/c/${channelName}`, "#/board?view=decisions"]) await page.goto(`${server.url}/${hash}`);
      await card().waitFor();
      await kept(page, '["tasks","waiting on me"]', '["tasks","open"]', '["tasks","closed"]', A_CHANNEL);
      await page.close();

      for (const last of ["who is signed in", "the events"]) {
        page = await context.newPage();
        const asked = requestsOf(page);
        const identity = Promise.withResolvers<void>(), events = Promise.withResolvers<void>(), heard = Promise.withResolvers<void>();
        await page.routeWebSocket("**/ws/web", (socket) => {
          socket.connectToServer().onMessage((frame) => void events.promise.then(() => (socket.send(frame), heard.resolve())));
        });
        await page.route("**/api/me", async (route) => {
          await identity.promise;
          await route.continue().catch(() => undefined);
        });
        await page.goto(`${server.url}/#/board?view=decisions`);
        await card().waitFor();
        if (last === "the events") identity.resolve();
        else {
          events.resolve();
          await heard.promise;
          // Longer than a page waits for the events (`initialSyncGate.ts`).
          await page.waitForTimeout(800);
          expect(asked.filter((each) => each !== "GET /api/me")).toEqual([]);
          identity.resolve();
        }
        await expect.poll(() => card().getByRole("button", { name: /^Approve/ }).first().isEnabled(), { timeout: 10_000 }).toBe(true);
        await page.waitForTimeout(600);
        expect(asked.filter((each, index) => asked.indexOf(each) !== index), `${last} last`).toEqual([]);
        expect(asked.filter((each) => each.startsWith("GET /api/tasks?waiting_for=me"))).toHaveLength(1);
        events.resolve();
        await page.close();
      }

      // One list never comes: its own part of the page stays as it was kept, and the others work.
      // Who is signed in is answered once that is drawn: when reading what was kept is slow, the page opens without it.
      const release = await hold(context, "**/api/tasks?waiting_for=me*"), identity = await hold(context, "**/api/me");
      page = await context.newPage();
      await page.goto(`${server.url}/#/board?view=decisions`);
      await card().waitFor();
      await identity();
      await page.waitForTimeout(1_200);
      expect(await card().getByRole("button", { name: /^Approve/ }).first().isEnabled()).toBe(false);
      await page.goto(`${server.url}/#/c/${channelName}`);
      await page.locator(`textarea[aria-label="Message #${channelName}"]`).fill("Still works");
      await expect.poll(() => page.getByRole("button", { name: "Send", exact: true }).isEnabled()).toBe(true);
      await release();
    } finally {
      await context.close();
    }
  });

  it("marks nothing as new that was read elsewhere, and leaves the scroll and the composer where they are", { timeout: 60_000 }, async ({ web }) => {
    const { api, newContextOnDisk, server, signIn, workspace: { agent, channelName } } = web;
    const target = `/api/conversations/%23${channelName}`;
    for (let n = 1; n <= 30; n += 1) await api("POST", `${target}/messages`, { content: `Log line ${n}\n\nand its second paragraph`, force: true }, agent.token);
    const context = await newContextOnDisk(PHONE);
    try {
      let page = await context.newPage();
      await signInAndReload(page, signIn);
      await page.goto(`${server.url}/#/c/${channelName}`);
      await said(page, "Log line 30").waitFor();
      await kept(page, A_CHANNEL);
      await page.close();
      const { message } = await api<{ message: { conv_seq: number } }>("POST", `${target}/messages`, { content: "Read on the desktop", force: true }, agent.token);
      await api("POST", `${target}/read`, { up_to_seq: message.conv_seq });

      const answer = await hold(context, "**/api/me");
      page = await context.newPage();
      await page.goto(`${server.url}/#/c/${channelName}`);
      await said(page, "Log line 30").waitFor();
      const box = page.locator(`textarea[aria-label="Message #${channelName}"]`);
      await box.fill("Half a sentence");
      const line = said(page, "Log line 16");
      const end = (await said(page, "Log line 30").boundingBox())!.y;
      await line.scrollIntoViewIfNeeded();
      expect((await said(page, "Log line 30").boundingBox())!.y).toBeGreaterThan(end + 100);
      await page.waitForTimeout(400);
      const before = (await line.boundingBox())!.y;
      await answer();
      await said(page, "Read on the desktop").waitFor({ state: "attached" });
      await page.waitForTimeout(500);
      expect(Math.abs((await line.boundingBox())!.y - before)).toBeLessThan(3);
      expect(await box.inputValue()).toBe("Half a sentence");
      expect(await page.getByText("New", { exact: true }).count()).toBe(0);
    } finally {
      await context.close();
    }
  });

  it("moves nothing on the kept Board when it turns out that nothing waits, and does not say there what it cannot know", { timeout: 90_000 }, async ({ web }) => {
    const { api, newContextOnDisk, server, signIn, workspace: { agent } } = web;
    for (const { ref } of (await api<TasksResponse>("GET", "/api/tasks?waiting_for=me")).tasks) await api("PATCH", `/api/tasks/${ref}`, { status: "canceled" });
    const { task } = await api<TaskResponse>("POST", "/api/tasks", { title: "Splice the mooring rope", assignee: agent.handle });
    await api("PATCH", `/api/tasks/${task.ref}`, { status: "in_progress" }, agent.token);
    for (const size of [PHONE, DESK]) {
      const context = await newContextOnDisk(size);
      try {
        let page = await context.newPage();
        await signInAndReload(page, signIn);
        await page.goto(`${server.url}/#/board`);
        await page.locator("[data-all-clear]").getByText("All clear.").waitFor();
        await page.locator(`[data-task-card="${task.ref}"]`).waitFor();
        await kept(page, '["tasks","open"]', '["tasks","waiting on me"]', '["inbox"]', '["actors"]');
        await page.waitForLoadState("networkidle");

        // An event that names a Task has its row read and put into the lists (T-2122). What is kept has it too.
        const asked = requestsOf(page);
        const title = `Splice the mooring rope ${size === PHONE ? "fore" : "aft"}`;
        await api("PATCH", `/api/tasks/${task.ref}`, { title });
        await expect.poll(async () => (await putAway(page), JSON.stringify((await keptIn(page))?.find(({ name }) => name === '["tasks","open"]')))).toContain(title);
        expect(asked.filter((each) => each.startsWith("GET /api/tasks")).map(decodeURIComponent)).toEqual([`GET /api/tasks?status=all&ref=${task.ref}&limit=200`]);
        await page.close();

        const answer = await hold(context, "**/api/me");
        page = await context.newPage();
        await page.goto(`${server.url}/#/board`);
        await page.getByText(title).first().waitFor();
        const banner = page.locator("[data-all-clear]");
        await banner.getByText("Checking requests…").waitFor();
        await page.locator(`[data-task-card="${task.ref}"]`).waitFor();
        expect(await page.locator("main").innerText()).not.toContain("Not known here");
        const before = await banner.boundingBox();
        // The note has room under it, as All clear has, and does not lie on the line there.
        const note = await banner.getByText("Checking requests…").boundingBox();
        expect(before!.y + before!.height - (note!.y + note!.height)).toBeGreaterThanOrEqual(16);
        await answer();
        await banner.getByText("All clear.").waitFor();
        expect(await banner.boundingBox()).toEqual(before);
      } finally {
        await context.close();
      }
    }
  });

  it("counts no Task report as seen while the list of threads is still what it kept, though the page around it is not", { timeout: 60_000 }, async ({ web }) => {
    const { api, newContextOnDisk, server, signIn, workspace: { agent, channelName } } = web;
    const { post, makeTask, update, unreadOf } = taskReportHelpers(api, agent, `#${channelName}`);
    const context = await newContextOnDisk(DESK);
    try {
      let page = await context.newPage();
      await signInAndReload(page, signIn);
      await page.goto(`${server.url}/#/board`);
      const { conv_seq: seq } = await post(`#${channelName}`, "Look at the hull, please.");
      await update(await makeTask(seq, "Look at the hull"), { status: "done", result: "The hull is sound." });
      await expect.poll(() => textIn(page), { timeout: 10_000 }).toContain("The hull is sound.");
      await page.close();

      const answer = await hold(context, "**/api/inbox?kind=thread*"), identity = await hold(context, "**/api/me");
      const report = () => page.locator("main [data-task-report]").filter({ hasText: "The hull is sound." }).first();
      page = await context.newPage();
      await page.goto(`${server.url}/#/activity`);
      await page.locator("main").getByRole("button", { name: "Threads", exact: true }).click();
      await report().waitFor();
      await identity();
      await page.waitForTimeout(2_000);
      expect(await unreadOf(seq)).toBe(1);
      await page.goto(`${server.url}/#/c/${channelName}`);
      await page.locator(`a[data-reply-bar="${seq}"]`).waitFor();
      await report().waitFor();
      await page.waitForTimeout(2_000);
      expect(await unreadOf(seq)).toBe(1);
      await answer();
      await expect.poll(() => unreadOf(seq), { timeout: 15_000 }).toBe(0);
    } finally {
      await context.close();
    }
  });

  it("stays at the end of a channel while its code is coloured, though nothing else comes", { timeout: 60_000 }, async ({ web }) => {
    const { api, newContextOnDisk, server, signIn, workspace: { agent, channelName } } = web;
    for (let n = 1; n <= 12; n += 1) {
      await api("POST", `/api/conversations/%23${channelName}/messages`, { content: `Step ${n}\n\n\`\`\`ts\nconst tide = ${n};\nexport const next = tide + 1;\nexport const last = tide - 1;\n\`\`\``, force: true }, agent.token);
    }
    const context = await newContextOnDisk(DESK);
    try {
      let page = await context.newPage();
      await signInAndReload(page, signIn);
      await page.goto(`${server.url}/#/c/${channelName}`);
      await said(page, "Step 12").waitFor();
      await kept(page, A_CHANNEL);
      await page.close();

      const answer = await hold(context, "**/api/me"), colours = await hold(context, "**/assets/highlight-*.js");
      page = await context.newPage();
      await page.goto(`${server.url}/#/c/${channelName}`);
      const last = said(page, "Step 12");
      await last.waitFor();
      await page.waitForTimeout(400);
      const before = (await last.boundingBox())!.y;
      expect(await page.locator("code.hljs").count()).toBe(0);
      // As when anything around the list changes its looks in the same moment: only then WebKit lays it out in two goes.
      await page.evaluate(`{
        const set = Element.prototype.setAttribute;
        Element.prototype.setAttribute = function (name, value) {
          set.call(this, name, value);
          if (this.localName === "code") document.querySelector("main").style.color = "black";
        };
      }`);
      await colours();
      await page.locator("code.hljs").nth(11).waitFor();
      await page.waitForTimeout(400);
      expect(Math.abs((await last.boundingBox())!.y - before)).toBeLessThan(3);
      await answer();
    } finally {
      await context.close();
    }
  });

  it("starts once more without what it kept when that cannot be drawn, and keeps the drafts", { timeout: 60_000 }, async ({ web }) => {
    const { newContextOnDisk, pageErrors, server, signIn, workspace: { channelName } } = web;
    pageErrors.expect(/./);
    const context = await newContextOnDisk(DESK);
    try {
      let page = await context.newPage();
      await signInAndReload(page, signIn);
      await page.goto(`${server.url}/#/c/${channelName}`);
      const box = () => page.locator(`textarea[aria-label="Message #${channelName}"]`);
      await box().fill("Not sent yet");
      await kept(page, A_CHANNEL);
      await page.goto(`${server.url}/healthz`);
      await page.evaluate(`new Promise((resolve) => {
        const opening = indexedDB.open("pier.kept");
        opening.onsuccess = () => {
          const lists = opening.result.transaction("lists", "readwrite").objectStore("lists");
          lists.getAll().onsuccess = ({ target }) => {
            for (const record of target.result) if (record.name.startsWith("timeline ")) lists.put({ ...record, value: { ...record.value, messages: [null] } });
          };
          lists.transaction.oncomplete = () => { opening.result.close(); resolve(); };
        };
      })`);
      page = await context.newPage();
      const loads: string[] = [];
      page.on("framenavigated", (frame) => loads.push(frame.url()));
      await page.goto(`${server.url}/#/c/${channelName}`);
      await expect.poll(() => box().inputValue()).toBe("Not sent yet");
      await expect.poll(() => page.getByRole("button", { name: "Send", exact: true }).isEnabled()).toBe(true);
      expect(loads.length).toBe(1);
    } finally {
      await context.close();
    }
  });
});
