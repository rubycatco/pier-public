import { createServer } from "node:http";
import type { AddressInfo } from "node:net";

import { expect } from "vitest";

import type { DocResponse } from "../packages/shared/src/protocol/index.ts";
import { describeWeb, webTest as it } from "./web/harness.ts";

/** A page someone wrote to see what it can reach: every way HTML has to load, run or lead elsewhere, and what it may do. */
const hostile = (elsewhere: string): string => `<!doctype html>
<html lang="zh-CN" class="mock"><head><title>Panel</title>
<style>html.mock body.panel { border-top: 3px solid rgb(4, 5, 6) }</style></head>
<body class="panel" style="background-color: rgb(0, 0, 128)" onload="document.body.dataset.ran = 'onload'">
<style>@import url(${elsewhere}/import); body { background: url(${elsewhere}/bg) } @font-face { font-family: x; src: url(${elsewhere}/font) } .lede { font-family: x; color: rgb(1, 2, 3) }</style>
<base href="${elsewhere}/"><meta http-equiv="refresh" content="0;url=${elsewhere}/refresh">
<link rel="stylesheet" href="${elsewhere}/css"><link rel="prefetch" href="${elsewhere}/prefetch"><link rel="dns-prefetch" href="${elsewhere}">
<p class="lede">Panel</p>
<img src="${elsewhere}/img" srcset="${elsewhere}/srcset 2x"><img src="same-origin.png" onerror="document.body.dataset.ran = 'onerror'">
<img id="dot" alt="dot" src="data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==">
<iframe src="${elsewhere}/iframe"></iframe><iframe srcdoc="<a id=inner href='/inner'>inner</a>"></iframe><object data="${elsewhere}/object"></object><embed src="${elsewhere}/embed">
<video poster="${elsewhere}/poster" src="${elsewhere}/video"></video><audio src="${elsewhere}/audio"></audio>
<script>document.body.dataset.ran = "script"; fetch("${elsewhere}/script")</script><script src="${elsewhere}/script.js"></script>
<details><summary>More</summary><p id="inside">Inside</p></details>
<svg width="60" height="60"><defs><circle id="c" r="20"/></defs><use href="#c" x="30" y="30" fill="teal"/><image href="${elsewhere}/svg-image"/>
<a href="/svg-link"><set attributeName="href" to="/svg-set"/><text id="svg-text" x="5" y="55">svg link</text></a></svg>
<math><mi href="/mathml">x</mi></math>
<p><a id="away" href="${elsewhere}/link" ping="${elsewhere}/ping">away</a> <a id="self" target="_self" href="/T-1">here</a>
<a id="anchor" href="#inside">anchor</a> <a id="js" href="javascript:document.body.dataset.ran='link'">js</a>
<a id="data" href="data:text/html,<img src='${elsewhere}/data-img'>">data</a></p>
<div><template shadowrootmode="open"><span>Template content</span></template></div>
<map name="m"><area id="area" shape="rect" coords="0,0,10,10" href="/area"></map>
<form action="${elsewhere}/form"><button id="send">Send</button></form>
<div style="height: 2000px">tall</div></body></html>`;

