import { describe, expect, it } from "vitest";

import type { RunnerDto, RuntimeAccountsResponse } from "@pier/shared/protocol";

import { blockOf, computersToAsk, noUsage, staleRead, waited, windowView } from "./accountsUsage.ts";

const answer = (over: Partial<RuntimeAccountsResponse>): RuntimeAccountsResponse => ({ runner_id: "r", runtime: "claude", outcome: "listed", accounts: [], ...over });

const runner = (name: string, online: boolean) => ({ id: name, name, online }) as RunnerDto;

describe("blockOf", () => {
  it("tells no account apart from a failure, and keeps the reason", () => {
    expect(blockOf(answer({}))).toEqual({ kind: "none" });
    const accounts = [{ id: "ada@example.com", email: "ada@example.com", active: true }];
    expect(blockOf(answer({ accounts }))).toEqual({ kind: "accounts", accounts });
    expect(blockOf(answer({ outcome: "unavailable", message: "magpie is not installed on this computer." }))).toEqual({
      kind: "failed",
      reason: "magpie is not installed on this computer.",
    });
    expect(blockOf(answer({ outcome: "failed" }))).toEqual({ kind: "failed", reason: "magpie did not list the accounts." });
  });
});

describe("windowView", () => {
  it("shows a percentage, also when magpie leaves out what remains, and keeps 0", () => {
    expect(windowView({ name: "7 days", used: 27 })).toEqual({ name: "7 days", ratio: 0.27, level: "normal", used: "27%" });
    expect(windowView({ name: "5 hours", used: 0, remaining: 100 })).toMatchObject({ ratio: 0, used: "0%" });
    expect(windowView({ name: "7 days", used: 100, remaining: 0 })).toMatchObject({ level: "full", used: "100%" });
    expect(windowView({ name: "7 days", used: 96, remaining: 4 })).toMatchObject({ level: "high" });
  });

  it("shows an amount in its unit", () => {
    const credits = windowView({ name: "Usage credits", used: 65.7408, remaining: 34.2592, unit: "USD" });
    expect(credits).toMatchObject({ name: "Usage credits", level: "normal", used: "$65.74 of $100.00" });
    expect(credits.ratio).toBeCloseTo(0.657408);
    expect(windowView({ name: "Usage credits", used: 5, unit: "USD" })).toMatchObject({ ratio: undefined, used: "$5.00" });
    expect(windowView({ name: "Tokens", used: 1200, remaining: 800, unit: "tokens" })).toMatchObject({ ratio: 0.6, used: "1,200 tokens of 2,000 tokens" });
  });
});

describe("the rest", () => {
  it("says when magpie reported no usage, when a read is old, and how long a read has taken", () => {
    expect(noUsage({ id: "a", email: "a", active: false })).toBe(true);
    expect(noUsage({ id: "a", email: "a", active: false, windows: [] })).toBe(true);
    expect(noUsage({ id: "a", email: "a", active: false, balance: "12 credits" })).toBe(false);
    const now = Date.parse("2026-12-15T10:00:00Z");
    expect(staleRead("2026-12-15T09:30:00Z", now)).toBe(false);
    expect(staleRead("2026-12-14T09:08:18.358Z", now)).toBe(true);
    expect(staleRead(undefined, now)).toBe(false);
    expect(waited(now - 12_400, now)).toBe("12 s");
  });

  it("asks the online computers first", () => {
    expect(computersToAsk([runner("pro", false), runner("mini", true), runner("home", true)]).map((each) => each.name)).toEqual(["home", "mini", "pro"]);
  });
});
