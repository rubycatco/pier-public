import { describe, expect, it } from "vitest";

import { briefFromPassage, docPassageSource, taskLinkPoint, withTaskLink } from "./protocol/docPassage.ts";

const doc = [
  "# Plan",
  "",
  "Intro line.",
  "",
  "## Call @scout",
  "",
  "- Split the work, then ship.",
  "- Split the work",
  "",
  "| step | who |",
  "|---|---|",
  "| build | ada |",
  "",
  "### Closing ###",
  "",
  "```sh",
  "pier task create x",
  "```",
  "",
].join("\n");

/** Where ` (T-9)` lands, shown in the line it lands on. */
function linked(quote: string): string {
  const point = taskLinkPoint(doc, quote);
  if (!point.ok) return point.reason;
  const after = withTaskLink(doc, point.at, "T-9");
  const start = after.lastIndexOf("\n", point.at) + 1;
  return after.slice(start, after.indexOf("\n", point.at));
}

describe("where a Task's number goes on the line it comes from", () => {
  it("goes at the end of the quote's line, whatever part of it is quoted", () => {
    expect(linked("Intro")).toBe("Intro line. (T-9)");
    expect(linked("then ship.")).toBe("- Split the work, then ship. (T-9)");
  });

  it("stays inside a table row and before a heading's closing #s", () => {
    expect(linked("build")).toBe("| build | ada (T-9) |");
    expect(linked("Closing")).toBe("### Closing (T-9) ###");
  });

  it("is refused for a quote not there once, over more than one line, or in a code block", () => {
    expect(linked("Split the work")).toBe("ambiguous");
    expect(linked("Nowhere")).toBe("not_found");
    expect(linked("Intro line.\n\n## Call")).toBe("multiline");
    expect(linked("pier task create")).toBe("code");
    expect(taskLinkPoint(doc, "Split the work")).toEqual({ ok: false, reason: "ambiguous", occurrences: 2 });
  });
});

describe("the lines a brief starts with", () => {
  it("quotes where it comes from and the passage, so that no name in them calls anyone", () => {
    expect(docPassageSource("D-7", doc, "Split the work, then ship.")).toBe("> From D-7 §1「Call @scout」:\n>\n> Split the work, then ship.\n\n");
    expect(docPassageSource("D-7", doc, "Intro line.\n\n## Call")).toBe("> From D-7:\n>\n> Intro line.\n>\n> ## Call\n\n");
  });

  it("takes the section of the place given, for text that occurs more than once", () => {
    const at = doc.lastIndexOf("Closing");
    expect(docPassageSource("D-7", doc, "Closing", at)).toBe("> From D-7 §2「Closing」:\n>\n> Closing\n\n");
  });

  it("names the Doc's title without a passage, and puts what its maker writes after a blank line", () => {
    const source = docPassageSource("D-7", doc);
    expect(source).toBe("> From D-7「Plan」.\n\n");
    expect(briefFromPassage(source, "Do it by Friday.")).toBe("> From D-7「Plan」.\n\nDo it by Friday.");
    expect(briefFromPassage(source, undefined)).toBe("> From D-7「Plan」.");
  });
});
