import { describe, expect, it } from "vitest";

import type { WakeDto } from "@pier/shared/protocol";

import { comesBackLater } from "./backLater.ts";
import { backLaterWhen } from "./backLaterWhen.ts";

const now = Date.parse("2026-12-15T19:00:00Z");
const wake = (dueAt: string, every: string | null = null): WakeDto => ({
  number: 1,
  agent_handle: "sam",
  conversation: { id: "room-1", kind: "task", name: null, target: "T-1" },
  due_at: dueAt,
  reason: "Check",
  created_at: "2026-12-15T10:00:00Z",
  every,
});
const card = (wakes: WakeDto[], changes: Partial<Parameters<typeof comesBackLater>[0]> = {}) => ({
  task: { status: "in_progress", waiting_on: null, watched_prs: [] },
  working: false,
  queued: undefined,
  heldUpBy: [],
  scheduledWakes: wakes,
  awaitedCommands: [],
  ...changes,
});

describe("comesBackLater", () => {
  it("takes a repeating wake whenever it is due, and a one-off one only past a day", () => {
    expect(comesBackLater(card([wake("2026-12-15T20:00:00Z", "1h")]), now)).toBe(true);
    expect(comesBackLater(card([wake("2026-12-16T19:01:00Z")]), now)).toBe(true);
    expect(comesBackLater(card([wake("2026-12-16T18:59:00Z")]), now)).toBe(false);
    expect(comesBackLater(card([]), now)).toBe(false);
  });

  it("leaves out work at hand or waiting on someone", () => {
    const daily = [wake("2026-12-16T01:00:00Z", "day@01:00")];
    expect(comesBackLater(card(daily, { working: true }), now)).toBe(false);
    expect(comesBackLater(card(daily, { queued: { reason: "busy" } }), now)).toBe(false);
    expect(comesBackLater(card(daily, { heldUpBy: ["T-2"] }), now)).toBe(false);
    expect(comesBackLater(card(daily, { awaitedCommands: [{ name: "check" }] }), now)).toBe(false);
    expect(comesBackLater(card(daily, { task: { status: "in_progress", waiting_on: null, watched_prs: [{}] } }), now)).toBe(false);
    expect(comesBackLater(card(daily, { task: { status: "waiting", waiting_on: "answer" } }), now)).toBe(false);
    expect(comesBackLater(card(daily, { task: { status: "waiting", waiting_on: "approval" } }), now)).toBe(false);
    expect(comesBackLater(card(daily, { task: { status: "waiting", waiting_on: "external" } }), now)).toBe(true);
  });
});

describe("backLaterWhen", () => {
  it("names a time of day by its rule, every so long by the next return, and a one-off return by its date", () => {
    expect(backLaterWhen(wake("2026-12-16T01:00:00Z", "day@01:00"), now, "Asia/Shanghai")).toBe("Every day at 09:00");
    expect(backLaterWhen(wake("2026-12-21T01:00:00Z", "7d"), now, "Asia/Shanghai")).toBe("Back Dec 21 09:00 · every 7 days");
    expect(backLaterWhen(wake("2026-12-26T01:00:00Z"), now, "Asia/Shanghai")).toBe("Back Dec 26 09:00");
  });
});
