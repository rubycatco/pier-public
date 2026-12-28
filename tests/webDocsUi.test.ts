/**
 * End-to-end WebKit verification for the polished `Docs` index (`#/docs`) and
 * `DocPage` (`#/d/D-n`) UI & UX (T-132):
 *
 * 1. `Docs` index: empty-workspace inline creation card -> collapses behind `New Doc`
 *    once Docs exist (`Escape` closes and restores focus), Home channel picker on create,
 *    default `Active` filter hiding `archived` Docs, instant search (`Escape` clears),
 *    `Unread` pill, `Pinned` top grouping without duplicate links, `Recently updated` vs
 *    `Newest` sort, `j`/`k` row focus navigation, and `>= 44px` mobile targets at `375x812`
 *    with the filters on three lines (T-355).
 * 2. `DocPage`: Document Masthead (conditional serif title, Home channel link, contributors
 *    from `created_by` + `blocks`, `Resume draft` / `Discard draft` banner), live prose
 *    selection -> `Comment` opening a popup beside the passage while `Comments` stays collapsed,
 *    dismissible attached-quote card, `Draft` pill toggle, and `⌘/Ctrl+Enter` submission
 *    (yielding to `@` mention completion when open).
 */

import { expect } from "vitest";

import * as schema from "../packages/server/src/db/schema.ts";
import {
  createActor,
  createConversation,
  setDocStatus,
  type TestActor,
} from "../packages/server/src/db/testing.ts";
import { seedNewerDocs, seedUnreadTasks } from "../packages/server/src/docs/testing.ts";

import { asGuide } from "./web/docWriting.ts";
import { describeWeb, webTest as it } from "./web/harness.ts";

/** The vertical middle of a bounding box, to tell which line of the wrapped filters something sits on. */
function middle(box: { y: number; height: number } | null): number {
  return (box?.y ?? 0) + (box?.height ?? 0) / 2;
}