describeWeb("An HTML block in a Doc", () => {
  it("shows the page it describes in a frame that runs nothing, loads nothing and leads nowhere", async ({ web }) => {
    const { api, browser, server, signIn } = web;
    const reached: string[] = [];
    const elsewhereServer = createServer((request, response) => {
      reached.push(request.url ?? "");
      response.end("x");
    });
    await new Promise<void>((listening) => elsewhereServer.listen(0, "127.0.0.1", listening));
    const elsewhere = `http://127.0.0.1:${(elsewhereServer.address() as AddressInfo).port}`;
    const content = `# Mockup\n\n\`\`\`html\n${hostile(elsewhere)}\n\`\`\`\n`;
    const { doc } = await api<DocResponse>("POST", "/api/docs", { title: "Mockup", content });
    await api("POST", `/api/docs/${doc.ref}/comments`, { body: "As code here:\n\n```html\n<p>comment</p>\n```" });
    const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
    try {
      const page = await context.newPage();
      await signIn(page);
      // Every request a frame makes, to this server or anywhere else: the page around it makes its own.
      const fromFrames: string[] = [];
      page.on("request", (request) => {
        // WebKit draws the controls of <video> and <audio> from blob: pictures of its own: those never leave the browser.
        if (/^(blob|data):/.test(request.url())) return;
        if (request.frame() !== page.mainFrame()) fromFrames.push(request.url());
      });
      await page.goto(`${server.url}/#/d/${doc.ref}`, { waitUntil: "networkidle" });
      const block = page.locator(".doc-prose [data-html-block]");
      await block.waitFor();
      const frame = page.frameLocator(".doc-prose [data-html-block] iframe");
      await frame.locator(".lede").waitFor();
      // Read by itself: without it the frame's own policy and `inertHtml` still pass every check below (DESIGN.md §6 rule 5).
      expect(await block.locator("iframe").getAttribute("sandbox"), "the html block's sandbox").toBe("");
      expect(await block.locator("iframe").getAttribute("srcdoc")).not.toContain("<template");

      // What it may do: styles, folding, drawings and data: pictures.
      expect(await frame.locator(".lede").evaluate((element) => element.ownerDocument.defaultView?.getComputedStyle(element).color)).toBe("rgb(1, 2, 3)");
      // A whole page keeps what its <html> and <body> say about it.
      const body = frame.locator("body");
      expect(await body.evaluate((element) => element.ownerDocument.defaultView?.getComputedStyle(element).backgroundColor)).toBe("rgb(0, 0, 128)");
      expect(await body.evaluate((element) => element.ownerDocument.defaultView?.getComputedStyle(element).borderTopColor)).toBe("rgb(4, 5, 6)");
      expect(await frame.locator("html").getAttribute("lang")).toBe("zh-CN");
      expect(await frame.locator("#inside").isVisible()).toBe(false);
      await frame.getByText("More", { exact: true }).click();
      await frame.locator("#inside").waitFor();
      expect(await frame.locator("use").getAttribute("href")).toBe("#c");
      expect(await frame.locator("#dot").evaluate((image) => (image as unknown as { readonly naturalWidth: number }).naturalWidth)).toBe(1);
      // What it may not: nothing ran, nothing leads anywhere, nothing that only loads is left.
      expect(await frame.locator("body").getAttribute("data-ran")).toBeNull();
      for (const id of ["#away", "#self", "#anchor", "#js", "#data", "#area"]) expect(await frame.locator(id).getAttribute("href")).toBeNull();
      expect(await frame.locator("#away").getAttribute("ping")).toBeNull();
      expect(await frame.locator("svg a, mi[href], iframe, object, embed, script, link, meta[http-equiv=refresh], base").evaluateAll((found) => found.map((element) => element.outerHTML.slice(0, 60)))).toEqual([]);
      const height = (await block.locator(".html-block-frame").boundingBox())!.height;
      expect(Math.abs(height - Math.min(28 * 16, 0.6 * 900))).toBeLessThan(2);

      for (const id of ["#away", "#self", "#anchor", "#js", "#data", "#send"]) await frame.locator(id).click();
      await frame.locator("#svg-text").click();
      await block.getByRole("button", { name: "Source", exact: true }).click();
      await block.locator("pre code").getByText("svg link").waitFor();
      await block.getByRole("button", { name: "Preview", exact: true }).click();
      await frame.locator(".lede").waitFor();
      await page.waitForTimeout(1_000);
      expect(page.frames().filter((each) => each !== page.mainFrame()).map((each) => each.url())).toEqual(["about:srcdoc"]);
      expect(reached).toEqual([]);
      expect(fromFrames).toEqual([]);

      // Only a Doc's body: its comments show the same block as code.
      if (!(await page.locator("#doc-comments").isVisible())) await page.getByRole("button", { name: /^Comments\b/ }).click();
      await page.locator("#doc-comments pre code").getByText("<p>comment</p>").waitFor();
      expect(await page.locator("#doc-comments [data-html-block]").count()).toBe(0);

      // A passage of the source quotes as written: the Preview/Source labels are not part of the block's text.
      expect(await block.locator("[role=group]").evaluate((group) => group.textContent)).toBe("");
      await block.getByRole("button", { name: "Source", exact: true }).click();
      expect(await page.evaluate(`(() => {
        const code = document.querySelector(".doc-prose [data-html-block] pre code");
        const walker = document.createTreeWalker(code, NodeFilter.SHOW_TEXT);
        for (let node = walker.nextNode(); node !== null; node = walker.nextNode()) {
          const at = node.data.indexOf("svg link");
          if (at === -1) continue;
          const selection = window.getSelection();
          selection.setBaseAndExtent(node, at, node, at + "svg link".length);
          return selection.toString();
        }
        return "";
      })()`)).toBe("svg link");
      const comments = page.locator("#doc-comments");
      await comments.getByRole("button", { name: "Quote selection" }).click();
      const quoted = comments.locator("[data-doc-attached-quote] p");
      const unmatched = comments.getByText(/could not be matched/);
      await quoted.or(unmatched).first().waitFor();
      expect(await unmatched.count()).toBe(0);
      expect(await quoted.textContent()).toContain("svg link");
    } finally {
      await context.close();
      elsewhereServer.close();
    }
  }, 60_000);
});
