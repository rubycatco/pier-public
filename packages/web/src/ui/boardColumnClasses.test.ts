import { describe, expect, it } from "vitest";

import { boardColumnClasses, boardColumnLayout } from "./boardColumnClasses.ts";

describe("boardColumnLayout", () => {
  it("shrinks an empty column to a rail, but keeps a lone column and one with a note whole", () => {
    expect(boardColumnLayout({ id: "waiting", singleColumn: false, empty: false, hasNote: false })).toBe("full");
    expect(boardColumnLayout({ id: "waiting", singleColumn: false, empty: true, hasNote: false })).toBe("rail");
    // Closed filtered to 0 still says only the newest closed Tasks were loaded: a rail would hide that.
    expect(boardColumnLayout({ id: "waiting", singleColumn: false, empty: true, hasNote: true })).toBe("full");
    expect(boardColumnLayout({ id: "waiting", singleColumn: true, empty: true, hasNote: false })).toBe("single");
  });

  it("draws Backlog and Closed compact when they have cards, and like any other column otherwise", () => {
    expect(boardColumnLayout({ id: "backlog", singleColumn: false, empty: false, hasNote: false })).toBe("compact");
    expect(boardColumnLayout({ id: "closed", singleColumn: false, empty: false, hasNote: true })).toBe("compact");
    expect(boardColumnLayout({ id: "closed", singleColumn: false, empty: true, hasNote: true })).toBe("compact");
    expect(boardColumnLayout({ id: "backlog", singleColumn: false, empty: true, hasNote: false })).toBe("rail");
    expect(boardColumnLayout({ id: "closed", singleColumn: true, empty: false, hasNote: false })).toBe("single");
    // Phones keep the same width as any other column; only a wide screen narrows it.
    expect(boardColumnClasses("compact").section).toMatch(/^w-\[min\(20rem,calc\(100vw-4\.5rem\)\)\] sm:w-64 lg:w-60$/);
  });

  it("gives a phone one nearly screen-wide column at a time and shrinks an empty one to a rail at every width", () => {
    expect(boardColumnClasses("full").section).toMatch(/^w-\[min\(20rem,calc\(100vw-4\.5rem\)\)\] sm:w-64 /);
    expect(boardColumnClasses("full").section).toContain("lg:min-w-68");
    expect(boardColumnClasses("rail").section).toBe("w-10");
    expect(boardColumnClasses("rail").list).toBe("hidden");
    expect(boardColumnClasses("full").list).toBe("");
  });
});
