/**
 * End-to-end WebKit verification for Doc body editing drafts and Cancel confirmation (T-117):
 *
 * 1. Unsaved Doc edits survive navigating away (sidebar channel, Task reference link, Back)
 *    and full page reloads (iOS Home Screen PWA eviction), while clean editors exit on Cancel
 *    immediately without confirmation or storage writes.
 * 2. Dirty or resumed drafts prompt inline before Cancel discards changes (`Keep editing` /
 *    `Escape` retains the draft and restores focus; `Discard changes` clears it).
 * 3. Resuming a draft after others publish newer Doc versions keeps the original `base_version`,
 *    displays the existing merge status banner, three-way merges non-conflicting blocks, and
 *    routes same-block edits through the existing conflict chooser.
 * 4. Saving clears the draft only when the stored `{ baseVersion, content }` still matches the
 *    submitted snapshot (leaving after clicking Save and typing newer text B before A's response
 *    returns preserves B), and concurrent tabs editing different Docs preserve both drafts.
 * 5. Sign-out and account switches wipe persisted
 *    Doc edit drafts so the next user never sees the previous user's draft.
 */

import type { Page } from "playwright";
import { expect } from "vitest";

import * as schema from "../packages/server/src/db/schema.ts";
import { createActor, type TestActor } from "../packages/server/src/db/testing.ts";

import { asGuide } from "./web/docWriting.ts";
import { describeWeb, type WebApi, webTest as it } from "./web/harness.ts";

const activeElementText = (page: Page): Promise<string | undefined> =>
  page.evaluate("document.activeElement?.textContent?.trim()") as Promise<string | undefined>;

const getStoredDocDrafts = (page: Page, actorId: string): Promise<string | null> =>
  page.evaluate((mine) => Object.entries(localStorage).find(([name]) => name.startsWith(mine))?.[1] ?? null, `pier.newDocDrafts.${actorId}:EDIT:`);

async function replaceEditorText(page: Page, docRef: string, nextText: string): Promise<void> {
  const selector = `.cm-content[aria-label="Text of ${docRef}"]`;
  await page.locator(selector).focus();
  await page.keyboard.press("ControlOrMeta+a");
  if (nextText === "") {
    await page.keyboard.press("Backspace");
  } else {
    await page.keyboard.insertText(nextText);
  }
}

async function readEditorText(page: Page, docRef: string): Promise<string> {
  const selector = `.cm-content[aria-label="Text of ${docRef}"]`;
  // The marks are drawn, not shown: what a writer gets who selects and copies everything is the complete Markdown.
  await page.locator(selector).focus();
  await page.keyboard.press("ControlOrMeta+a");
  return (await page.evaluate(`(() => {
    const copied = new DataTransfer();
    document.querySelector(${JSON.stringify(selector)})?.dispatchEvent(new ClipboardEvent("copy", { clipboardData: copied, bubbles: true, cancelable: true }));
    return copied.getData("text/plain");
  })()`)) as string;
}

