/**
 * End-to-end WebKit verification for public Doc `.txt` plain-text twins, View-Source
 * harbour lighthouse comments, and `@media print` RFC-memo paper stylesheets on
 * `DocPage` (`#/d/D-n`) and `/p/:token` (T-173).
 */

import { expect } from "vitest";

import { describeWeb, webTest as it } from "./web/harness.ts";

interface ComputedStyleLike {
  readonly display: string;
  readonly position: string;
  readonly overflow: string;
  readonly overflowY: string;
  readonly backgroundColor: string;
  readonly color: string;
  readonly fontFamily: string;
  readonly breakAfter: string;
  readonly pageBreakAfter: string;
  readonly whiteSpace: string;
  readonly breakInside: string;
  readonly pageBreakInside: string;
}

interface ElementLike {
  readonly textContent: string | null;
  readonly scrollWidth: number;
  readonly clientWidth: number;
}

interface BrowserGlobals {
  readonly document: {
    readonly documentElement: ElementLike;
    readonly body: ElementLike;
    getElementById(id: string): ElementLike | null;
    querySelector(selector: string): ElementLike | null;
  };
  getComputedStyle(element: ElementLike): ComputedStyleLike;
}

/** Minimal valid 1x1 RGB PNG for verifying attached Doc images survive `@media print`. */
const ONE_PIXEL_PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC",
  "base64",
);

