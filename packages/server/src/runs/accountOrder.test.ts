// Which account of an agent's order comes next (T-2322), by what is known of them. No database: orders in Runs are in
// accountSwitches.test.ts, and when an account is read is in accountUsage.test.ts.

import { describe, expect, it } from "vitest";

import type { ClaudeAccountRef, RuntimeUsageDto, RuntimeUsageWindowDto } from "@pier/shared/protocol";

import { firstOf, standingBy, standingsOf, type AccountStanding, type AccountUsage } from "./accountOrder.ts";
import type { ClaudeAccountsOfRunner } from "./claudeAccounts.ts";
import type { AccountWait } from "./credentialLimits.ts";

const NOW = Date.parse("2026-12-05T12:00:00Z");
const MINUTE = 60_000;
const at = (minutes: number): Date => new Date(NOW + minutes * MINUTE);

const window = (id: string, ratio: number, resetsIn?: number, scope?: RuntimeUsageWindowDto["scope"]): RuntimeUsageWindowDto => ({
  id,
  label: id,
  used_ratio: ratio,
  ...(resetsIn === undefined ? {} : { resets_at: at(resetsIn).toISOString() }),
  ...(scope === undefined ? {} : { scope }),
});
const says = (...windows: RuntimeUsageWindowDto[]): RuntimeUsageDto => ({ status: "available", rate_limited: false, windows });
const read = (usage: RuntimeUsageDto, minutesAgo = 0) => ({ usage, readAt: NOW - minutesAgo * MINUTE });
const WEEK = window("seven_day", 0.2, 3_000);

describe("what a reading says of an account", () => {
  const OPUS = "claude-opus-5-6";
  const cases: readonly (readonly [string, Parameters<typeof standingBy>[0], string | null, AccountStanding])[] = [
    ["has usage left just under 95%", read(says(window("five_hour", 0.949, 60), WEEK)), OPUS, { kind: "usable" }],
    ["is used up at 95%", read(says(window("five_hour", 0.95, 60), WEEK)), OPUS, { kind: "used_up", until: at(60) }],
    ["waits for the last of several full windows", read(says(window("five_hour", 1, 60), window("seven_day", 0.96, 900))), OPUS, { kind: "used_up", until: at(900) }],
    ["is used up for the model by that model's week", read(says(window("seven_day", 0.5, 900), window("seven_day_opus", 0.97, 500))), OPUS, { kind: "used_up", until: at(500) }],
    ["is not by another model's week", read(says(window("seven_day", 0.5, 900), window("seven_day_opus", 0.97, 500))), "claude-sonnet-5-6", { kind: "usable" }],
    ["is by every model's for a model it cannot tell", read(says(window("seven_day", 0.5, 900), window("seven_day_opus", 0.97, 500))), null, { kind: "used_up", until: at(500) }],
    [
      "tells a window of one model by the model it names",
      read(says(window("seven_day", 0.5, 900), window("model_scoped:7", 1, 500, { kind: "model", name: "Fable" }))),
      OPUS,
      { kind: "usable" },
    ],
    [
      "counts a window of a model Pier does not know",
      read(says(window("seven_day", 0.5, 900), window("model_scoped:8", 1, 500, { kind: "model", name: "Something new" }))),
      OPUS,
      { kind: "used_up", until: at(500) },
    ],
    ["does not count extra usage, or other apps", read(says(WEEK, window("extra_usage", 1, 500), window("seven_day_oauth_apps", 1, 500))), OPUS, { kind: "usable" }],
    ["does not count that it is held back for a moment", read({ status: "available", rate_limited: true, windows: [WEEK] }), OPUS, { kind: "usable" }],
    ["says nothing without a window of the account's own", read(says(window("seven_day_opus", 0.1, 500))), OPUS, { kind: "to_read" }],
    ["says nothing when it was no reading", read({ status: "unavailable", reason: "Too slow." }), OPUS, { kind: "to_read" }],
    ["counts for five minutes", read(says(WEEK), 4.9), OPUS, { kind: "usable" }],
    ["and not after", read(says(WEEK), 5), OPUS, { kind: "to_read" }],
    ["counts for one minute past 80%", read(says(window("five_hour", 0.81, 60)), 0.9), OPUS, { kind: "usable" }],
    ["and not after either", read(says(window("five_hour", 0.81, 60)), 1), OPUS, { kind: "to_read" }],
    ["says nothing of a window that has reset since", read(says(window("five_hour", 0.1, -1), WEEK), 2), OPUS, { kind: "to_read" }],
    ["still counts, however old, until a full window resets", read(says(window("five_hour", 1, 1)), 300), OPUS, { kind: "used_up", until: at(1) }],
    ["is read again once that has reset", read(says(window("five_hour", 1, -1), window("seven_day", 1, 900)), 300), OPUS, { kind: "to_read" }],
    ["is used up for now when it does not say until when", read(says(window("five_hour", 1))), OPUS, { kind: "used_up" }],
  ];
  it.each(cases)("%s", (_what, reading, model, standing) => {
    expect(standingBy(reading, model, NOW)).toEqual(standing);
  });
});