describeWeb("Doc body editing drafts, merge base preservation, and Cancel confirmation in WebKit", () => {
  let secondHuman: TestActor;
  let channel = "";
  let taskRef = "";

  const createDoc = async (api: WebApi, title: string, content: string): Promise<string> => {
    const created = await api<{ doc: { ref: string } }>("POST", "/api/docs", {
      title,
      content,
      home: channel,
    });
    // A guide: a Doc that saves itself has drafts too, but hardly for longer than a moment (webDocSaves.test.ts).
    await asGuide(api, created.doc.ref);
    return created.doc.ref;
  };

  it.beforeAll(async ({ web }) => {
    const { api, database, workspace } = web;
    secondHuman = await database.db.transaction(async (tx) => {
      const teammate = await createActor(tx, "human", { role: "member" });
      await tx.insert(schema.conversationMembers).values({
        conversationId: workspace.channelId,
        actorId: teammate.id,
      });
      return teammate;
    });

    channel = `#${workspace.channelName}`;
    const createdTask = await api<{ task: { ref: string } }>("POST", "/api/tasks", {
      title: "Linked Task from Doc comment",
      home: channel,
    });
    taskRef = createdTask.task.ref;
  }, 60_000);

  it("preserves drafts across channel/Task navigation and reload, confirms dirty Cancel, and clears on Save or Discard", async ({ web }) => {
    const { api, browser, server, signIn, workspace } = web;
    const initialBody = `# Plan\n\nInitial paragraph referencing ${taskRef}.`;
    const docRef = await createDoc(api, "Navigation & Cancel Spec", initialBody);
    await api("POST", `/api/docs/${docRef}/comments`, { body: `See ${taskRef} for context.` });

    const context = await browser.newContext({ viewport: { width: 1280, height: 800 }, serviceWorkers: "block" });
    const page = await context.newPage();
    try {
      await signIn(page);
      await page.goto(`${server.url}/#/d/${docRef}`);
      const article = page.getByRole("article", { name: `Text of ${docRef}` });
      await article.filter({ hasText: "Initial paragraph" }).waitFor();

      // Clean editor: Cancel exits immediately without confirmation or saving a draft.
      await page.getByRole("button", { name: /^Edit$/ }).click();
      expect(await readEditorText(page, docRef)).toBe(initialBody);
      await page.getByRole("button", { name: /^Cancel$/ }).click();
      expect(await page.getByText("Discard unsaved changes?").count()).toBe(0);
      await page.getByRole("button", { name: /^Edit$/ }).waitFor();
      expect(await getStoredDocDrafts(page, workspace.owner.id)).toBeNull();

      // Edit text, then click a Task link inside the Comments sidebar and a channel in the left sidebar.
      await page.getByRole("button", { name: /^Edit$/ }).click();
      const draftBody = `# Plan\n\nHalf-written draft before checking ${taskRef} and ${channel}.`;
      await replaceEditorText(page, docRef, draftBody);

      await page.locator("#doc-comments").getByRole("link", { name: taskRef }).click();
      await page.locator(`[data-side-pane="docked"][aria-label="Task ${taskRef}"]`).waitFor();
      expect(decodeURIComponent(page.url())).toContain(`/t/${taskRef}`);
      expect(await readEditorText(page, docRef)).toBe(draftBody);

      // Navigate to the channel, then reload the page to simulate iOS Home Screen PWA eviction.
      await page.goto(`${server.url}/#/c/${encodeURIComponent(workspace.channelName)}`);
      await page.reload({ waitUntil: "networkidle" });

      // Return to the Doc: reading view still shows the published version, and clicking Edit resumes the draft.
      await page.goto(`${server.url}/#/d/${docRef}`);
      await expect.poll(async () => (await article.textContent()) ?? "").toContain("Initial paragraph");
      await page.getByRole("button", { name: /^Edit$/ }).click();
      expect(await readEditorText(page, docRef)).toBe(draftBody);

      // Resumed draft without further typing still asks for confirmation on Cancel; Escape keeps editing and restores focus.
      await page.setViewportSize({ width: 375, height: 812 });
      await page.getByRole("button", { name: /^Cancel$/ }).click();
      await page.getByText("Discard unsaved changes?").waitFor();
      const horizontalOverflow = await page.evaluate(
        "document.documentElement.scrollWidth - document.documentElement.clientWidth",
      );
      expect(horizontalOverflow).toBeLessThanOrEqual(0);
      await page.setViewportSize({ width: 1280, height: 800 });
      await page.keyboard.press("Escape");
      expect(await page.getByText("Discard unsaved changes?").count()).toBe(0);
      expect(await activeElementText(page)).toBe("Cancel");
      expect(await readEditorText(page, docRef)).toBe(draftBody);

      // Confirming Discard clears the draft and returns to clean published v1.
      await page.getByRole("button", { name: /^Cancel$/ }).click();
      await page.getByRole("button", { name: /^Discard changes$/ }).click();
      await page.getByRole("button", { name: /^Edit$/ }).waitFor();

      await page.getByRole("button", { name: /^Edit$/ }).click();
      expect(await readEditorText(page, docRef)).toBe(initialBody);

      // Saving a new edit publishes v2 and clears the persisted draft.
      const savedBody = "# Plan\n\nPublished v2 paragraph.";
      await replaceEditorText(page, docRef, savedBody);
      await page.getByRole("button", { name: /^Save$/ }).click();
      await page.locator(".doc-editor").waitFor({ state: "detached" });
      await expect.poll(async () => (await article.textContent()) ?? "").toContain("Published v2 paragraph.");
      expect(await getStoredDocDrafts(page, workspace.owner.id)).toBeNull();
    } finally {
      await context.close();
    }
  }, 45_000);

  it("resumes old-version drafts with the merge banner, three-way merges or resolves conflicts, and preserves newer edits written while Save is in flight or in another tab", async ({ web }) => {
    const { api, browser, server, signIn } = web;
    const mergeDocRef = await createDoc(api, "Three-Way Merge Draft Spec", "# Architecture\n\nIntro v1.\n\n## Footer\n\nFooter v1.");
    const secondDocRef = await createDoc(api, "Sibling Tab Doc", "# Sibling\n\nOriginal sibling.");

    const context = await browser.newContext({ viewport: { width: 1280, height: 800 }, serviceWorkers: "block" });
    const page = await context.newPage();
    try {
      await signIn(page);
      await page.goto(`${server.url}/#/d/${mergeDocRef}`);

      // Start editing v1, modify the Intro block, and leave.
      await page.getByRole("button", { name: /^Edit$/ }).click();
      await replaceEditorText(page, mergeDocRef, "# Architecture\n\nIntro edited in v1 draft.\n\n## Footer\n\nFooter v1.");
      await page.goto(`${server.url}/#/docs`);

      // Meanwhile, teammate publishes v2 touching only Footer.
      await api(
        "POST",
        `/api/docs/${mergeDocRef}/edits`,
        { edits: [{ old_text: "Footer v1.", new_text: "Footer updated in v2 by teammate." }] },
        secondHuman.token,
      );

      // Re-entering Edit restores the v1 draft and shows the existing stale-base merge notice.
      await page.goto(`${server.url}/#/d/${mergeDocRef}`);
      const article = page.getByRole("article", { name: `Text of ${mergeDocRef}` });
      await expect.poll(async () => (await article.textContent()) ?? "").toContain("Footer updated in v2 by teammate.");
      await page.getByRole("button", { name: /^Edit$/ }).click();
      await expect
        .poll(async () => (await page.getByRole("status").textContent()) ?? "")
        .toContain(`${mergeDocRef} changed while you were editing (it is at version 2). Saving merges your changes with those.`);
      expect(await readEditorText(page, mergeDocRef)).toBe(
        "# Architecture\n\nIntro edited in v1 draft.\n\n## Footer\n\nFooter v1.",
      );

      // Saving submits base_version: 1, cleanly merging both Intro and Footer into v3.
      await page.getByRole("button", { name: /^Save$/ }).click();
      await page.locator(".doc-editor").waitFor({ state: "detached" });
      await expect.poll(async () => (await article.textContent()) ?? "").toContain("Intro edited in v1 draft.");
      expect((await article.textContent()) ?? "").toContain("Footer updated in v2 by teammate.");

      // Same-block conflict path: start draft on v3, teammate edits the same Intro block to v4, resume and resolve conflict.
      await page.getByRole("button", { name: /^Edit$/ }).click();
      await replaceEditorText(
        page,
        mergeDocRef,
        "# Architecture\n\nOwner v3 draft intro.\n\n## Footer\n\nFooter updated in v2 by teammate.",
      );
      await page.goto(`${server.url}/#/docs`);
      await api(
        "POST",
        `/api/docs/${mergeDocRef}/edits`,
        { edits: [{ old_text: "Intro edited in v1 draft.", new_text: "Teammate conflicting v4 intro." }] },
        secondHuman.token,
      );

      await page.goto(`${server.url}/#/d/${mergeDocRef}`);
      await page.getByRole("button", { name: /^Edit$/ }).click();
      await expect.poll(async () => (await page.getByRole("status").textContent()) ?? "").toContain("it is at version 4");
      await page.getByRole("button", { name: /^Save$/ }).click();
      await page.getByRole("region", { name: "Conflicts" }).waitFor();
      const mine = page.getByRole("radio", { name: "Keep yours" });
      await mine.check();
      await page.locator(".cm-content").focus();
      await page.keyboard.press("ControlOrMeta+s");
      expect(await mine.isChecked()).toBe(true);
      await page.getByRole("button", { name: "Save with these choices" }).click();
      await page.locator(".doc-editor").waitFor({ state: "detached" });
      await expect.poll(async () => (await article.textContent()) ?? "").toContain("Owner v3 draft intro.");
      expect((await article.textContent()) ?? "").toContain("Footer updated in v2 by teammate.");

      // Regression (tibo): click Save on draft A, navigate away before response returns, re-enter and write draft B;
      // after A's save resolves, re-entering Edit must still show draft B.
      let interceptedFirstSubmit = false;
      let releaseFirstSubmit: (() => void) | undefined;
      let markFirstSubmitEntered: (() => void) | undefined;
      const firstSubmitEntered = new Promise<void>((resolve) => {
        markFirstSubmitEntered = resolve;
      });
      await page.route(`**/api/docs/${secondDocRef}/content`, async (route) => {
        if (route.request().method() !== "PUT" || interceptedFirstSubmit) {
          await route.continue();
          return;
        }
        interceptedFirstSubmit = true;
        markFirstSubmitEntered?.();
        await new Promise<void>((release) => {
          releaseFirstSubmit = release;
        });
        await route.continue();
      });

      await page.goto(`${server.url}/#/d/${secondDocRef}`);
      await page.getByRole("button", { name: /^Edit$/ }).click();
      await replaceEditorText(page, secondDocRef, "# Sibling\n\nDraft A in flight.");
      await page.getByRole("button", { name: /^Save$/ }).click();
      await firstSubmitEntered;

      // Leave while Save A is still in flight, return immediately, and extend the draft to B.
      await page.goto(`${server.url}/#/docs`);
      await page.goto(`${server.url}/#/d/${secondDocRef}`);
      await page.getByRole("button", { name: /^Edit$/ }).click();
      expect(await readEditorText(page, secondDocRef)).toBe("# Sibling\n\nDraft A in flight.");
      await replaceEditorText(page, secondDocRef, "# Sibling\n\nDraft A in flight.\n\nAdded paragraph B.");

      // Leave to #/docs, let Save A complete on the server, then re-open secondDocRef -> Edit must still hold B!
      await page.goto(`${server.url}/#/docs`);
      releaseFirstSubmit?.();
      await expect
        .poll(async () => (await api<{ doc: { version: number } }>("GET", `/api/docs/${secondDocRef}`)).doc.version)
        .toBe(2);

      await page.goto(`${server.url}/#/d/${secondDocRef}`);
      const secondArticle = page.getByRole("article", { name: `Text of ${secondDocRef}` });
      await expect.poll(async () => (await secondArticle.textContent()) ?? "").toContain("Draft A in flight.");
      await page.getByRole("button", { name: /^Edit$/ }).click();
      expect(await readEditorText(page, secondDocRef)).toBe("# Sibling\n\nDraft A in flight.\n\nAdded paragraph B.");
      await expect.poll(async () => (await page.getByRole("status").textContent()) ?? "").toContain("it is at version 2");

      // Dual-tab concurrent multi-Doc persistence: Tab 2 edits mergeDocRef while Tab 1 holds secondDocRef; both stay intact.
      const tabTwo = await context.newPage();
      await tabTwo.goto(`${server.url}/#/d/${mergeDocRef}`);
      await tabTwo.getByRole("button", { name: /^Edit$/ }).click();
      await replaceEditorText(tabTwo, mergeDocRef, "# Architecture\n\nTab two concurrent draft.");

      const checkTab = await context.newPage();
      await checkTab.goto(`${server.url}/#/d/${secondDocRef}`);
      await checkTab.getByRole("button", { name: /^Edit$/ }).click();
      expect(await readEditorText(checkTab, secondDocRef)).toBe("# Sibling\n\nDraft A in flight.\n\nAdded paragraph B.");
      await checkTab.goto(`${server.url}/#/d/${mergeDocRef}`);
      await checkTab.getByRole("button", { name: /^Edit$/ }).click();
      expect(await readEditorText(checkTab, mergeDocRef)).toBe("# Architecture\n\nTab two concurrent draft.");
    } finally {
      await context.close();
    }
  }, 60_000);

  it("keeps expired Doc edits until sign-out or another person signs in", async ({ web }) => {
    const { api, browser, server, signIn, workspace } = web;
    const docRef = await createDoc(api, "Account Isolation Spec", "# Shared Doc\n\nPublished body.");

    const context = await browser.newContext({ viewport: { width: 1280, height: 800 }, serviceWorkers: "block" });
    const page = await context.newPage();
    try {
      await signIn(page, workspace.owner.token);
      await page.goto(`${server.url}/#/d/${docRef}`);
      await page.getByRole("button", { name: /^Edit$/ }).click();
      await replaceEditorText(page, docRef, "# Shared Doc\n\nOwner secret unsaved draft.");

      expect(await getStoredDocDrafts(page, workspace.owner.id)).toContain("Owner secret unsaved draft.");

      // Simulate session expiration (`401 UNAUTHENTICATED` on `/api/me` during reload).
      let expiredOnce = false;
      await page.route("**/api/me", async (route) => {
        if (expiredOnce) {
          await route.continue();
          return;
        }
        expiredOnce = true;
        await route.fulfill({
          status: 401,
          contentType: "application/json",
          body: JSON.stringify({ error: { code: "UNAUTHENTICATED", message: "Session expired." } }),
        });
      });
      await page.reload({ waitUntil: "networkidle" });
      await page.getByRole("button", { name: /API token/i }).waitFor();
      expect(await getStoredDocDrafts(page, workspace.owner.id)).toContain("Owner secret unsaved draft.");

      // Sign in as secondHuman on the same browser: opening Edit shows only the published Doc.
      await page.getByRole("button", { name: /API token/i }).click();
      await page.fill("input#token", secondHuman.token);
      await page.getByRole("button", { name: /^Sign in$/i }).click();
      await page.waitForSelector('nav[aria-label="Conversations"]');

      await page.goto(`${server.url}/#/d/${docRef}`);
      await page.getByRole("button", { name: /^Edit$/ }).click();
      expect(await readEditorText(page, docRef)).toBe("# Shared Doc\n\nPublished body.");

      expect(await getStoredDocDrafts(page, workspace.owner.id)).toBeNull();

      // Teammate writes a draft and explicitly signs out -> teammate's draft is wiped too.
      await replaceEditorText(page, docRef, "# Shared Doc\n\nTeammate unsaved draft.");
      expect(await getStoredDocDrafts(page, secondHuman.id)).toContain("Teammate unsaved draft.");
      await page.getByRole("button", { name: new RegExp(`@${secondHuman.handle}`, "i") }).click();
      await page.getByRole("menuitem", { name: /Sign out/i }).click();
      await page.getByRole("button", { name: /API token/i }).waitFor();
      expect(await getStoredDocDrafts(page, secondHuman.id)).toBeNull();
    } finally {
      await context.close();
    }
  }, 45_000);
});
