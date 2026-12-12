import { describe, expect, it } from "vitest";

import { hashForRefSource, messageRefFor, nextRefsOffset } from "./messageRef.ts";

describe("messageRefFor", () => {
  it("writes a message as the grammar writes it, a direct one the same for both of its two", () => {
    expect(messageRefFor("T-12", 5, "carol")).toBe("T-12:5");
    expect(messageRefFor("D-12", 5, "carol")).toBe("D-12:5");
    expect(messageRefFor("#general", 12, "carol")).toBe("#general:12");
    expect(messageRefFor("#general:12", 3, "carol")).toBe("#general:12:3");
    expect(messageRefFor("@pick", 7, "carol")).toBe("dm:carol+pick:7");
    expect(messageRefFor("@carol", 7, "Pick")).toBe("dm:carol+pick:7");
    expect(messageRefFor("@pick:7", 2, "carol")).toBe("dm:carol+pick:7:2");
    expect(messageRefFor("@bob:7", 2, "carol")).toBe("dm:bob+carol:7:2");
    const id = "0b6f6a4e-0000-4000-8000-000000000001";
    expect(messageRefFor(id, 4, "carol")).toBe(`${id}:4`);
  });
});

describe("hashForRefSource", () => {
  it("opens a message at its place, a Doc at its page, and an archived channel's message by its id", () => {
    expect(hashForRefSource({ ref: "T-50:4", kind: "message", conversation_target: "T-50", seq: 4 }, "carol")).toBe("#/t/T-50?m=4");
    expect(hashForRefSource({ ref: "#general:12:3", kind: "message", conversation_target: "#general:12", seq: 3 }, "carol")).toBe(
      "#/c/general%3A12?m=3",
    );
    expect(hashForRefSource({ ref: "#general:12", kind: "message", conversation_target: "#general", seq: 12 }, "carol")).toBe(
      "#/c/general%3A12",
    );
    expect(hashForRefSource({ ref: "dm:carol+pick:7:2", kind: "message", conversation_target: "@pick:7", seq: 2 }, "carol")).toBe(
      "#/dm/pick%3A7?m=2",
    );
    expect(hashForRefSource({ ref: "D-3", kind: "doc", conversation_target: "D-3" }, "carol")).toBe("#/d/D-3");
    expect(hashForRefSource({ ref: "D-3:2", kind: "message", conversation_target: "D-3", seq: 2 }, "carol")).toBe("#/t/D-3?m=2");
    const id = "0b6f6a4e-0000-4000-8000-000000000001";
    expect(hashForRefSource({ ref: `${id}:4`, kind: "message", conversation_target: id, seq: 4 }, "carol")).toBe(`#/t/${id}?m=4`);
  });
});

const page = (offset: number, count: number) => ({ offset, total: 11, sources: Array.from({ length: count }) });

describe("nextRefsOffset", () => {
  it("pages on until all 11 places are listed, so the oldest is reachable", () => {
    expect(nextRefsOffset(page(0, 10))).toBe(10);
    expect(nextRefsOffset(page(10, 1))).toBeUndefined();
    // A page that comes back empty (fewer places than counted, as access changed) ends it.
    expect(nextRefsOffset(page(10, 0))).toBeUndefined();
  });
});