describeWeb("Public Doc .txt twin discovery and @media print RFC-memo paper styles in WebKit", () => {
  it("surfaces the .txt twin in DocPublicPreview and prints crisp chrome-free paper layouts with colophons on DocPage and /p/:token", async ({ web }) => {
    const { api, browser, server, signIn, workspace } = web;

    const publicMarkdown = [
      "# Harbour Print Specification",
      "",
      "> Opening summary callout for paper verification.",
      "",
      "## 1. Navigation Stripping",
      "",
      "Paragraph with an anchored review comment.",
      "",
      "## 2. Code Listing",
      "",
      "```ts",
      "export const signal = 'crisp ink on white paper without clipped horizontal scrollbars';",
      "```",
      "",
      "## 3. Tabular Data",
      "",
      "| Col A | Col B | Col C | Col D |",
      "| :--- | :--- | :--- | ---: |",
      "| alpha | beta | gamma | 42 |",
    ].join("\n");

    const created = await api<{ doc: { ref: string; version: number; status: string; updated_at: string } }>(
      "POST",
      "/api/docs",
      {
        title: "Harbour Print Specification",
        home: `#${workspace.channelName}`,
        content: publicMarkdown,
      },
    );
    const docRef = created.doc.ref;

    // Upload a real PNG attachment to the Doc and embed it in an internal appendix section so
    // `DocPage` renders `<AttachmentImage>` (an `<img>` inside a preview `<button>`) while the
    // public preview draft publishes the three public sections cleanly.
    const attachQuery = new URLSearchParams({ to: docRef, name: "harbour_chart.png" });
    const attachResponse = await fetch(`${server.url}/api/attachments?${attachQuery.toString()}`, {
      method: "POST",
      headers: { authorization: `Bearer ${workspace.owner.token}`, "content-type": "image/png" },
      body: new Uint8Array(ONE_PIXEL_PNG),
    });
    expect(attachResponse.status).toBe(201);
    const attached = (await attachResponse.json()) as { attachment: { markdown: string } };

    await api(
      "PUT",
      `/api/docs/${docRef}/content`,
      {
        base_version: 1,
        content: `${publicMarkdown}\n\n## 4. Attached Chart\n\n${attached.attachment.markdown}`,
      },
    );

    await api(
      "POST",
      `/api/docs/${docRef}/comments`,
      {
        quote: "Paragraph with an anchored review comment.",
        body: "Verify inline comment badges do not clutter printed paper.",
      },
    );
    const settled = await api<{ doc: { ref: string; version: number; status: string; updated_at: string } }>(
      "PATCH",
      `/api/docs/${docRef}`,
      { status: "settled" },
    );
    const expectedDate = settled.doc.updated_at.slice(0, 10);

    const desktop = await browser.newContext({ viewport: { width: 1280, height: 800 }, serviceWorkers: "block" });
    const mobile = await browser.newContext({
      viewport: { width: 375, height: 812 },
      deviceScaleFactor: 3,
      isMobile: true,
      hasTouch: true,
      serviceWorkers: "block",
    });

    const page = await desktop.newPage();
    const mPage = await mobile.newPage();
    try {
      await signIn(page);
      await signIn(mPage);

      await page.goto(`${server.url}/#/d/${docRef}`, { waitUntil: "networkidle" });
      await page.locator("[data-doc-article]").waitFor();

      // 1. Publish public preview via UI (excluding the internal attachment appendix) and verify `.txt` discovery on desktop and 375x812 mobile.
      await page.getByRole("button", { name: "Public preview", exact: true }).click();
      const bylineInput = page.getByLabel("Public byline");
      await bylineInput.waitFor();
      await page.getByLabel("Public Markdown body").fill(publicMarkdown);
      await bylineInput.fill("Pier Maritime Press");
      await page.getByRole("button", { name: "Save draft & run preflight" }).click();

      const approveCheckbox = page.getByRole("checkbox", { name: /I reviewed the visitor preview above/ });
      await expect.poll(async () => approveCheckbox.isEnabled(), { timeout: 5_000 }).toBe(true);
      await approveCheckbox.check();
      await page.getByRole("button", { name: "Publish public preview" }).click();

      const txtLink = page.getByRole("link", { name: "Open plain-text .txt preview" });
      await txtLink.waitFor();
      const txtHref = await txtLink.getAttribute("href");
      expect(txtHref).toMatch(/\/p\/[A-Za-z0-9_-]{32,128}\.txt$/);
      await expect.poll(async () => page.getByRole("button", { name: "Copy .txt" }).isVisible()).toBe(true);

      // Mobile `DocPublicPreview` banner wraps `.txt` controls cleanly without horizontal overflow.
      await mPage.goto(`${server.url}/#/d/${docRef}`, { waitUntil: "networkidle" });
      await mPage.getByRole("button", { name: `More actions for ${docRef}` }).click();
      await mPage.getByRole("menuitem", { name: "Public preview" }).click();
      await mPage.getByRole("link", { name: "Open plain-text .txt preview" }).waitFor();
      const mobileOverflow = await mPage.evaluate(() => {
        const { document } = (globalThis as unknown as BrowserGlobals);
        return document.documentElement.scrollWidth - document.documentElement.clientWidth;
      });
      expect(mobileOverflow).toBeLessThanOrEqual(0);

      // Fetching the discovered `.txt` URL serves the plain-text RFC memo directly.
      const txtRes = await fetch(txtHref!);
      expect(txtRes.status).toBe(200);
      expect(txtRes.headers.get("content-type")).toBe("text/plain; charset=utf-8");
      const txtBody = await txtRes.text();
      expect(txtBody).toContain("PIER PUBLIC MEMO");
      expect(txtBody).toContain("Title:   Harbour Print Specification");
      expect(txtBody).toContain("Author:  Pier Maritime Press");

      // 2. Return to `DocPage` reading view: wait for the attached PNG `<img>` to load, verify colophon is hidden on screen, then shown in `@media print`.
      await page.getByRole("button", { name: "Back to Doc" }).click();
      await page.locator("[data-doc-article]").waitFor();
      await page.locator('.doc-prose img[alt="harbour_chart.png"]').waitFor();

      const screenColophonDisplay = await page
        .locator("[data-doc-colophon]")
        .evaluate((el) => (globalThis as unknown as BrowserGlobals).getComputedStyle(el as unknown as ElementLike).display);
      expect(screenColophonDisplay).toBe("none");

      // Activate `@media print` while OS dark mode is active to ensure paper ink overrides dark-mode light text.
      await page.emulateMedia({ media: "print", colorScheme: "dark" });

      const docPrintMetrics = await page.evaluate(() => {
        const { document, getComputedStyle } = globalThis as unknown as BrowserGlobals;
        const displayOf = (selector: string): string | null => {
          const el = document.querySelector(selector);
          return el === null ? null : getComputedStyle(el).display;
        };
        const rootStyle = getComputedStyle(document.getElementById("root")!);
        const bodyStyle = getComputedStyle(document.body);
        const articleStyle = getComputedStyle(document.querySelector("[data-doc-article]")!);
        const proseStyle = getComputedStyle(document.querySelector(".doc-prose")!);
        const h2Style = getComputedStyle(document.querySelector(".doc-prose h2")!);
        const preStyle = getComputedStyle(document.querySelector(".doc-prose pre")!);
        const tableStyle = getComputedStyle(document.querySelector(".doc-prose table")!);
        const colophon = document.querySelector("[data-doc-colophon]")!;
        const colophonStyle = getComputedStyle(colophon);

        return {
          sidebar: displayOf('nav[aria-label="Conversations"]'),
          mobileNav: displayOf("[data-mobile-bottom-nav]"),
          toolbar: displayOf("[data-doc-toolbar]"),
          tocTop: displayOf(".doc-toc-top"),
          tocSide: displayOf(".doc-toc-side"),
          comments: displayOf("#doc-comments"),
          mastheadActions: displayOf("[data-doc-masthead-actions]"),
          inlineCommentButton: displayOf('.doc-prose button[aria-label^="Jump to comment"]'),
          headingCopyButton: displayOf('.doc-prose button[aria-label^="Copy link to"]'),
          attachmentButton: displayOf('.doc-prose button[title="Preview harbour_chart.png"]'),
          attachmentImg: displayOf('.doc-prose img[alt="harbour_chart.png"]'),
          rootPosition: rootStyle.position,
          rootOverflow: rootStyle.overflow,
          articleOverflowY: articleStyle.overflowY,
          bodyBg: bodyStyle.backgroundColor,
          proseColor: proseStyle.color,
          proseFontFamily: proseStyle.fontFamily,
          h2BreakAfter: h2Style.breakAfter || h2Style.pageBreakAfter,
          preWhiteSpace: preStyle.whiteSpace,
          preBreakInside: preStyle.breakInside || preStyle.pageBreakInside,
          tableDisplay: tableStyle.display,
          tableBreakInside: tableStyle.breakInside || tableStyle.pageBreakInside,
          colophonDisplay: colophonStyle.display,
          colophonText: (colophon.textContent ?? "").trim(),
        };
      });

      expect(docPrintMetrics.sidebar).toBe("none");
      expect(docPrintMetrics.mobileNav).toBe("none");
      expect(docPrintMetrics.toolbar).toBe("none");
      expect(docPrintMetrics.tocTop).toBe("none");
      expect(docPrintMetrics.tocSide).toBe("none");
      expect(docPrintMetrics.comments).toBe("none");
      expect(docPrintMetrics.mastheadActions).toBe("none");
      expect(docPrintMetrics.inlineCommentButton).toBe("none");
      expect(docPrintMetrics.headingCopyButton).toBe("none");
      expect(docPrintMetrics.attachmentButton).not.toBe("none");
      expect(docPrintMetrics.attachmentImg).toBe("block");
      expect(docPrintMetrics.rootPosition).toBe("static");
      expect(docPrintMetrics.rootOverflow).toBe("visible");
      expect(docPrintMetrics.articleOverflowY).toBe("visible");
      expect(docPrintMetrics.bodyBg).toBe("rgb(255, 255, 255)");
      expect(docPrintMetrics.proseColor).toBe("rgb(17, 17, 17)");
      expect(docPrintMetrics.proseFontFamily.toLowerCase()).toContain("pingfang sc");
      expect(docPrintMetrics.h2BreakAfter).toBe("avoid");
      expect(docPrintMetrics.preWhiteSpace).toBe("pre-wrap");
      expect(docPrintMetrics.preBreakInside).toBe("avoid");
      expect(docPrintMetrics.tableDisplay).toBe("table");
      expect(docPrintMetrics.tableBreakInside).toBe("avoid");
      expect(docPrintMetrics.colophonDisplay).toBe("block");
      expect(docPrintMetrics.colophonText).toBe(`${docRef} · v2 · settled · ${expectedDate}`);

      // 3. Visit `/p/:token` HTML page: verify View-Source lighthouse comment and `@media print` paper layout + colophon.
      const publicHtmlUrl = txtHref!.slice(0, -4);
      const rawHtml = await (await fetch(publicHtmlUrl)).text();
      expect(rawHtml.startsWith("<!doctype html>\n<!--\n")).toBe(true);
      expect(rawHtml).toContain("Pier public memo · append .txt for plain text");

      await page.emulateMedia({ media: "screen", colorScheme: "light" });
      await page.goto(publicHtmlUrl, { waitUntil: "domcontentloaded" });
      expect(await page.locator(".pub-colophon").textContent()).toContain("Plain-text twin: append .txt to this URL");

      await page.emulateMedia({ media: "print", colorScheme: "dark" });
      const publicPrintMetrics = await page.evaluate(() => {
        const { document, getComputedStyle } = globalThis as unknown as BrowserGlobals;
        const displayOf = (selector: string): string | null => {
          const el = document.querySelector(selector);
          return el === null ? null : getComputedStyle(el).display;
        };
        const bodyStyle = getComputedStyle(document.body);
        const h2Style = getComputedStyle(document.querySelector(".pub-body h2")!);
        const preStyle = getComputedStyle(document.querySelector(".pub-body pre")!);
        const tableStyle = getComputedStyle(document.querySelector(".pub-body table")!);
        const colophon = document.querySelector(".pub-colophon")!;
        const printSpan = document.querySelector(".pub-colophon-print")!;

        return {
          tocSide: displayOf(".pub-toc-side"),
          tocMobile: displayOf(".pub-toc-mobile"),
          screenHint: displayOf(".pub-colophon-screen"),
          printSpanDisplay: getComputedStyle(printSpan).display,
          colophonDisplay: getComputedStyle(colophon).display,
          printColophonText: `Pier public memo${printSpan.textContent ?? ""}`,
          bodyBg: bodyStyle.backgroundColor,
          bodyColor: bodyStyle.color,
          h2BreakAfter: h2Style.breakAfter || h2Style.pageBreakAfter,
          preWhiteSpace: preStyle.whiteSpace,
          preBreakInside: preStyle.breakInside || preStyle.pageBreakInside,
          tableDisplay: tableStyle.display,
          tableBreakInside: tableStyle.breakInside || tableStyle.pageBreakInside,
        };
      });

      expect(publicPrintMetrics.tocSide).toBe("none");
      expect(publicPrintMetrics.tocMobile).toBe("none");
      expect(publicPrintMetrics.screenHint).toBe("none");
      expect(publicPrintMetrics.printSpanDisplay).toBe("inline");
      expect(publicPrintMetrics.colophonDisplay).toBe("block");
      expect(publicPrintMetrics.printColophonText).toBe(
        "Pier public memo · Harbour Print Specification · Pier Maritime Press",
      );
      expect(publicPrintMetrics.bodyBg).toBe("rgb(255, 255, 255)");
      expect(publicPrintMetrics.bodyColor).toBe("rgb(17, 17, 17)");
      expect(publicPrintMetrics.h2BreakAfter).toBe("avoid");
      expect(publicPrintMetrics.preWhiteSpace).toBe("pre-wrap");
      expect(publicPrintMetrics.preBreakInside).toBe("avoid");
      expect(publicPrintMetrics.tableDisplay).toBe("table");
      expect(publicPrintMetrics.tableBreakInside).toBe("avoid");
    } finally {
      await desktop.close();
      await mobile.close();
    }
  }, 60_000);
});
