import { describe, expect, it } from "vitest";

import { docBlocks } from "@pier/editor/docBlocks";
import { linkIntoText } from "./docVersions.ts";
import { quotedBlock } from "./passageLink.ts";
import { sectionNumberOf } from "./sectionLanding.ts";

const content = "Opening words.\n\n## Timing\n\nShip on Friday.\n\n- Tell people\n- Tag it\n\n## Checks\n\nRun the tests.\n";
const link = (words: string, text = content) => linkIntoText("D-7", text, docBlocks(text), text.indexOf(words));

describe("linkIntoText", () => {
  it("names the section by its heading and number, and quotes the block, as the page looks for it", () => {
    const { href, source } = link("Tag it");
    expect(new URLSearchParams(href.split("?")[1])).toEqual(new URLSearchParams({ section: "§1", heading: "Timing" }));
    const found = quotedBlock(content, docBlocks(content), sectionNumberOf("§1"), source!);
    expect(content.slice(found!.from, found!.to)).toBe("- Tag it");
  });

  it("still finds the block in a later version with more before it, and not once its words changed", () => {
    const { source } = link("Run the tests.");
    const later = content.replace("Ship on Friday.", "Ship on Friday.\n\nOr on Monday.");
    const at = quotedBlock(later, docBlocks(later), sectionNumberOf("§2"), source!);
    expect(later.slice(at!.from, at!.to)).toBe("Run the tests.");
    const rewritten = content.replace("Run the tests.", "Run every test.");
    expect(quotedBlock(rewritten, docBlocks(rewritten), sectionNumberOf("§2"), source!)).toBeUndefined();
  });

  it("leads to the Doc alone from before its first section, and when there is no text", () => {
    expect(link("Opening words.").href).toBe("#/d/D-7");
    expect(linkIntoText("D-7", "", [], 0)).toEqual({ href: "#/d/D-7", source: undefined });
  });
});
