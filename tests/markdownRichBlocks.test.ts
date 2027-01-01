/**
 * Markdown draws diagrams and Task views wherever it is shown (T-1177): a new place that shows a message or a Doc gets
 * them without asking. Only lists of many texts in little room hold them behind a button (`deferBlocks`), and this
 * names each such place, so one more is a choice made here, not a flag copied from a card list. Attached pictures
 * are held back as links (`deferMedia`) in fewer places still: a reader deciding on a request sees them (T-1242).
 */

import { readdirSync, readFileSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const WEB_SRC = join(ROOT, "packages/web/src");

/** The places that list many requests at once, each with its reason. */
const HELD_BACK: Readonly<Record<string, string>> = {
  "packages/web/src/ui/ActivityRequestRow.tsx": "every request waiting on the reader, one row each",
  "packages/web/src/ui/BoardCard.tsx": "a Board card's request, in a list of cards",
  "packages/web/src/ui/CardAsks.tsx": "each request of a Board card whose Task asks several things",
  "packages/web/src/ui/MessageList.tsx": "a request card in a conversation, beside the messages that draw everything",
  "packages/web/src/ui/RefSection.tsx": "the beginning of a section, in the small card over a reference to it",
  "packages/web/src/ui/References.tsx": "the paragraph around each mention, one row each",
};

/**
 * The places whose text shows its `html` blocks as pages (DESIGN.md §4.3), each with its reason. A message's never
 * do, nor does the event that asks a question in a Task's messages: there they are code.
 */
const HTML_PAGES: Readonly<Record<string, string>> = {
  "packages/web/src/ui/DecisionContextCards.tsx": "a section of a Doc a request cites",
  "packages/web/src/ui/DocPage.tsx": "a Doc's own page",
  "packages/web/src/ui/QuestionCardForm.tsx": "a question's detail on the card that answers it (T-1268)",
  "packages/web/src/ui/RefSection.tsx": "a section of a Doc, behind a button in the card over a reference to it",
  "packages/web/src/ui/UnderSection.tsx": "a section of a Doc, opened under the line that names it",
};

/** The lists that show attached pictures as links, each with its reason. Opening a row shows them. */
const MEDIA_HELD_BACK: Readonly<Record<string, string>> = {
  "packages/web/src/ui/ActivityRequestRow.tsx": "every request waiting on the reader, one row each",
  "packages/web/src/ui/BoardCard.tsx": "a Board card's request, in a list of cards",
  "packages/web/src/ui/CardAsks.tsx": "each request of a Board card whose Task asks several things",
  "packages/web/src/ui/RefSection.tsx": "a card that shows on hover, over many references on a page",
  "packages/web/src/ui/References.tsx": "the paragraph around each mention, one row each",
};

function sources(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return sources(path);
    return entry.name.endsWith(".tsx") && !entry.name.endsWith(".test.tsx") ? [path] : [];
  });
}

/** Each `<Markdown …>` element's attributes, by file, and each `<RequestText …>`'s, which hands them on to one. */
function markdownElements(): { readonly path: string; readonly attributes: string }[] {
  return sources(WEB_SRC).flatMap((file) => {
    const text = readFileSync(file, "utf8");
    const path = relative(ROOT, file).split(sep).join("/");
    // Every one closes itself; an attribute may hold a `>` of its own (an arrow, a comparison).
    return [...text.matchAll(/<(?:Markdown|RequestText)\b(.*?)\/>/gs)].map((match) => ({ path, attributes: match[1] ?? "" }));
  });
}

describe("where Markdown holds diagrams, Task views and pictures back", () => {
  it("only in the lists named here", () => {
    const elements = markdownElements();
    expect(elements.length).toBeGreaterThan(10);
    const held = [...new Set(elements.filter(({ attributes }) => /\bdeferBlocks\b/.test(attributes)).map(({ path }) => path))].toSorted();
    expect(held).toEqual(Object.keys(HELD_BACK).toSorted());
  });

  it("holds attached pictures back only in the lists named here, once each", () => {
    const held = markdownElements().filter(({ attributes }) => /\bdeferMedia\b/.test(attributes)).map(({ path }) => path);
    expect(held.toSorted()).toEqual(Object.keys(MEDIA_HELD_BACK).toSorted());
  });

  it("shows html blocks as pages only in a Doc's text, wherever it is shown, and in a question's detail on its card", () => {
    const pages = markdownElements().filter(({ attributes }) => /\b(?:htmlBlocks|docReading)\b/.test(attributes)).map(({ path }) => path);
    expect([...new Set(pages)].toSorted()).toEqual(Object.keys(HTML_PAGES).toSorted());
  });
});
