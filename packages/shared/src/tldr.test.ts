import { describe, expect, it } from "vitest";

import { LONG_MESSAGE_LINES, isLongMessage, messageSize, missingTldr, textWidth, tldrLine, tldrRefusal, withoutTldrLabel } from "./protocol/index.ts";

const han = (n: number): string => "字".repeat(n);
const lines = (n: number): string => Array.from({ length: n }, (_, i) => `- ${i}`).join("\n\n");

describe("textWidth", () => {
  it("counts CJK characters, fullwidth punctuation and emoji as two, everything else as one, line breaks as none", () => {
    expect(textWidth("abc")).toBe(3);
    expect(textWidth("中文")).toBe(4);
    expect(textWidth("：「」")).toBe(6);
    expect(textWidth("🚀")).toBe(2);
    expect(textWidth("a\nb\r\n")).toBe(2);
  });
});

describe("isLongMessage", () => {
  it("is long past 400 CJK characters, 800 other characters or 12 non-blank lines", () => {
    expect(isLongMessage(messageSize(han(400)))).toBe(false);
    expect(isLongMessage(messageSize(han(401)))).toBe(true);
    expect(isLongMessage(messageSize("a".repeat(800)))).toBe(false);
    expect(isLongMessage(messageSize("a".repeat(801)))).toBe(true);
    expect(isLongMessage(messageSize(lines(LONG_MESSAGE_LINES)))).toBe(false);
    expect(isLongMessage(messageSize(lines(LONG_MESSAGE_LINES + 1)))).toBe(true);
  });
});

describe("tldrLine", () => {
  it.each([
    "TL;DR: merged, nothing to do",
    "TL;DR：已合并，不用你做什么",
    "tldr: lower case",
    "**TL;DR**：bold label",
    "**TL;DR:** bold through the colon",
    "## TL;DR: as a heading",
    "- TL;DR: as a list item",
    "\n\n  TL;DR: after blank lines",
  ])("finds %j", (text) => {
    expect(tldrLine(`${text}\n\nmore`)).toBe(text.trim());
  });

  it.each(["Summary: no", "TL;DR", "TL;DR:", "**TL;DR：**", "TL;DR - dash", "> TL;DR: quoted from someone else", "First line\nTL;DR: second line", "The TL;DR: inside"])(
    "does not take %j",
    (text) => {
      expect(tldrLine(text)).toBeUndefined();
    },
  );
});

describe("withoutTldrLabel", () => {
  it.each([
    ["TL;DR: merged, nothing to do", "merged, nothing to do"],
    ["TL;DR：已合并", "已合并"],
    ["**TL;DR:** bold through the colon", "bold through the colon"],
    ["**TL;DR**: bold label", "bold label"],
    ["No label here", "No label here"],
    ["The TL;DR: inside", "The TL;DR: inside"],
    ["TL;DR:", "TL;DR:"],
  ])("makes %j read %j", (text, want) => {
    expect(withoutTldrLabel(text)).toBe(want);
  });
});

describe("missingTldr", () => {
  it("lets a short message go with or without a TL;DR", () => {
    expect(missingTldr(han(200))).toBeUndefined();
  });

  it("asks a long message for a TL;DR line, and lets it go with one however long that line is", () => {
    expect(missingTldr(han(800))).toEqual({ width: 1600, lines: 1 });
    expect(missingTldr(`TL;DR：查到原因了，请合并 PR #81\n\n${han(800)}`)).toBeUndefined();
    expect(missingTldr(`TL;DR：${han(800)}`)).toBeUndefined();
  });

  it("explains the refusal with the size, the limit and the fix", () => {
    const refusal = tldrRefusal({ width: 1600, lines: 14 });
    expect(refusal).toContain("about 800 characters");
    expect(refusal).toContain("14 lines");
    expect(refusal).toContain("more than 400 characters or 12 lines");
    expect(refusal).toContain('"TL;DR: "');
  });
});
