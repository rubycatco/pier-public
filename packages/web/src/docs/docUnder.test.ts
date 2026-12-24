import { describe, expect, it } from "vitest";

import { findLine, sameItem } from "./docUnder.ts";

describe("the line something is open under", () => {
  const before = "First.\n\nSee D-2 §1.\n\nLast.";
  const line = { start: before.indexOf("See"), source: "See D-2 §1." };

  it("is the same line wherever the text around it goes", () => {
    expect(findLine(line, before, before)).toBe(line);
    const after = `Above.\n\n${before}`;
    expect(findLine(line, before, after)).toEqual({ start: after.indexOf("See"), source: line.source });
  });

  it("is none when its text is changed or stands twice, however near one of them is", () => {
    expect(findLine(line, before, before.replace("§1", "§2"))).toBeUndefined();
    expect(findLine(line, before, `${before}\n\nSee D-2 §1.`)).toBeUndefined();
  });

  it("opens each section of a Doc on its own", () => {
    const item = { kind: "section", docRef: "D-2", section: "§1", heading: undefined } as const;
    expect(sameItem(item, { ...item })).toBe(true);
    expect(sameItem(item, { ...item, section: "§2" })).toBe(false);
    expect(sameItem(item, { ...item, heading: "Rules" })).toBe(false);
  });

  it("takes a Task for the same one after it asked something else, so a click closes it", () => {
    const item = { kind: "task", taskRef: "T-4", requests: ["a"] } as const;
    expect(sameItem(item, { ...item, requests: ["b"] })).toBe(true);
    expect(sameItem(item, { ...item, taskRef: "T-5" })).toBe(false);
  });
});
