/**
 * Markdown draws diagrams and Task views wherever it is shown (T-1177): a new place that shows a message or a Doc gets
 * them without asking. Only lists of many texts in little room hold them behind a button (`deferBlocks`), and this
 * names each such place, so one more is a choice made here, not a flag copied from a card list.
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
  "packages/web/src/ui/MessageList.tsx": "a request card in a conversation, beside the messages that draw everything",
};

function sources(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return sources(path);
    return entry.name.endsWith(".tsx") && !entry.name.endsWith(".test.tsx") ? [path] : [];
  });
}

/** Each `<Markdown …>` element's attributes, by file. */
function markdownElements(): { readonly path: string; readonly attributes: string }[] {
  return sources(WEB_SRC).flatMap((file) => {
    const text = readFileSync(file, "utf8");
    const path = relative(ROOT, file).split(sep).join("/");
    // Every one closes itself; an attribute may hold a `>` of its own (an arrow, a comparison).
    return [...text.matchAll(/<Markdown\b(.*?)\/>/gs)].map((match) => ({ path, attributes: match[1] ?? "" }));
  });
}

describe("where Markdown holds diagrams and Task views back", () => {
  it("only in the lists named here", () => {
    const elements = markdownElements();
    expect(elements.length).toBeGreaterThan(10);
    const held = [...new Set(elements.filter(({ attributes }) => /\bdeferBlocks\b/.test(attributes)).map(({ path }) => path))].toSorted();
    expect(held).toEqual(Object.keys(HELD_BACK).toSorted());
  });

  it("a Doc's text, wherever it is shown, says so: its html blocks are pages there and nowhere else", () => {
    const docText = markdownElements().filter(({ attributes }) => /\b(?:docText|docReading)\b/.test(attributes)).map(({ path }) => path);
    expect([...new Set(docText)].toSorted()).toEqual(["packages/web/src/ui/DecisionContextCards.tsx", "packages/web/src/ui/DocPage.tsx"]);
  });
});
