import { expect, it } from "vitest";

import { notifiesLine } from "../messages/sendPreview.ts";
import { commentReaches } from "./commentReach.ts";

const blocks = [["alice", 0, 10], ["bob", 10, 20], ["carol", 20, 30], ["gone", 30, 40]].map(([author, start, end]) => ({ author, start, end, version: 1 })) as Parameters<typeof commentReaches>[1];
// `gone` is archived or does not see the Doc, so the list of those who do leaves it out.
const reachable = [{ id: "1", handle: "alice" }, { id: "2", handle: "bob" }, { id: "3", handle: "carol", former_handles: ["carla"] }];
const reaches = (body: string, quoted?: { start: number; end: number }) => commentReaches({ quoted, body }, blocks, reachable, "1");

it("is for who wrote the quoted text and who is named, less the writer and those who do not see the Doc", () => {
  expect(reaches("Why?", { start: 12, end: 15 })).toEqual(["bob"]);
  expect(reaches("Why?", { start: 5, end: 21 })).toEqual(["bob", "carol"]);
  expect(reaches("Why?", { start: 0, end: 10 })).toEqual([]);
  expect(reaches("Why?", { start: 31, end: 35 })).toEqual([]);
  expect(reaches("Why, @Bob and @carla? @gone @nobody", { start: 0, end: 10 })).toEqual(["bob", "carol"]);
  expect(reaches("As in `@bob`:\n\n> @carol", { start: 0, end: 10 })).toEqual([]);
  expect(reaches("Fine.")).toEqual(["bob", "carol"]);
});

it("says so in the words of the message box", () => {
  expect(notifiesLine(["bob", "carol"])).toEqual({ tone: "quiet", text: "Notifies @bob and @carol" });
  expect(notifiesLine([])).toEqual({ tone: "amber", text: "Notifies nobody. Mention someone with @." });
});
