import { describe, expect, it } from "vitest";

import { selectActivityRow, stepOpensRow } from "./activitySelection.ts";

const thread = { id: "conv-1", target: "#general:12", href: "#/c/general/t/12" };
const ask = { id: "request:m-34", target: "#general:12", href: "#/c/general/t/12?m=34" };
const otherAsk = { id: "request:m-35", target: "#general:12", href: "#/c/general/t/12?m=35" };
const doc = { id: "doc-1", target: "D-2", href: "#/docs/D-2" };

const marked = (rows: readonly { readonly id: string; readonly selected?: boolean }[]) =>
  rows.filter((row) => row.selected === true).map((row) => row.id);

describe("selectActivityRow (T-1186)", () => {
  const rows = [thread, ask, otherAsk, doc];

  it("marks the row whose link opens the place at the message shown beside the list, as after a reload", () => {
    expect(marked(selectActivityRow(rows, { target: "#general:12", message: 35 }, undefined))).toEqual(["request:m-35"]);
    expect(marked(selectActivityRow(rows, { target: "#general:12", message: 35 }, "request:m-34"))).toEqual(["request:m-35"]);
    expect(marked(selectActivityRow(rows, { target: "#general:12" }, "request:m-34"))).toEqual(["conv-1"]);
    expect(marked(selectActivityRow(rows, { target: "D-2" }, undefined))).toEqual(["doc-1"]);
  });

  it("prefers the row last opened among rows that open the same message, then any row last opened for the place", () => {
    const twin = { ...ask, id: "mention:m-34" };
    expect(marked(selectActivityRow([thread, ask, twin], { target: "#general:12", message: 34 }, "mention:m-34"))).toEqual(["mention:m-34"]);
    expect(marked(selectActivityRow([ask, otherAsk], { target: "#general:12", message: 99 }, "request:m-35"))).toEqual(["request:m-35"]);
  });

  it("falls back to the first row for the place when no row opens the message shown and none was opened", () => {
    expect(marked(selectActivityRow([ask, otherAsk], { target: "#general:12", message: 99 }, "doc-1"))).toEqual(["request:m-34"]);
    expect(marked(selectActivityRow([ask, otherAsk], { target: "#general:12" }, undefined))).toEqual(["request:m-34"]);
  });

  it("leaves one row marked for the place, and the rows as they were when nothing is open beside the list", () => {
    const already = [{ ...thread, selected: true }, { ...ask, selected: true }, { ...doc, selected: true }];
    expect(marked(selectActivityRow(already, { target: "#general:12", message: 34 }, undefined))).toEqual(["request:m-34", "doc-1"]);
    expect(marked(selectActivityRow(rows, { target: undefined }, "conv-1"))).toEqual([]);
    expect(marked(selectActivityRow(rows, { target: "T-9" }, "conv-1"))).toEqual([]);
    expect(selectActivityRow(rows, { target: "D-2" }, undefined)[0]).toBe(thread);
  });
});

describe("stepOpensRow (T-1186)", () => {
  it("opens a row for another place", () => {
    expect(stepOpensRow(doc, thread, "#general:12")).toBe(true);
    expect(stepOpensRow(thread, undefined, undefined)).toBe(true);
  });

  it("opens the same thread at another message, as a second request in it does", () => {
    expect(stepOpensRow(otherAsk, ask, "#general:12")).toBe(true);
    expect(stepOpensRow(ask, thread, "#general:12")).toBe(true);
  });

  it("leaves the pane alone when the row opens what is already open", () => {
    expect(stepOpensRow(ask, { ...ask, id: "request:copy" }, "#general:12")).toBe(false);
    expect(stepOpensRow(thread, undefined, "#general:12")).toBe(false);
  });
});
