import { describe, expect, it } from "vitest";

import { groupHomes, shareHomes, underWay, type OverviewMessage, type OverviewRow, type OverviewSection } from "./boardOverview.ts";

const row = (ref: string, home: string | undefined) => ({ card: { task: { ref } }, home }) as unknown as OverviewRow;
const section = (id: OverviewSection["id"], rows: OverviewRow[], messages: OverviewMessage[] = []): OverviewSection => ({ id, title: id, rows, messages });
const homes = (result: OverviewSection) => ({ section: result.home, rows: result.rows.map(({ home }) => home) });

describe("shareHomes", () => {
  it("says once, beside the title, the Home every line of a section shares", () => {
    const [running, upcoming] = shareHomes([
      section("running", [row("T-1", "#dev"), row("T-2", "#dev")]),
      section("upcoming", [row("T-3", "#dev"), row("T-4", "#ops")]),
    ]);
    expect(homes(running!)).toEqual({ section: "#dev", rows: [undefined, undefined] });
    expect(homes(upcoming!)).toEqual({ section: undefined, rows: ["#dev", "#ops"] });
  });

  it("leaves a section alone when its lines name no Home, or a message shares it", () => {
    const message = { id: "m1", target: "#general:4" } as OverviewMessage;
    const [plain, asked, empty] = shareHomes([
      section("waiting", [row("T-1", undefined), row("T-2", undefined)]),
      section("requests", [row("T-3", "#dev")], [message]),
      section("requests", []),
    ]);
    expect(homes(plain!)).toEqual({ section: undefined, rows: [undefined, undefined] });
    expect(homes(asked!)).toEqual({ section: undefined, rows: ["#dev"] });
    expect(empty!.home).toBeUndefined();
  });
});

const names = ({ byHome }: OverviewSection) => byHome?.map(({ name, rows }) => [name, ...rows.map(({ card }) => card.task.ref)]);

describe("groupHomes", () => {
  it("puts lines under their Homes in the order the list comes to them, what everyone sees last, and steps in that order", () => {
    const [running] = groupHomes([section("running", [row("T-9", undefined), row("T-8", "#money"), row("T-7", "#dev"), row("T-6", "dm:lin+tao"), row("T-5", "#money")])]);
    expect(names(running!)).toEqual([["#money", "T-8", "T-5"], ["#dev", "T-7"], ["dm:lin+tao", "T-6"], ["Everyone", "T-9"]]);
    expect(running!.rows.map(({ card }) => card.task.ref)).toEqual(["T-8", "T-5", "T-7", "T-6", "T-9"]);
    expect(running!.rows.every((each) => each.home === undefined)).toBe(true);
  });

  it("adds no heading where one Home is said beside the title or none is known, nor to what has an order of its own", () => {
    const shared = shareHomes([section("nobody", [row("T-1", "#dev"), row("T-2", "#dev")]), section("waiting", [row("T-3", undefined)])]);
    const mixed = [section("requests", [row("T-4", "#dev"), row("T-5", "#ops")]), section("upcoming", [row("T-6", "#dev"), row("T-7", "#ops")])];
    expect(groupHomes([...shared, ...mixed])).toEqual([...shared, ...mixed]);
  });
});

const line = (state: string) => ({ ball: { state } }) as unknown as OverviewRow;

describe("underWay", () => {
  it("counts the lists, or the lines of each Doc's work, but not what waits or comes back", () => {
    expect(underWay([section("requests", [line("you")]), section("nobody", [line("nobody")]), section("running", [line("working"), line("working")]), section("upcoming", [line("working")])]))
      .toEqual({ working: 2, nobody: 1 });
    expect(underWay([section("requests", [])], [{ row: undefined, lines: [line("working"), line("nobody"), line("waiting")] }])).toEqual({ working: 1, nobody: 1 });
    expect(underWay([section("requests", [])])).toEqual({ working: 0, nobody: 0 });
  });
});