const ref = (name: string): ClaudeAccountRef => ({ name, who: `who-${name}` });
const ORDER = ["one", "two", "three"].map(ref);
const ON: ClaudeAccountsOfRunner = { directory: "/accounts", accounts: Object.fromEntries(ORDER.map(({ name, who }) => [name, { who, since: null }])) };

const LEFT: AccountUsage = { last: read(says(window("five_hour", 0.1, 60))) };
const full = (resetsIn: number): AccountUsage => ({ last: read(says(window("five_hour", 1, resetsIn))) });
const FAILED: AccountUsage = { ...LEFT, last: read(says(window("five_hour", 0.1, 60)), 30), failedUntil: NOW + 10 * MINUTE };

const gone = (...names: string[]): ClaudeAccountsOfRunner => ({ ...ON, accounts: Object.fromEntries(Object.entries(ON.accounts).filter(([name]) => !names.includes(name))) });

function next(usage: Readonly<Record<string, AccountUsage>>, limits: Readonly<Record<string, AccountWait>> = {}, on = ON) {
  const known = new Map(Object.entries(limits).map(([name, wait]) => [`mini/claude/${name}`, wait]));
  const accounts = standingsOf(ORDER, { runnerId: "mini", on, daemonKnows: true, limits: known, usageOf: ({ name }) => usage[name] ?? {}, modelOf: () => null, now: new Date(NOW) });
  const first = firstOf(accounts);
  return [first?.ref.name, first?.standing.kind, first !== undefined && "until" in first.standing ? first.standing.until : undefined];
}

describe("the account a turn begins on", () => {
  it("is the first in the order with usage left, also when a later one was used last", () => {
    expect(next({ one: LEFT, two: LEFT, three: LEFT })).toEqual(["one", "usable", undefined]);
    expect(next({ one: full(60), two: LEFT, three: LEFT })).toEqual(["two", "usable", undefined]);
    expect(next({ one: full(60), two: LEFT }, { two: { failure: "quota", until: at(30) } })).toEqual(["three", "to_read", undefined]);
  });

  it("is waited for while its usage is not known, whatever is known of the ones after it", () => {
    expect(next({ two: LEFT })).toEqual(["one", "to_read", undefined]);
  });

  it("is passed over once it could not be read: what was read before does not stand in for that", () => {
    expect(next({ one: FAILED, two: LEFT })).toEqual(["two", "usable", undefined]);
  });

  it("is waited for while it is held back for a moment", () => {
    expect(next({ one: LEFT, two: LEFT }, { one: { failure: "rate_limited", until: at(1) } })).toEqual(["one", "rate_limited", at(1)]);
    // Unless it is used up besides: then there is nothing to wait for.
    expect(next({ one: full(60), two: LEFT }, { one: { failure: "rate_limited", until: at(1) } })).toEqual(["two", "usable", undefined]);
  });

  it("is passed over at a limit until the later of what the limit and the reading say", () => {
    expect(next({ one: full(60), two: full(500), three: full(500) }, { one: { failure: "quota", until: at(30) } })).toEqual(["one", "used_up", at(60)]);
    expect(next({ one: full(60), two: full(500), three: full(500) }, { one: { failure: "quota", until: at(90) } })).toEqual(["one", "used_up", at(90)]);
  });

  it("is the one that can be used soonest when none can, and one that is not there only when no other is", () => {
    expect(next({ one: full(900), two: full(60), three: full(61) })).toEqual(["two", "used_up", at(60)]);
    expect(next({ one: full(900), two: FAILED, three: full(61) })).toEqual(["two", "unread", at(10)]);
    expect(next({ two: { last: read(says(window("five_hour", 1))) }, three: full(61) }, {}, gone("one"))).toEqual(["three", "used_up", at(61)]);
    expect(next({}, {}, gone("one", "two", "three"))).toEqual(["one", "unavailable", undefined]);
  });

  it("is never one signed in to by somebody else since it was chosen", () => {
    const taken: ClaudeAccountsOfRunner = { ...ON, accounts: { ...ON.accounts, one: { who: "somebody-else", since: at(-5).toISOString() } } };
    expect(next({ one: LEFT, two: LEFT }, {}, taken)).toEqual(["two", "usable", undefined]);
  });
});
