/**
 * WebKit coverage of Docs with something for the reader (T-2172): they are on the Threads page and in its badge, not
 * the Docs entry's; a row opens the Doc at the first unread comment for them, marked New and in view; the foot goes on
 * to the next comment, then the mention in the Discussion, and only then elsewhere. A row of the Docs list opens there
 * too, and a Doc whose text alone changed at its top.
 */

import type { Page } from "playwright";
import { expect } from "vitest";

import type { MessageDto } from "../packages/shared/src/protocol/index.ts";
import { hashForTarget } from "../packages/web/src/routeHash.ts";
import { describeWeb, webTests } from "./web/harness.ts";
import type { WebStack } from "./web/stack.ts";

// It counts what is unread for the owner.
const it = webTests({ ownPier: true });

const PHONE = { serviceWorkers: "block", viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true } as const;
const rowFor = (target: string) => `a[data-thread-row="${target}"]`;
const foot = (page: Page) => page.locator("[data-next-unread-thread]");
const hash = (page: Page) => page.evaluate<string>("location.hash");

/** Whether who wrote the comment, its New and the first line of its words stand inside the list of comments, not under its edges. */
const inView = (page: Page, number: number) =>
  page.evaluate<boolean>(`(() => {
    const mark = document.querySelector('[data-new-comment="${number}"]'), list = document.querySelector("[data-doc-comment-list]");
    if (mark === null || list === null) return false;
    const words = mark.parentElement.nextElementSibling, row = mark.parentElement.getBoundingClientRect(), box = list.getBoundingClientRect();
    return row.height > 0 && row.top >= box.top && words.getBoundingClientRect().top + parseFloat(getComputedStyle(words).lineHeight) <= box.bottom;
  })()`);

/** The text of a step, longer than the list of comments on a desktop is high. */
const passage = (n: number) => `Paragraph ${n} says what is done in step ${n} and who does it.${" It is checked by hand before anyone is told.".repeat(6)}`;

/** Four threads of long comments on one Doc, three by the owner, more than the list of them holds; what is for the owner comes after. */
async function plan({ api, workspace }: WebStack) {
  const { owner, agent } = workspace;
  const general = `#${workspace.channelName}`;
  const write = async (title: string, content: string) =>
    (await api<{ doc: { ref: string } }>("POST", "/api/docs", { title, home: general, content })).doc.ref;
  const comment = async (ref: string, body: object, token = agent.token) =>
    (await api<{ comment: { number: number } }>("POST", `/api/docs/${ref}/comments`, body, token)).comment.number;
  const post = async (target: string, content: string, token = agent.token) =>
    (await api<{ message: MessageDto }>("POST", `/api/conversations/${encodeURIComponent(target)}/messages`, { content, force: true }, token)).message.conv_seq;
  const steps = [1, 2, 3, 4];
  const sections = steps.map((n) => `## Step ${n}\n\n${passage(n)}`);
  const ref = await write("How we release", `# How we release\n\n${sections.join("\n\n")}\n`);
  // Together: which is first does not matter here, only that the owner's are known.
  const [, ...asked] = await Promise.all(steps.map((n) =>
    comment(ref, { quote: `Paragraph ${n} says what`, body: `Step ${n}: ${"is it still done this way, or did it change when we moved? ".repeat(6)}` }, n === 1 ? agent.token : owner.token)));
  // Read so far.
  const { comment_seq } = await api<{ comment_seq: number }>("GET", `/api/docs/${ref}/comments?peek=true`);
  await api("POST", `/api/docs/${ref}/read`, { version: 1, status: "working", comment_seq });
  return { owner, agent, general, write, comment, post, ref, asked };
}

