import { describe, expect, it } from "vitest";

import { crewOn } from "./skyCrew.ts";

const EVE = { year: 2026, month: 12, day: 24 };
const runs = [{ agent_handle: "keel", status: "running" }, { agent_handle: "keel", status: "starting" }, { agent_handle: "buoy", status: "running" }, { agent_handle: "gull", status: "idle" }] as const;
const waiting = [{ status: "waiting" }, { status: "waiting", waiting_later_until: "2026-12-27T00:00:00Z" }, { status: "waiting", waiting_later_until: null }] as const;

describe("who is about in the sky", () => {
  it("is each agent at work once, and what waits on the reader now", () => {
    expect(crewOn(EVE, runs, waiting, {})).toEqual({ working: 2, waiting: 2 });
    expect(crewOn({ ...EVE, day: 25 }, [], [], {})).toEqual({ working: 0, waiting: 0 });
  });

  it("is nobody on any other day", () => {
    for (const day of [23, 26]) expect(crewOn({ ...EVE, day }, runs, waiting, {})).toBeUndefined();
    expect(crewOn({ ...EVE, month: 11 }, runs, waiting, {})).toBeUndefined();
  });

  it("is not known before every list is there", () => {
    expect(crewOn(EVE, undefined, waiting, {})).toBeUndefined();
    expect(crewOn(EVE, runs, undefined, {})).toBeUndefined();
    expect(crewOn(EVE, runs, waiting, undefined)).toBeUndefined();
  });
});
