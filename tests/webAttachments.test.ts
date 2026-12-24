import { expect } from "vitest";

import type { AttachmentResponse, ReadMessagesResponse, SendMessageResponse } from "../packages/shared/src/protocol/index.ts";
import { describeWeb, webTest as it } from "./web/harness.ts";
import type { WebStack } from "./web/stack.ts";
import { buildSolidPng } from "./web/png.ts";

/** A picture fetched as its smaller copy, to show it in place (T-822). */
const isPreview = (url: string) => new URL(url).searchParams.get("preview") === "1";

async function uploadChart(web: WebStack, name: string) {
  const query = new URLSearchParams({ to: `#${name}`, name: "chart.png" });
  const response = await fetch(`${web.server.url}/api/attachments?${query}`, {
    method: "POST",
    headers: { authorization: `Bearer ${web.workspace.owner.token}`, "content-type": "image/png" },
    body: new Uint8Array(buildSolidPng(800, 400)),
  });
  expect(response.status).toBe(201);
  return (await response.json() as AttachmentResponse).attachment;
}

describeWeb("Chat attachments", () => {
  it("reserves the picture before its bytes arrive and fetches distant images only on scroll", async ({ web }) => {
    const name = "image-scroll";
    await web.api("POST", "/api/channels", { name, private: false, members: [] });
    const path = `/api/conversations/%23${name}/messages`;
    const post = (content: string) => web.api("POST", path, { content });
    const far = await uploadChart(web, name);
    const near = await uploadChart(web, name);
    await post(far.markdown);
    for (let i = 0; i < 20; i++) await post(`Scroll past message ${i} to see the previous chart.

Another paragraph.`);
    await post(near.markdown);
    await post("After the chart.");
    await web.api("GET", path);

    const context = await web.browser.newContext({
      viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, serviceWorkers: "block",
    });
    const gate = Promise.withResolvers<void>();
    try {
      const page = await context.newPage();
      await web.signIn(page);
      const requested: string[] = [];
      await page.route("**/api/attachments/*/chart.png?*", async (route) => {
        requested.push(new URL(route.request().url()).pathname);
        await gate.promise;
        await route.continue();
      });
      await page.goto(`${web.server.url}/#/c/${name}`);
      const box = page.locator("[data-message-scroller]");
      await expect.poll(() => requested).toEqual([near.path]);
      const chart = box.locator("button[data-sized-image]").last();
      const before = await chart.boundingBox();
      expect(before!.height).toBeCloseTo(before!.width / 2, 0);
      const height = await box.evaluate((el) => el.scrollHeight);
      gate.resolve();
      await chart.locator("img").waitFor();
      await chart.locator("img").evaluate("img => img.decode()");
      expect(await chart.boundingBox()).toEqual(before);
      expect(await box.evaluate((el) => el.scrollHeight)).toBe(height);
      expect(requested).toEqual([near.path]);
      await box.evaluate((el) => { el.scrollTop = 0; });
      await expect.poll(() => requested).toEqual([near.path, far.path]);
      await box.locator("button[data-sized-image]").first().locator("img").waitFor();
    } finally {
      gate.resolve();
      await context.close();
    }
  }, 45_000);

  it("reserves space for both the starting picture and a reply picture before either downloads", async ({ web }) => {
    const name = "image-thread";
    await web.api("POST", "/api/channels", { name, private: false, members: [] });
    const root = await uploadChart(web, name);
    const reply = await uploadChart(web, name);
    const { message } = await web.api<SendMessageResponse>("POST", `/api/conversations/%23${name}/messages`, { content: root.markdown });
    await web.api("POST", `/api/conversations/%23${name}%3A${message.conv_seq}/messages`, { content: reply.markdown });
    const context = await web.browser.newContext({ serviceWorkers: "block" });
    const gate = Promise.withResolvers<void>();
    try {
      const page = await context.newPage();
      await web.signIn(page);
      await page.route("**/api/attachments/*/chart.png?*", async (route) => {
        await gate.promise;
        await route.continue();
      });
      await page.goto(`${web.server.url}/#/c/${name}%3A${message.conv_seq}`);
      const thread = page.locator("[data-message-scroller]:has([data-thread-root-card])");
      const charts = thread.locator("button[data-sized-image]");
      await thread.waitFor();
      await expect.poll(() => charts.count()).toBe(2);
      const heights = () => charts.evaluateAll((buttons) => buttons.map((button) => button.getBoundingClientRect().height));
      const before = await heights();
      expect(Math.min(...before)).toBeGreaterThan(0);
      gate.resolve();
      await expect.poll(() => charts.locator("img").count()).toBe(2);
      // Wait until both have drawn rather than `decode()` them: WebKit rejects a pending decode with "Aborted by source
      // change" when React gives the image a new object URL meanwhile, which made this test fail at random (T-1391).
      await expect.poll(() => charts.locator("img").evaluateAll((images) => images.every((image) => image.complete && image.naturalWidth > 0))).toBe(true);
      expect(await heights()).toEqual(before);
    } finally {
      gate.resolve();
      await context.close();
    }
  });

  it("retries just the failed upload, restores the draft, and sends ordered Markdown for the same conversation", async ({ web }) => {
    const context = await web.browser.newContext({ viewport: { width: 1366, height: 830 }, serviceWorkers: "block" });
    try {
      const page = await context.newPage();
      const { channelName } = web.workspace;
      await web.signIn(page);
      await page.goto(`${web.server.url}/#/c/${channelName}`);
      const box = page.locator("[data-composer-box]");
      const area = box.locator("textarea");
      const send = box.getByRole("button", { name: "Send", exact: true });
      const tries: string[] = [];
      const downloads: string[] = [];
      page.on("request", (request) => {
        if (request.method() === "GET" && new URL(request.url()).pathname.startsWith("/api/attachments/")) {
          downloads.push(request.url());
        }
      });
      await page.route("**/api/attachments?*", async (route) => {
        const name = new URL(route.request().url()).searchParams.get("name")!;
        tries.push(name);
        if (name === "tall.png" && tries.filter((item) => item === name).length === 1) {
          await route.fulfill({ status: 503, json: { error: { code: "INTERNAL", message: "Try again." } } });
        } else await route.continue();
      });
      await area.fill("Review these two images.");
      await box.locator('input[type="file"]').setInputFiles([
        { name: "wide (1).png", mimeType: "image/png", buffer: buildSolidPng(1800, 900) },
        { name: "tall.png", mimeType: "image/png", buffer: buildSolidPng(480, 960) },
        { name: "summary.txt", mimeType: "text/plain", buffer: Buffer.from("Report") },
      ]);
      const ready = box.locator('[data-upload-state="ready"]');
      await expect.poll(() => ready.count()).toBe(2);
      expect(await send.isDisabled()).toBe(true);
      expect(await area.inputValue()).toBe("Review these two images.");
      // Its corner nearest to the cross that removes the file: the cross takes touches from around it too (T-1693:47).
      const retry = box.getByRole("button", { name: "Retry tall.png" });
      const { width } = (await retry.boundingBox())!;
      await retry.click({ position: { x: width - 3, y: 3 }, timeout: 5_000 });
      await expect.poll(() => ready.count()).toBe(3);
      expect(tries.toSorted()).toEqual(["summary.txt", "tall.png", "tall.png", "wide (1).png"]);
      await expect.poll(() => ready.locator("img").count()).toBe(2);
      expect(downloads).toEqual([]);
      await page.goto(`${web.server.url}/#/dm/${web.workspace.agent.handle}`);
      await page.getByPlaceholder(`Message @${web.workspace.agent.handle}`).waitFor();
      expect(await ready.count()).toBe(0);
      await page.goBack();
      await expect.poll(() => ready.count()).toBe(3);
      await page.reload();
      await expect.poll(() => ready.count()).toBe(3);
      await expect.poll(() => ready.locator("img").count()).toBe(2);
      expect(await area.inputValue()).toBe("Review these two images.");
      await area.press("Enter");
      const group = page.locator(".chat-images");
      await group.locator("img").nth(1).waitFor();
      // Pictures are shown in place from their smaller copies; only the full view fetches the files themselves.
      expect(downloads.length).toBeGreaterThan(0);
      expect(downloads.filter((url) => !isPreview(url))).toEqual([]);
      const file = page.locator("[data-file-card]");
      expect(await file.innerText()).toContain("summary.txt");
      expect(await area.inputValue()).toBe("");
      expect(await ready.count()).toBe(0);

      const path = "/api/conversations/" + encodeURIComponent("#" + channelName) + "/messages";
      const messages = await web.api<ReadMessagesResponse>("GET", path);
      const content = messages.messages.find((m) => m.content.startsWith("Review these"))?.content;
      expect(content).toMatch(/^Review these two images\.\n\n!\[wide \(1\)\.png\]\(\/api\/attachments\/[^/]+\/wide%20%281%29\.png\)\n!\[tall\.png\]\(\/api\/attachments\/[^/]+\/tall\.png\)\n\[summary\.txt\]\(\/api\/attachments\/[^/]+\/summary\.txt\)$/);
      const download = page.waitForEvent("download");
      await file.click();
      expect((await download).suggestedFilename()).toBe("summary.txt");

      const opener = group.locator("button").first();
      await opener.click();
      const viewer = page.getByRole("dialog");
      const image = viewer.locator("[data-image-stage] img");
      await image.waitFor();
      const reset = viewer.getByRole("button", { name: "Reset zoom" });
      await expect.poll(() => reset.isEnabled()).toBe(true);
      // The page is light, the viewer dark: its buttons need the dark palette too.
      expect(await viewer.evaluate((el) => el.ownerDocument.defaultView!.getComputedStyle(el).backgroundColor)).toBe("rgb(18, 16, 13)");
      expect(await viewer.getByRole("button", { name: "Zoom in" }).evaluate((el) => el.ownerDocument.defaultView!.getComputedStyle(el).color)).toBe("rgb(176, 165, 152)");
      expect(downloads.filter((url) => !isPreview(url)).map((url) => new URL(url).pathname)).toContainEqual(expect.stringMatching(/\/wide%20%281%29\.png$/));
      const fitted = await reset.textContent();
      await viewer.getByRole("button", { name: "Zoom in" }).click();
      await expect.poll(() => reset.textContent()).not.toBe(fitted);
      await page.keyboard.press("ArrowRight");
      await expect.poll(() => image.getAttribute("alt")).toBe("tall.png");
      // The open picture has a line of its own, so keyboard focus is an outline apart from it, on that picture and on any other.
      for (const [name, offset] of [["Show tall.png", "6px"], ["Show wide (1).png", "2px"]] as const) {
        const choice = viewer.getByRole("button", { name });
        const outline = () => choice.evaluate((el) => {
          const { outlineStyle, outlineWidth, outlineOffset } = el.ownerDocument.defaultView!.getComputedStyle(el);
          return `${outlineStyle} ${outlineWidth} ${outlineOffset}`;
        });
        expect(await outline()).toMatch(/^none /);
        await choice.focus();
        expect(await outline()).toBe(`solid 2px ${offset}`);
      }
      await viewer.getByRole("button", { name: "Show wide (1).png" }).click();
      await expect.poll(() => reset.textContent()).toBe(fitted);
      await page.keyboard.press("Escape");
      await viewer.waitFor({ state: "detached" });
      await expect.poll(() => opener.evaluate((el) => el.matches(":focus"))).toBe(true);
      await area.click();
    } finally {
      await context.close();
    }
  }, 45_000);

  it("accepts paste and drop on a phone, removes one item and sends an image without text", async ({ web }) => {
    const context = await web.browser.newContext({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });
    try {
      const page = await context.newPage();
      await web.signIn(page);
      await page.goto(`${web.server.url}/#/c/${web.workspace.channelName}`);
      const box = page.locator("[data-composer-box]");
      const area = box.locator("textarea");
      await area.waitFor();
      await page.evaluate(`(() => {
        const el = document.querySelector("[data-composer-box] textarea");
        const bytes = ${JSON.stringify([...buildSolidPng(1000, 500)])};
        for (const [event, field] of [["paste", "clipboardData"], ["drop", "dataTransfer"]]) {
          const transfer = new DataTransfer();
          transfer.items.add(new File([new Uint8Array(bytes)], event + ".png", { type: "image/png" }));
          const action = new Event(event, { bubbles: true, cancelable: true });
          Object.defineProperty(action, field, { value: transfer });
          el.dispatchEvent(action);
        }
      })()`);
      await expect.poll(() => box.locator('[data-upload-state="ready"]').count()).toBe(2);
      expect(await area.inputValue()).toBe("");
      await box.getByRole("button", { name: "Remove drop.png" }).tap();
      await box.getByRole("button", { name: "Send", exact: true }).tap();
      const sent = page.locator('button[title="Preview paste.png"]');
      await sent.waitFor();
      expect(await page.locator('button[title="Preview drop.png"]').count()).toBe(0);
      expect(await page.evaluate("document.documentElement.scrollWidth <= innerWidth")).toBe(true);
      await sent.tap();
      const modal = page.getByRole("dialog");
      await modal.locator("[data-image-stage] img").waitFor();
      expect(await modal.getByRole("group", { name: "Images" }).count()).toBe(0);
      await modal.getByRole("button", { name: "Close preview" }).tap();
      await modal.waitFor({ state: "detached" });
      await page.evaluate("location.hash = '#/docs'");
      await page.getByRole("heading", { name: "Docs", exact: true }).first().waitFor();
      await page.evaluate(`location.hash = '#/c/${web.workspace.channelName}'`);
      await sent.tap();
      await modal.locator("[data-image-stage] img").waitFor();
      await page.goBack();
      await expect.poll(() => page.url()).toContain("#/docs");
      await expect.poll(() => modal.count()).toBe(0);
    } finally {
      await context.close();
    }
  }, 90_000);
});