describeWeb("Docs with something for the reader (T-2172)", () => {
  it("goes on a phone from the badge to the first comment, the next one, the mention, and then elsewhere", async ({ web }) => {
    const { browser, server, signIn } = web;
    const { owner, general, comment, post, ref, asked } = await plan(web);
    // Elsewhere: a thread that mentions the owner, and one that does not.
    const plain = `${general}:${await post(general, "Why did the backup take 40 minutes?", owner.token)}`;
    await post(plain, "The disk was busy.");
    const naming = `${general}:${await post(general, "Pick a name for the channel.", owner.token)}`;
    await post(naming, `@${owner.handle} harbor?`);
    // Two reviews with a mention in the Discussion between them. The second answers a thread resolved since.
    const first = await comment(ref, { reply_to: asked[2], body: "Step 4 changed: the copy is made before it now." });
    const mention = await post(ref, `@${owner.handle} may I settle the plan?`);
    const second = await comment(ref, { reply_to: asked[0], body: "Step 2 is as it was." });
    await web.api("PATCH", `/api/docs/${ref}/comments/${asked[0]}`, { resolved: true }, web.workspace.agent.token);

    const phone = await browser.newContext(PHONE);
    try {
      const page = await phone.newPage();
      await signIn(page);
      await page.goto(`${server.url}/${hashForTarget(general)}`, { waitUntil: "networkidle" });
      const tab = (name: string) => page.locator(`[data-mobile-nav="${name}"]`);
      // Two threads and one Doc, which counts once; the Docs tab says nothing.
      await expect.poll(() => tab("threads").getAttribute("aria-label")).toBe("Threads, 2 threads have new replies, one mentions you, 1 Doc has something for you");
      expect(await tab("docs").getAttribute("aria-label")).toBe("Docs");
      expect(await tab("docs").textContent()).toBe("Docs");

      await tab("threads").click();
      const row = page.locator(rowFor(ref));
      expect(await row.getAttribute("href")).toBe(`#/d/${ref}?comment=${first}`);
      expect(await row.textContent()).toContain("Comment for you");
      expect(await row.textContent()).toContain("the copy is made before it now");
      await row.click();
      await expect.poll(() => inView(page, first)).toBe(true);
      expect(await hash(page)).toBe(`#/d/${ref}?comment=${first}`);

      // Showing the comments read them all: the next one is offered nevertheless, in the thread resolved since.
      await expect.poll(() => foot(page).getAttribute("data-next-unread-thread")).toBe(`${ref}:${second}`);
      expect(await foot(page).evaluate((link) => link.scrollWidth <= link.clientWidth)).toBe(true);
      // That thread is shown for it, also when the reader has hidden the resolved ones; and may then be hidden again.
      const resolved = (name: string) => page.getByRole("button", { name: `${name} 1 resolved` });
      await resolved("Show").click();
      await resolved("Hide").click();
      await foot(page).click();
      await expect.poll(() => inView(page, second)).toBe(true);
      await resolved("Hide").click();
      await expect.poll(() => page.locator(`[data-new-comment="${second}"]`).count()).toBe(0);

      // Then the mention, which the comments did not read, and what is elsewhere counted with it.
      await expect.poll(() => foot(page).getAttribute("aria-label")).toContain("in the Discussion");
      await expect.poll(() => foot(page).textContent()).toContain("3 left");
      await foot(page).click();
      expect(await hash(page)).toBe(`${hashForTarget(ref)}?m=${mention}`);
      await page.getByText("may I settle the plan?").waitFor();

      // Only now elsewhere, the thread that mentions the reader first.
      await expect.poll(() => foot(page).getAttribute("href")).toContain(hashForTarget(naming));
      await expect.poll(() => tab("threads").getAttribute("aria-label")).toBe("Threads, 2 threads have new replies, one mentions you");
      await foot(page).click();
      await expect.poll(() => foot(page).getAttribute("href")).toBe(hashForTarget(plain));
      await foot(page).click();
      await page.locator("[data-unread-threads-done]").waitFor();
      // However many were read, one step back is the list.
      await page.getByRole("link", { name: "Back to Threads" }).click();
      await expect.poll(() => hash(page)).toBe("#/threads");
      await page.getByText("No unread threads.").waitFor();
    } finally {
      await phone.close();
    }
  });

  it("opens beside the list on a desktop and turns to the mention once the comments are read", async ({ web }) => {
    const { api, browser, server, signIn } = web;
    const { owner, agent, write, comment, post, ref, asked } = await plan(web);
    // It begins a thread of its own: the passage it quotes is higher than the list, and its words come after that.
    const first = await comment(ref, { quote: passage(3), body: `@${owner.handle} is step 3 still yours?` });
    const mention = await post(ref, `@${owner.handle} may I settle the plan?`);
    // Its text alone changed: unread in the Docs list, and not on Threads.
    const words = await write("Words we use", "# Words we use\n\nA pier is a server and its people.\n");
    await api("POST", `/api/docs/${words}/edits`, { edits: [{ old_text: "A pier is", new_text: "One pier is" }] }, agent.token);

    const desktop = await browser.newContext({ serviceWorkers: "block", viewport: { width: 1280, height: 800 } });
    try {
      const page = await desktop.newPage();
      await signIn(page);
      const nav = page.locator('nav[aria-label="Conversations"]');
      await expect.poll(async () => (await nav.locator('a[href="#/threads"]').textContent())?.replace(/\s/g, "")).toContain("1");
      expect(await nav.locator('a[href="#/docs"]').textContent()).toBe("Docs");

      // The first row opens by itself. Reading its comments leaves the mention, which the row then says and opens at.
      await nav.locator('a[href="#/threads"]').click();
      await expect.poll(() => inView(page, first)).toBe(true);
      // The pane has room for the whole of a short comment, and for the Doc's name above it (T-2201).
      expect(await page.evaluate(`document.querySelector("[data-doc-comment-list]").clientHeight`)).toBeGreaterThan(140);
      expect(await page.evaluate(`(() => { const name = document.querySelector("[data-doc-toolbar] h1"); return name.scrollWidth - name.clientWidth; })()`)).toBe(0);
      const row = page.locator(rowFor(ref));
      expect(await row.getAttribute("aria-current")).toBe("true");
      await expect.poll(() => row.getAttribute("href")).toBe(`${hashForTarget(ref)}?m=${mention}`);
      expect(await row.textContent()).toContain("Mentions you");
      expect(await row.textContent()).toContain("may I settle the plan?");
      expect(await page.locator(rowFor(words)).count()).toBe(0);
      await foot(page).click();
      await expect.poll(() => page.locator("[data-unread-threads-done]").count()).toBe(1);
      // Read, it stays in its place until the page is opened again.
      await expect.poll(() => row.getAttribute("data-read")).toBe("true");
      expect(await nav.locator('a[href="#/threads"]').textContent()).toBe("Threads");

      // From the Docs list: at the comment, or at the top when only the text has news. Back returns to the list.
      await page.goto(`${server.url}/#/docs`);
      const doc = page.locator(`a[data-doc-row="${ref}"]`);
      await doc.waitFor();
      // Only now: the Discussion open until here would have shown the comment, and so read it.
      const later = await comment(ref, { reply_to: asked[1], body: "Step 3 is done by hand." });
      await expect.poll(() => doc.getAttribute("href")).toBe(`#/d/${ref}?comment=${later}`);
      expect(await page.locator(`a[data-doc-row="${words}"]`).getAttribute("href")).toBe(`#/d/${words}`);
      await doc.click();
      await expect.poll(() => inView(page, later)).toBe(true);
      // Not opened from Threads: what is elsewhere is not offered, only what is new in this Doc.
      expect(await foot(page).count() + await page.locator("[data-unread-threads-done]").count()).toBe(0);
      const again = await post(ref, `@${owner.handle} settled now.`);
      await expect.poll(() => foot(page).getAttribute("href")).toBe(`${hashForTarget(ref)}?m=${again}`);
      await foot(page).click();
      await page.getByRole("link", { name: "View Doc" }).click();
      await expect.poll(() => hash(page)).toBe(`#/d/${ref}?comment=${later}`);
      await page.getByRole("link", { name: "Back to all Docs" }).click();
      await expect.poll(() => hash(page)).toBe("#/docs");
    } finally {
      await desktop.close();
    }
  });
});
