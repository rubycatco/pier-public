import { describe, expect, it } from "vitest";

import { shareHomes, type OverviewMessage, type OverviewRow, type OverviewSection } from "./boardOverview.ts";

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