describeWeb("Polished Docs index and DocPage reading/commenting UX in WebKit", () => {
  let teammate: TestActor;
  let reviewerAgent: TestActor;
  let publicChannel = "";
  let privateChannelName = "";

  it.beforeAll(async ({ web }) => {
    const { database, workspace } = web;
    const extras = await database.db.transaction(async (tx) => {
      const human = await createActor(tx, "human", { role: "member", displayName: "Keel" });
      const agent = await createActor(tx, "agent", { displayName: "Tibo" });
      await tx.insert(schema.conversationMembers).values([
        { conversationId: workspace.channelId, actorId: human.id },
        { conversationId: workspace.channelId, actorId: agent.id },
      ]);
      const secret = await createConversation(
        tx,
        { kind: "private", name: `priv-${workspace.channelName}` },
        [workspace.ownerId, human.id, agent.id],
      );
      return { human, agent, secretName: secret.name! };
    });
    teammate = extras.human;
    reviewerAgent = extras.agent;
    publicChannel = `#${workspace.channelName}`;
    privateChannelName = extras.secretName;
  }, 60_000);

  it("begins the first Doc from an empty list, supports search/status/unread filters, pinned grouping, j/k stepping, Masthead draft resume, and commenting on a selection with Cmd/Ctrl+Enter", async ({ web }) => {
    const { api, browser, database, server, signIn, workspace } = web;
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

      // 1. Empty workspace on `#/docs`: `New Doc` opens an empty page, on which the Home channel can be chosen.
      await page.goto(`${server.url}/#/docs`, { waitUntil: "networkidle" });
      await page.getByText("No Docs yet. Press New Doc and start writing.").waitFor();
      await page.getByRole("button", { name: "New Doc" }).click();
      await page.getByRole("combobox", { name: "Who can see the Doc" }).click();
      await page.getByRole("option", { name: `Seen in #${privateChannelName}` }).click();
      const titleInput = page.getByRole("textbox", { name: "Name of the Doc" });
      await titleInput.fill("Private Runbook Without Leading H1");

      await expect.poll(() => page.url()).toContain("#/d/D-1");
      const d1Ref = "D-1";
      // Verify D-1 landed in the selected private Home channel and shows its Masthead title (since body is empty).
      const masthead = page.locator("[data-doc-masthead]");
      await masthead.waitFor();
      expect((await masthead.textContent()) ?? "").toContain(privateChannelName);
      expect(await titleInput.inputValue()).toBe("Private Runbook Without Leading H1");

      // Seed body on D-1 (starting directly with prose), plus D-2 (with leading H1, settled & pinned) and D-3 (archived).
      await api(
        "PUT",
        `/api/docs/${d1Ref}/content`,
        {
          base_version: 1,
          content: "First paragraph by owner.\n\nSecond paragraph to quote during review.",
        },
        workspace.owner.token,
      );
      await api(
        "POST",
        `/api/docs/${d1Ref}/edits`,
        {
          edits: [{ old_text: "Second paragraph to quote during review.", new_text: "Second paragraph refined by agent for quoting." }],
        },
        reviewerAgent.token,
      );

      const d2 = (
        await api<{ doc: { id: string; ref: string } }>(
          "POST",
          "/api/docs",
          {
            title: "Dogfooding Guide",
            home: publicChannel,
            content: `# Dogfooding Guide\n\n> **Status**: kept up / Conclusion: ${"read this before changing anything, ".repeat(4)}/ Next: nothing\n\n## Rules\n\nKeep changes reversible.`,
          },
          teammate.token,
        )
      ).doc;
      await api("PATCH", `/api/docs/${d2.ref}`, { status: "settled" }, teammate.token);
      await api("POST", `/api/conversations/${encodeURIComponent(d2.ref)}/pin`, { pinned: true });

      const d3 = (
        await api<{ doc: { id: string; ref: string } }>("POST", "/api/docs", {
          title: "Archived Prototype Notes",
          home: publicChannel,
          content: "Old prototype.",
        })
      ).doc;
      await setDocStatus(database.db, d3.id, "archived");

      // Teammate posts an @owner comment on D-2 so D-2 has unread attention.
      await api(
        "POST",
        `/api/docs/${d2.ref}/comments`,
        { body: `@${workspace.owner.handle} Please verify this settled guide.` },
        teammate.token,
      );

      // 2. Return to `#/docs`: archived D-3 is hidden under `Active`, pinned D-2 sits in `Pinned` without duplicate rows, and `j`/`k` steps focus.
      await page.goto(`${server.url}/#/docs`, { waitUntil: "networkidle" });
      await page.waitForSelector('input[aria-label="Search Docs"]');

      // T-557: a Doc's status line shows under its title on one line, as plain text; a Doc without one shows none.
      const d2StatusLine = page.locator(`main a[data-doc-row="${d2.ref}"] [data-doc-row-status-line]`);
      expect(await d2StatusLine.textContent()).toMatch(/^Status: kept up \/ Conclusion: read this before/);
      expect((await d2StatusLine.boundingBox())?.height).toBeLessThan(24);
      expect(await page.locator(`main a[data-doc-row="${d1Ref}"] [data-doc-row-status-line]`).count()).toBe(0);
      // T-1142: on a wide list each row marks its status before its title, and the times line up in one column.
      expect(await page.locator(`main a[data-doc-row="${d1Ref}"] > div:first-child > [data-doc-status]`).isVisible()).toBe(true);
      const dTimeX = async (row: string) => (await page.locator(`main a[data-doc-row="${row}"] time:visible`).boundingBox())?.x;
      expect(await dTimeX(d1Ref)).toBe(await dTimeX(d2.ref));

      // Pinned D-2 appears once (under Pinned), active D-1 appears once, archived D-3 is hidden by default.
      expect(await page.locator(`main a[data-doc-row="${d2.ref}"]`).count()).toBe(1);
      expect(await page.locator(`section[aria-label="Pinned Docs"] a[data-doc-row="${d2.ref}"]`).count()).toBe(1);
      expect(await page.locator(`main a[data-doc-row="${d1Ref}"]`).count()).toBe(1);
      expect(await page.locator(`main a[data-doc-row="${d3.ref}"]`).count()).toBe(0);

      // `j` / `k` moves focus across visible rows (Pinned first, then main list).
      await page.keyboard.press("j");
      expect(await page.evaluate('document.activeElement?.getAttribute("data-doc-row")')).toBe(d2.ref);
      await page.keyboard.press("j");
      expect(await page.evaluate('document.activeElement?.getAttribute("data-doc-row")')).toBe(d1Ref);
      await page.keyboard.press("k");
      expect(await page.evaluate('document.activeElement?.getAttribute("data-doc-row")')).toBe(d2.ref);

      // Search hits archived D-3 and offers one-click switch to `Search archived Docs`; Escape clears search.
      const searchInput = page.locator('input[aria-label="Search Docs"]');
      await searchInput.fill("Prototype");
      await page.getByText(/No active Docs match “Prototype”/).waitFor();
      await page.getByRole("button", { name: "Search archived Docs" }).click();
      expect(await page.locator(`main a[data-doc-row="${d3.ref}"]`).count()).toBe(1);

      await searchInput.focus();
      await page.keyboard.press("Escape");
      expect(await searchInput.inputValue()).toBe("");
      await page.getByRole("group", { name: "Filter Docs by status" }).getByRole("button", { name: /^Active\b/ }).click();

      // Unread pill narrows to D-2 and stays aligned with the compact segmented status bar.
      const dStatusGroup = page.getByRole("group", { name: "Filter Docs by status" });
      const dActiveBtn = dStatusGroup.getByRole("button", { name: /^Active\b/ });
      const unreadBtn = page.getByRole("button", { name: /^Unread\b/ });
      const dNewDocBox = await page.getByRole("button", { name: "New Doc" }).boundingBox();
      const dStatusGroupBox = await dStatusGroup.boundingBox();
      const dActiveBtnBox = await dActiveBtn.boundingBox();
      const dUnreadBtnBox = await unreadBtn.boundingBox();
      expect(dNewDocBox?.height).toBeGreaterThanOrEqual(24);
      expect(dNewDocBox?.height).toBeLessThanOrEqual(30);
      expect(dActiveBtnBox?.height).toBeLessThanOrEqual(24);
      expect(dStatusGroupBox?.height).toBeLessThanOrEqual(28);
      expect(Math.abs((dStatusGroupBox?.height ?? 0) - (dUnreadBtnBox?.height ?? 99))).toBeLessThanOrEqual(1);
      // T-2257: the pickers beside the field are as tall as it is.
      const dSearchBox = (await searchInput.boundingBox())!;
      expect(await page.getByRole("combobox", { name: "Sort Docs" }).boundingBox()).toMatchObject({ y: dSearchBox.y, height: dSearchBox.height });
      await unreadBtn.click();
      expect(await page.locator(`main a[data-doc-row="${d2.ref}"]`).count()).toBe(1);
      expect(await page.locator(`main a[data-doc-row="${d1Ref}"]`).count()).toBe(0);
      await unreadBtn.click();

      // 3. Mobile 375x812 `#/docs`: compact header/filter controls, >= 44px Doc rows, and zero horizontal overflow.
      await mPage.goto(`${server.url}/#/docs`, { waitUntil: "networkidle" });
      await mPage.waitForSelector('input[aria-label="Search Docs"]');
      const mNewDocBox = await mPage.getByRole("button", { name: "New Doc" }).boundingBox();
      expect(mNewDocBox?.height).toBeGreaterThanOrEqual(24);
      expect(mNewDocBox?.height).toBeLessThanOrEqual(30);
      const mStatusGroup = mPage.getByRole("group", { name: "Filter Docs by status" });
      const mActivePill = mStatusGroup.getByRole("button", { name: /^Active\b/ });
      const mUnreadPill = mPage.getByRole("button", { name: /^Unread\b/ });
      const mStatusGroupBox = await mStatusGroup.boundingBox();
      const mActivePillBox = await mActivePill.boundingBox();
      expect(mActivePillBox?.height).toBeLessThanOrEqual(24);
      expect(mStatusGroupBox?.height).toBeLessThanOrEqual(28);
      expect((await mPage.locator(`main a[data-doc-row="${d2.ref}"]`).boundingBox())?.height).toBeGreaterThanOrEqual(44);
      expect((await mPage.evaluate("document.documentElement.scrollWidth")) as number).toBeLessThanOrEqual(375);
      // On a phone the status line takes up to two lines, and stays inside its row.
      const mStatusLine = await mPage.locator(`main a[data-doc-row="${d2.ref}"] [data-doc-row-status-line]`).boundingBox();
      const mD2Row = await mPage.locator(`main a[data-doc-row="${d2.ref}"]`).boundingBox();
      expect(mStatusLine?.height).toBeGreaterThan(24);
      expect(mStatusLine?.height).toBeLessThan(44);
      expect((mStatusLine?.x ?? 0) + (mStatusLine?.width ?? 0)).toBeLessThanOrEqual((mD2Row?.x ?? 0) + (mD2Row?.width ?? 0));
      // A row's details that wrap start their next line with a detail, not a dot (T-405); the title follows its number closely.
      // Nor is anything else cut: each detail's first character or icon, and the time at the right, show whole.
      const strayDots = await mPage.evaluate(`Array.from(document.querySelectorAll("main [data-doc-row-details]")).flatMap((clip) => {
        const { left, right } = clip.getBoundingClientRect();
        const parts = Array.from(clip.firstElementChild.children);
        return parts.flatMap((part) => {
          const box = part.getBoundingClientRect();
          if (box.width === 0 && box.height === 0) return [];
          if (box.right > right + 0.5) return ["cut at the right: " + part.textContent];
          const shown = Array.from(part.children).find((child) => child.getAttribute("aria-hidden") !== "true" && !child.classList.contains("sr-only"));
          if (shown !== undefined && shown.getBoundingClientRect().left < left - 0.5) return ["cut at the left: " + part.textContent];
          const dot = part.querySelector(":scope > [aria-hidden='true']");
          if (dot === null || dot.getBoundingClientRect().right <= left) return [];
          const before = parts.slice(0, parts.indexOf(part)).some((other) => Math.abs(other.getBoundingClientRect().top - box.top) < 4);
          return before ? [] : ["dot first: " + part.textContent];
        });
      })`);
      expect(strayDots).toEqual([]);
      // T-901: on a phone the number moves into the details, so the title starts at the row's left edge; the time sits
      // at the right of the details' first line. T-1142: every row marks its status there, working ones too.
      const mD2Title = await mPage.locator(`main a[data-doc-row="${d2.ref}"] [data-doc-row-title]`).boundingBox();
      expect((mD2Title?.x ?? 99) - (mD2Row?.x ?? 0)).toBeLessThanOrEqual(13);
      expect(await mPage.locator(`main a[data-doc-row="${d2.ref}"] [data-doc-row-details]`).textContent()).toContain(d2.ref);
      const mD1Row = mPage.locator(`main a[data-doc-row="${d1Ref}"]`);
      const mD1Time = await mD1Row.locator("time:visible").boundingBox();
      const mD1Details = await mD1Row.locator("[data-doc-row-details]").boundingBox();
      expect(Math.abs((mD1Time?.y ?? 0) - (mD1Details?.y ?? 99))).toBeLessThanOrEqual(2);
      const statusMark = (row: string) => mPage.locator(`main a[data-doc-row="${row}"] [data-doc-row-details] [data-doc-status]`);
      expect(await statusMark(d1Ref).getAttribute("data-doc-status")).toBe("working");
      expect(await statusMark(d2.ref).getAttribute("aria-label")).toBe("Settled");
      expect(await statusMark(d2.ref).isVisible()).toBe(true);
      // T-355, T-901: search, Unread and Filter share a line, the status tabs the next; Filter opens the pickers between them.
      const mSearchBox = await mPage.getByRole("searchbox", { name: "Search Docs" }).boundingBox();
      const mFilter = mPage.getByRole("button", { name: "Filter", exact: true });
      // T-2257: Unread and Filter are as tall as the field, also on an iPhone, which gives its text a taller line than asked.
      const mSearch = mPage.getByRole("searchbox", { name: "Search Docs" });
      const mSpans = () => Promise.all([mSearch, mUnreadPill, mFilter].map(async (part) => {
        const box = (await part.boundingBox())!;
        return [box.y, box.height];
      }));
      const fieldSpan = [mSearchBox!.y, mSearchBox!.height];
      expect(await mSpans()).toEqual([fieldSpan, fieldSpan, fieldSpan]);
      await mSearch.evaluate((field) => { field.style.lineHeight = "22px"; });
      const [tall, ...beside] = await mSpans();
      expect(tall![1]).toBe(32);
      expect(beside).toEqual([tall, tall]);
      // A finger has 44px of height on each, past the edges they are drawn with.
      for (const button of [mUnreadPill, mFilter]) {
        expect(await button.evaluate((node) => {
          const { left, top, width, height } = node.getBoundingClientRect();
          return [-21, 21].map((from) => node.contains(node.ownerDocument.elementFromPoint(left + width / 2, top + height / 2 + from)));
        })).toEqual([true, true]);
      }
      await mSearch.evaluate((field) => { field.style.lineHeight = ""; });
      expect(await mPage.getByRole("combobox", { name: "Sort Docs" }).isVisible()).toBe(false);
      expect((mStatusGroupBox?.y ?? 999) - (mSearchBox?.y ?? 0)).toBeLessThanOrEqual(50);
      await mFilter.click();
      expect(await mFilter.getAttribute("aria-expanded")).toBe("true");
      expect(await mSpans()).toEqual([fieldSpan, fieldSpan, fieldSpan]);
      const mSortBox = await mPage.getByRole("combobox", { name: "Sort Docs" }).boundingBox();
      const mHomeBox = await mPage.getByRole("combobox", { name: "Filter Docs by Home channel" }).boundingBox();
      const mOpenStatusBox = await mStatusGroup.boundingBox();
      expect(Math.abs(middle(mHomeBox) - middle(mSortBox))).toBeLessThanOrEqual(2);
      expect(middle(mSortBox)).toBeGreaterThan(middle(mSearchBox) + 20);
      expect(middle(mOpenStatusBox)).toBeGreaterThan(middle(mSortBox) + 20);
      expect((mOpenStatusBox?.y ?? 999) - (mSearchBox?.y ?? 0)).toBeLessThanOrEqual(90);

      // 4. `DocPage` Masthead title deduplication, multi-contributor byline, and unsaved draft Resume/Discard banner.
      await page.goto(`${server.url}/#/d/${d2.ref}`, { waitUntil: "networkidle" });
      await page.waitForSelector(`article[aria-label="Text of ${d2.ref}"]`);
      // D-2 starts with `# Dogfooding Guide`, so Masthead suppresses a duplicate serif title.
      expect(await page.locator("[data-doc-masthead-title]").count()).toBe(0);

      await page.goto(`${server.url}/#/d/${d1Ref}`, { waitUntil: "networkidle" });
      await page.waitForSelector(`article[aria-label="Text of ${d1Ref}"]`);
      // D-1 starts directly with prose, so Masthead shows its serif title AND both contributors (@owner, @reviewerAgent).
      expect(await titleInput.inputValue()).toBe("Private Runbook Without Leading H1");
      const d1MastheadText = (await page.locator("[data-doc-masthead]").textContent()) ?? "";
      expect(d1MastheadText).toContain(`@${workspace.owner.handle}`);
      expect(d1MastheadText).toContain(`@${reviewerAgent.handle}`);

      // Create an unsaved edit draft on D-1, return to reading view -> Masthead shows `Resume draft` / `Discard draft`
      // and `#/docs` shows the `draft` badge on D-1's row.
      // A guide is saved by hand, so its draft stays one.
      await asGuide(api, d1Ref, privateChannelName);
      await page.getByRole("button", { name: /^Edit$/ }).click();
      const cmSelector = `.cm-content[aria-label="Text of ${d1Ref}"]`;
      await page.locator(cmSelector).waitFor();
      await page.evaluate(`(() => {
        const el = document.querySelector(${JSON.stringify(cmSelector)});
        el.focus();
      })()`);
      await page.keyboard.insertText("Unsaved prefix — ");

      await page.goto(`${server.url}/#/docs`, { waitUntil: "networkidle" });
      expect((await page.locator(`main a[data-doc-row="${d1Ref}"]`).textContent()) ?? "").toContain("draft");

      await page.goto(`${server.url}/#/d/${d1Ref}`, { waitUntil: "networkidle" });
      const draftBanner = page.locator("[data-doc-draft-banner]");
      await draftBanner.waitFor();
      await draftBanner.getByRole("button", { name: "Resume draft" }).click();
      await page.locator(cmSelector).waitFor();
      expect(await page.evaluate(`document.querySelector(${JSON.stringify(cmSelector)})?.textContent ?? ""`)).toContain(
        "Unsaved prefix — ",
      );

      // Navigate back to reading view and click `Discard draft` from the Masthead banner.
      await page.goto(`${server.url}/#/docs`, { waitUntil: "networkidle" });
      await page.goto(`${server.url}/#/d/${d1Ref}`, { waitUntil: "networkidle" });
      await draftBanner.getByRole("button", { name: "Discard draft" }).click();
      await expect.poll(async () => await draftBanner.count()).toBe(0);

      // 5. Start with empty Comments collapsed on desktop, select prose text -> `Comment` beside it opens a popup with the quote,
      //    toggles `Draft`, and submits via `Meta+Enter` (after yielding to `@` mention). Comments stays collapsed.
      const commentsAside = page.locator("#doc-comments");
      await expect.poll(async () => await commentsAside.isVisible()).toBe(false);

      await page.evaluate(`(() => {
        const p = [...document.querySelectorAll('.doc-prose p')].find((el) => el.textContent.includes('refined by agent'));
        if (!p) throw new Error('Target paragraph missing');
        const range = document.createRange();
        range.selectNodeContents(p);
        const sel = window.getSelection();
        sel.removeAllRanges();
        sel.addRange(range);
        document.dispatchEvent(new Event('selectionchange'));
      })()`);

      const commentOnSelection = page.getByRole("region", { name: "Selection actions" }).getByRole("button", { name: "Comment", exact: true });
      await commentOnSelection.waitFor();
      await commentOnSelection.click();

      const popup = page.getByRole("dialog", { name: "Comment on the passage" });
      const attachedQuoteCard = popup.locator("[data-doc-attached-quote]");
      await attachedQuoteCard.waitFor();
      expect((await attachedQuoteCard.textContent()) ?? "").toContain("Second paragraph refined by agent for quoting.");
      expect(await page.evaluate('document.activeElement?.getAttribute("aria-label")')).toBe("New comment");
      expect(await commentsAside.isVisible()).toBe(false);

      // Toggle Draft pill ON, type `@` to verify Enter picks mention instead of submitting prematurely, then `Meta+Enter` saves draft!
      const draftPill = popup.getByRole("button", { name: "Draft", exact: true });
      await draftPill.click();
      expect(await draftPill.getAttribute("aria-pressed")).toBe("true");

      const commentBox = popup.locator('textarea[aria-label="New comment"]');
      await commentBox.pressSequentially(`@${reviewerAgent.handle.slice(0, 3)}`);
      await popup.getByRole("listbox", { name: "Mention" }).waitFor();
      await page.keyboard.press("Enter");
      expect(await commentBox.inputValue()).toBe(`@${reviewerAgent.handle} `);

      await commentBox.pressSequentially("Looks solid — saving as draft via shortcut.");
      await commentBox.press("Meta+Enter");

      await popup.waitFor({ state: "detached" });
      await page.getByRole("button", { name: /^Comments\b/ }).click();
      await expect
        .poll(async () => (await commentsAside.textContent()) ?? "")
        .toContain("1 draft comment, seen only by you.");
      expect(await commentsAside.locator('textarea[aria-label="New comment"]').inputValue()).toBe("");

      // 6. Unpinned unread Doc (`D-1`) stays visible and filterable under `Unread` on `#/docs` even when pushed past
      //    both 200 newer Docs AND 200 newer unread Tasks (which evict unpinned Docs from default `/api/inbox`).
      await page.goto(`${server.url}/#/docs`, { waitUntil: "networkidle" });
      await seedNewerDocs(database.db, teammate.id, 201);
      // Publish the last filler Doc through the API so connected clients refresh the over-limit list.
      await api("POST", "/api/docs", { title: "Overflow Doc 201", content: "Filler." }, teammate.token);
      await api(
        "POST",
        `/api/docs/${d1Ref}/comments`,
        { body: `@${workspace.owner.handle} Unpinned comment past 200 Docs and 200 unread Tasks.` },
        teammate.token,
      );
      await new Promise((resolve) => setTimeout(resolve, 10));
      await seedUnreadTasks(database.db, workspace.ownerId, reviewerAgent.id, 202);

      await page.reload({ waitUntil: "networkidle" });
      const overflowUnreadPill = page.getByRole("button", { name: /^Unread\b/ });
      await overflowUnreadPill.waitFor();
      await overflowUnreadPill.click();
      const overflowD1Row = page.locator(`main a[data-doc-row="${d1Ref}"]`);
      await overflowD1Row.waitFor();
      expect((await overflowD1Row.locator('[aria-label*="unread"]').textContent())?.trim()).toContain("@");
    } finally {
      await desktop.close();
      await mobile.close();
    }
  }, 60_000);
});
