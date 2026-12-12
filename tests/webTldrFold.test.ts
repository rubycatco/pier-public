/**
 * End-to-end WebKit check of the TL;DR fold (T-241): a long message that starts with a TL;DR line shows only
 * that line and "Show full message" until opened, in a channel and in a Task alike, and on a phone without
 * running past the screen. A short one, a long one without a TL;DR, and one that only quotes someone's TL;DR
 * show as before.
 */

import type { Locator, Page } from "playwright";
import { expect } from "vitest";

import { describeWeb, webTest as it } from "./web/harness.ts";

const BODY = "The detail that only matters once you open it.";
const long = (first: string): string => `${first}\n\n${Array.from({ length: 14 }, (_, n) => `- ${BODY} (${n + 1})`).join("\n")}`;

/** The row of message `seq` in the conversation's own stream. */
const row = (page: Page, seq: number): Locator => page.locator(`li[data-conv-seq="${seq}"]`).first();

async function expectFolded(message: Locator, tldr: string): Promise<void> {
  await expect.poll(async () => message.locator("[data-message-body-tldr]").getAttribute("data-message-body-tldr")).toBe("folded");
  const text = await message.locator("[data-message-body-tldr]").innerText();
  expect(text).toContain(tldr);
  expect(text).not.toContain(BODY);
  expect(await message.locator('[data-long-message-toggle="expand"]').innerText()).toContain("Show full message");
}

async function openAndClose(message: Locator, tldr: string): Promise<void> {
  await message.locator('[data-long-message-toggle="expand"]').click();
  await expect.poll(async () => message.locator("[data-message-body-tldr]").getAttribute("data-message-body-tldr")).toBe("expanded");
  expect(await message.locator("[data-message-body-tldr]").innerText()).toContain(`${BODY} (14)`);
  await message.locator('[data-long-message-toggle="collapse"]').click();
  await expectFolded(message, tldr);
}

describeWeb("TL;DR fold in WebKit", () => {
  it("shows a long message's TL;DR line until opened, in a channel and a Task, on a phone too", async ({ web }) => {
    const { api, browser, server, signIn, workspace } = web;
    const channel = `#${workspace.channelName}`;
    const send = async (target: string, content: string) =>
      (await api<{ message: { conv_seq: number } }>("POST", `/api/conversations/${encodeURIComponent(target)}/messages`, { content })).message.conv_seq;

    const tldr = "TL;DR：部署失败是因为缺一个迁移，请批准 PR #81";
    const folded = await send(channel, long(tldr));
    const bold = await send(channel, long("**TL;DR:** bold label, still folded"));
    const short = await send(channel, `TL;DR: short. ${BODY}`);
    const quoted = await send(channel, long("> TL;DR: what someone else said"));
    const { task } = await api<{ task: { ref: string } }>("POST", "/api/tasks", { title: "A Task with a long report", home: channel });
    const inTask = await send(task.ref, long(tldr));
    const plain = await send(task.ref, long("No summary on this one"));

    const wide = await browser.newContext({ viewport: { width: 1280, height: 900 }, serviceWorkers: "block" });
    const phone = await browser.newContext({ viewport: { width: 375, height: 812 }, isMobile: true, hasTouch: true, serviceWorkers: "block" });
    const desk = await wide.newPage();
    const page = await phone.newPage();
    try {
      await signIn(desk);
      await signIn(page);

      await desk.goto(`${server.url}/#/c/${workspace.channelName}`, { waitUntil: "networkidle" });
      await row(desk, folded).waitFor();
      await expectFolded(row(desk, folded), tldr);
      await openAndClose(row(desk, folded), tldr);
      await expectFolded(row(desk, bold), "bold label, still folded");
      // A short message, and a long one whose first line quotes someone else's TL;DR, are not folded to it.
      expect(await row(desk, short).locator("[data-message-body-tldr], [data-long-message-toggle]").count()).toBe(0);
      expect(await row(desk, short).innerText()).toContain(BODY);
      expect(await row(desk, quoted).locator("[data-message-body-tldr]").count()).toBe(0);

      // A Task's workroom folds it too; a long message without a TL;DR there shows in full, as before.
      await desk.goto(`${server.url}/#/t/${task.ref}`, { waitUntil: "networkidle" });
      await row(desk, inTask).waitFor();
      await expectFolded(row(desk, inTask), tldr);
      await openAndClose(row(desk, inTask), tldr);
      expect(await row(desk, plain).locator("[data-message-body-tldr], [data-long-message-toggle]").count()).toBe(0);
      expect(await row(desk, plain).innerText()).toContain(`${BODY} (14)`);

      // On a phone: the TL;DR line wraps inside the screen, and the control is a finger's size.
      await page.goto(`${server.url}/#/t/${task.ref}`, { waitUntil: "networkidle" });
      await row(page, inTask).waitFor();
      await expectFolded(row(page, inTask), tldr);
      expect((await page.evaluate("document.documentElement.scrollWidth")) as number).toBeLessThanOrEqual(375);
      const toggle = row(page, inTask).locator('[data-long-message-toggle="expand"]');
      const coarse = (await page.evaluate("matchMedia('(pointer: coarse)').matches")) as boolean;
      const box = await toggle.boundingBox();
      expect(box).not.toBeNull();
      if (coarse) expect(box?.height ?? 0).toBeGreaterThanOrEqual(44);
      await openAndClose(row(page, inTask), tldr);
    } finally {
      await wide.close();
      await phone.close();
    }
  }, 60_000);
});
