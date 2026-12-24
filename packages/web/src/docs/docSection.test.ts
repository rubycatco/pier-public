import { describe, expect, it } from "vitest";

import { findDocSection, headingPath, sectionEnd, sectionLead, sectionMarkdown } from "./docSection.ts";
import { extractDocOutline } from "./toc.ts";

const DOC = `# Guide

Before any section.

## Merging

Ask first.

- one
- two

### Who merges

| What | Who |
|---|---|
| Web | the owner |

## Empty

## Habits

Write tests.
`;

const found = (section: string, title?: string) => {
  const result = findDocSection(DOC, section, title);
  if (result.body === undefined) throw new Error("No such section");
  return { ...result, text: DOC.slice(result.body.from, result.body.to) };
};

describe("one section of a Doc", () => {
  it("runs to the next heading of its level, with its subsections", () => {
    const { headings } = extractDocOutline(DOC);
    const [, merging, who, , habits] = headings;
    expect(DOC.slice(merging!.startOffset, sectionEnd(headings, merging!, DOC.length))).toMatch(/^## Merging[\s\S]*the owner \|\n\n$/);
    expect(DOC.slice(who!.startOffset, sectionEnd(headings, who!, DOC.length))).toMatch(/^### Who merges[\s\S]*the owner \|\n\n$/);
    expect(sectionEnd(headings, habits!, DOC.length)).toBe(DOC.length);
    expect(headingPath(headings, who!).map((heading) => heading.text)).toEqual(["Guide", "Merging", "Who merges"]);
    expect(headingPath(headings, habits!).map((heading) => heading.text)).toEqual(["Guide", "Habits"]);
  });

  it("is found by its heading before its number, as a link to it is", () => {
    expect(found("§1", "Habits").text).toBe("Write tests.");
    expect(found("merging").text).toMatch(/^Ask first\.[\s\S]*the owner \|$/);
    // The heading is gone: the section of that number, and the landing says so.
    const moved = found("§1", "Renamed");
    expect(moved.landing.kind).toBe("fallback");
    expect(moved.text).toMatch(/^Ask first\./);
  });

  it("has no text when nothing is under its heading, or when it is not in the Doc", () => {
    expect(found("empty").text).toBe("");
    expect(sectionLead(DOC, found("empty"), 100)).toBe("");
    const lost = findDocSection(DOC, "§9", "Renamed");
    expect(lost.landing?.kind).toBe("lost");
    expect(lost.body).toBeUndefined();
  });

  it("begins with whole blocks", () => {
    expect(sectionLead(DOC, found("merging"), 5)).toBe("Ask first.");
    expect(sectionLead(DOC, found("merging"), 18)).toBe("Ask first.\n\n- one");
    expect(sectionLead(DOC, found("merging"), 10_000)).toBe(found("merging").text);
  });

  it("keeps the spaces that make its first lines code", () => {
    const doc = "## Shell\n  \n\n    echo hello\n\nThen wait.\n\n## End\n";
    const section = findDocSection(doc, "shell");
    if (section.body === undefined) throw new Error("No such section");
    expect(sectionLead(doc, section, 5)).toBe("    echo hello");
    expect(doc.slice(section.body.from, section.body.to)).toBe("    echo hello\n\nThen wait.");
  });

  it("brings the addresses its links need from elsewhere in the Doc, and no others", () => {
    const doc = `## Read

Read [the guide][Guide] and [it] first.

\`[other]: not/this\`

Then ![a plan][plan].

[it]: https://it.example

## Links

[guide]: https://guide.example "The guide"
[other]: https://other.example
[plan]: https://plan.example/a.png
[guide]: https://second.example
`;
    const section = findDocSection(doc, "read");
    if (section.body === undefined) throw new Error("No such section");
    const whole = doc.slice(section.body.from, section.body.to);
    expect(sectionMarkdown(doc, section, whole)).toBe(`${whole}\n\n[guide]: https://guide.example "The guide"\n[plan]: https://plan.example/a.png`);
    // The beginning alone lacks what stands further down in the section itself too.
    expect(sectionMarkdown(doc, section, sectionLead(doc, section, 5))).toBe('Read [the guide][Guide] and [it] first.\n\n[guide]: https://guide.example "The guide"\n[it]: https://it.example');
    expect(sectionMarkdown(DOC, found("merging"), "Ask first.")).toBe("Ask first.");
  });
});
