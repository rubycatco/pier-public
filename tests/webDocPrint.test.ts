/**
 * End-to-end WebKit verification for the `@media print` RFC-memo paper stylesheet on
 * `DocPage` (`#/d/D-n`) (T-173).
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

describeWeb("A Doc's @media print RFC-memo paper styles in WebKit", () => {
  it("prints a crisp chrome-free paper layout with a colophon on DocPage", async ({ web }) => {
    const { api, browser, server, signIn, workspace } = web;

    const markdown = [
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
        content: markdown,
      },
    );
    const docRef = created.doc.ref;

    // Upload a real PNG attachment to the Doc and embed it in an appendix section so
    // `DocPage` renders `<AttachmentImage>` (an `<img>` inside a preview `<button>`).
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
        content: `${markdown}\n\n## 4. Attached Chart\n\n${attached.attachment.markdown}`,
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
    await api("POST", "/api/docs", { title: "Print references", content: `See ${docRef} for the full report.` });

    const desktop = await browser.newContext({ viewport: { width: 1280, height: 800 }, serviceWorkers: "block" });
    const page = await desktop.newPage();
    try {
      await signIn(page);

      // Wait for the attached PNG `<img>` to load, verify the colophon is hidden on screen, then shown in `@media print`.
      await page.goto(`${server.url}/#/d/${docRef}`, { waitUntil: "networkidle" });
      await page.locator("[data-doc-article]").waitFor();

      await page.locator('.doc-prose img[alt="harbour_chart.png"]').waitFor();

      await page.locator("[data-doc-masthead] [data-references-entry]").waitFor();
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
          references: displayOf("[data-doc-masthead] [data-references-entry]"),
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
      // Desktop does not mount the mobile bottom bar at all (T-1747); verify print hides it on a phone viewport below.
      expect(docPrintMetrics.mobileNav).toBeNull();
      expect(docPrintMetrics.toolbar).toBe("none");
      expect(docPrintMetrics.tocTop).toBe("none");
      expect(docPrintMetrics.tocSide).toBe("none");
      expect(docPrintMetrics.comments).toBe("none");
      expect(docPrintMetrics.references).toBe("none");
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

      // On a phone viewport, MobileBottomNav mounts and `@media print` still hides it.
      await page.setViewportSize({ width: 375, height: 812 });
      await expect
        .poll(() =>
          page.evaluate(() => {
            const { document, getComputedStyle } = globalThis as unknown as BrowserGlobals;
            const el = document.querySelector("[data-mobile-bottom-nav]");
            return el === null ? null : getComputedStyle(el).display;
          }),
        )
        .toBe("none");

      // The notices over the page's header stay off the paper too, on a phone and on a desktop.
      const lost = page.getByText("The connection to the server is lost.");
      await desktop.setOffline(true);
      for (const width of [375, 1280]) {
        await page.setViewportSize({ width, height: 812 });
        await lost.waitFor({ state: "attached" });
        await expect.poll(() => lost.isVisible(), { message: `at ${width} px` }).toBe(false);
      }
    } finally {
      await desktop.close();
    }
  }, 60_000);
});
