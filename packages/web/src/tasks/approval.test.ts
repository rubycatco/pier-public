import { describe, expect, it } from "vitest";

import { approvesImmediately, createRequestClickGuard } from "./approval.ts";

const tapAt = (timeStamp: number) => ({ detail: 1, clientX: 80, clientY: 340, timeStamp });

describe("ordinary Task approvals", () => {
  const plain = { waiting_on: "approval", waiting_event_id: "ask", waiting_action: null } as const;
  it("requires a named, ordinary approval with neither a draft nor a preset", () => {
    expect(approvesImmediately(plain, "")).toBe(true);
    expect(approvesImmediately(plain, "Only after review.")).toBe(false);
    expect(approvesImmediately({ ...plain, waiting_event_id: null }, "")).toBe(false);
    expect(approvesImmediately({ ...plain, waiting_action: undefined }, "")).toBe(false);
    expect(approvesImmediately({ ...plain, waiting_action: { kind: "pause_runner" } }, "")).toBe(false);
    expect(approvesImmediately({ ...plain, waiting_options: [{ text: "Ship", decision: "approved" }] }, "")).toBe(false);
    expect(approvesImmediately({ ...plain, waiting_on: "answer" }, "")).toBe(false);
  });

  it("blocks a burst across requests, even if each tap reports a single click", () => {
    const guard = createRequestClickGuard();
    const allow = (key: string, press: typeof tap) => guard(key, press, true);
    const tap = { detail: 1, clientX: 80, clientY: 340, timeStamp: 10 };
    expect(allow("first", tap)).toBe(true);
    expect(allow("next", { ...tap, detail: 2, timeStamp: 120 })).toBe(false);
    expect(allow("next", { ...tap, clientY: 345, timeStamp: 460 })).toBe(false);
    expect(allow("next", { ...tap, timeStamp: 700 })).toBe(false);
    expect(allow("next", { ...tap, timeStamp: 1300 })).toBe(true);
    expect(allow("next", { ...tap, timeStamp: 1400 })).toBe(true);
    expect(allow("third", { ...tap, detail: 0, timeStamp: 1410 })).toBe(true);
    expect(allow("third", { ...tap, clientX: 170, timeStamp: 1500 })).toBe(true);
    expect(guard("fourth", { ...tap, clientX: 170, timeStamp: 1600 }, false)).toBe(true);
  });

  it("stops the second of two taps 120 ms apart only when kept for the whole list, not by each card (T-1155)", () => {
    const [first, second] = [createRequestClickGuard(), createRequestClickGuard()];
    expect([first("one", tapAt(1000), true), second("two", tapAt(1120), true)]).toEqual([true, true]);
    const list = createRequestClickGuard();
    expect([list("one", tapAt(1000), true), list("two", tapAt(1120), true), list("two", tapAt(1700), true)]).toEqual([true, false, true]);
  });
});
