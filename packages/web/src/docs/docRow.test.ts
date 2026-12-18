import { describe, expect, it } from "vitest";

import { DOC_STATUS_LINE_SEPARATOR, docRowColumns, docStatusLabel, docStatusLineParts } from "./docRow.ts";

const joined = (line: string) =>
  docStatusLineParts(line)
    .map((part) => part.label + part.text)
    .join(DOC_STATUS_LINE_SEPARATOR);

describe("docStatusLineParts", () => {
  it("sets each part's label apart from what it says, full-width colons and plain ones alike", () => {
    expect(docStatusLineParts("状态：调查完成，B1–B4 已定 / 结论：5 页里没有一页是页面本身的错。")).toEqual([
      { label: "状态：", text: "调查完成，B1–B4 已定" },
      { label: "结论：", text: "5 页里没有一页是页面本身的错。" },
    ]);
    expect(docStatusLineParts("Status: decided by ada on 2026-12-18: option D / Conclusion: put a Deploy panel")).toEqual([
      { label: "Status: ", text: "decided by ada on 2026-12-18: option D" },
      { label: "Conclusion: ", text: "put a Deploy panel" },
    ]);
    expect(docStatusLineParts("状态：已定 / 下一步：12-21 第 1 轮。")[1]).toEqual({ label: "下一步：", text: "12-21 第 1 轮。" });
  });

  it("leaves a part with no label, a time or a bare label whole", () => {
    expect(docStatusLineParts("状态：等 ada 选 / 拆服务不是前提")[1]).toEqual({ label: "", text: "拆服务不是前提" });
    expect(docStatusLineParts("12:30 meeting")).toEqual([{ label: "", text: "12:30 meeting" }]);
    expect(docStatusLineParts("状态：")).toEqual([{ label: "", text: "状态：" }]);
    expect(docStatusLineParts("A very long label that is not one: text")).toEqual([
      { label: "", text: "A very long label that is not one: text" },
    ]);
  });

  it("gives the line back when its parts are joined", () => {
    for (const line of ["状态：已收口，球权统一由一份推导，Board 只留 desk。", "web / api / service", "a /b/ c", "", "x: / y：z"]) {
      expect(joined(line)).toBe(line);
    }
  });
});

describe("docRowColumns", () => {
  const docs = [{ folder: "pier/design" }, { folder: null }, { folder: "pier/design" }];

  it("shows the folder column only when some row is in another folder than the one shown", () => {
    expect(docRowColumns(docs, { shownFolder: undefined, oneHome: false }).folder).toBe(true);
    expect(docRowColumns(docs, { shownFolder: "pier", oneHome: false }).folder).toBe(true);
    expect(docRowColumns([docs[0]!, docs[2]!], { shownFolder: "pier/design", oneHome: false }).folder).toBe(false);
    expect(docRowColumns([{ folder: null }], { shownFolder: null, oneHome: false }).folder).toBe(false);
  });

  it("leaves the channel column out when the list shows one channel's Docs", () => {
    expect(docRowColumns(docs, { shownFolder: undefined, oneHome: true }).home).toBe(false);
    expect(docRowColumns(docs, { shownFolder: undefined, oneHome: false }).home).toBe(true);
  });
});

describe("docStatusLabel", () => {
  it("names the status, and a working Doc's settled version", () => {
    expect(docStatusLabel({ status: "settled", settled_version: 2 })).toBe("Settled");
    expect(docStatusLabel({ status: "archived", settled_version: null })).toBe("Archived");
    expect(docStatusLabel({ status: "working", settled_version: null })).toBe("Working");
    expect(docStatusLabel({ status: "working", settled_version: 3 })).toBe("Working (settled v3 before)");
  });
});
