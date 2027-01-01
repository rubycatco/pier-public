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
    ["still counts, however old, until a full window resets", read(says(window("five_hour", 1, 1)), 300), OPUS, { kind: "used_up", until: at(1) }],
    ["still counts for the other full window once one has reset", read(says(window("five_hour", 1, -1), window("seven_day", 0.96, 900)), 300), OPUS, { kind: "used_up", until: at(900) }],
    ["is used up for now when it does not say until when", read(says(window("five_hour", 1))), OPUS, { kind: "used_up" }],
  ];
  it.each(cases)("%s", (_what, reading, model, standing) => {
    expect(standingBy(reading, model, NOW)).toEqual(standing);
  });
});

describe("a reading that is not recent", () => {
  const OLD: AccountStanding = { kind: "usable", old: true };
  const TO_READ: AccountStanding = { kind: "to_read" };
  const five = (ratio: number, resetsIn = 200) => window("five_hour", ratio, resetsIn);
  const week = (ratio: number, resetsIn = 3_000) => window("seven_day", ratio, resetsIn);
  const cases: readonly (readonly [string, Parameters<typeof standingBy>[0], AccountStanding])[] = [
    // A point and a half of the five hours a minute, and a tenth of one of the week.
    ["begins a turn while five hours may still be under 80%", read(says(five(0.18), week(0.36)), 41), OLD],
    ["and no longer than that", read(says(five(0.18), week(0.36)), 42), TO_READ],
    ["does for less long the more was used", read(says(five(0.7), week(0.1)), 6.6), OLD],
    ["and no longer than that either", read(says(five(0.7), week(0.1)), 6.7), TO_READ],
    ["and not at all close to 80%", read(says(five(0.76), week(0.1)), 5), TO_READ],
    ["does by the week too", read(says(five(0), week(0.75)), 49), OLD],
    ["and only for as long as that may be under 80%", read(says(five(0), week(0.75)), 50.1), TO_READ],
    ["never does past 80% of either", read(says(five(0), week(0.81)), 1), TO_READ],
    ["does without a word of when the windows reset, for no longer than 53 minutes", read(says(window("five_hour", 0), window("seven_day", 0)), 53), OLD],
    ["and not after", read(says(window("five_hour", 0), window("seven_day", 0)), 54), TO_READ],
    ["does not with only one of the account's own windows", read(says(week(0)), 6), TO_READ],
    ["nor with only the other", read(says(five(0)), 6), TO_READ],

    ["counts a window from zero at its reset, however full it was", read(says(five(1, -20), week(0.3)), 300), OLD],
    ["and from then on as any", read(says(five(1, -80), week(0.3)), 300), TO_READ],
    ["does so at once, though it was read just before", read(says(five(0.9, -1), week(0.3)), 2), OLD],
    ["does so for that window alone: the week is still used up", read(says(five(1, -1), week(0.96)), 300), { kind: "used_up", until: at(3_000) }],
    ["or nearly", read(says(five(1, -1), week(0.9)), 300), TO_READ],
    ["or used up until nobody knows when", read(says(five(1, -1), window("seven_day", 0.96)), 300), TO_READ],
    ["does not count a reset from before it was read", read(says(five(0.9, -10), week(0.3)), 6), TO_READ],
    ["goes by the week of the model too", read(says(five(0), week(0.1), window("seven_day_opus", 0.85, 3_000)), 6), TO_READ],
    ["but not by another model's", read(says(five(0), week(0.1), window("seven_day_sonnet", 0.85, 3_000)), 6), OLD],
  ];
  it.each(cases)("%s", (_what, reading, standing) => {
    expect(standingBy(reading, "claude-opus-5-6", NOW)).toEqual(standing);
  });

  it("would have been let go on in time at the fastest rise seen", () => {
    // Points of the five hours in so many minutes, on the evening of 2026-12-31 (T-2589).
    const seen = [[10, 21], [20, 33], [30, 51], [40, 64], [50, 70]] as const;
    for (const [minutes, points] of seen) {
      const highest = Array.from({ length: 95 }, (_, percent) => percent).filter((percent) => standingBy(read(says(five(percent / 100), week(0)), minutes), null, NOW).kind === "usable").at(-1)!;
      expect(highest + points).toBeLessThan(95);
    }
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

  it("is passed over once it could not be read, and what was read before no longer tells", () => {
    expect(next({ one: FAILED, two: LEFT })).toEqual(["two", "usable", undefined]);
    // That it may be asked again says nothing of what it has used.
    expect(next({ one: { ...FAILED, failedUntil: NOW }, two: LEFT })).toEqual(["one", "to_read", undefined]);
  });

  it("is gone on with though it could not be read, while an earlier reading tells that it is far from used up", () => {
    const far = read(says(window("five_hour", 0.18, 60), WEEK), 30);
    expect(next({ one: { last: far, failedUntil: NOW + MINUTE }, two: LEFT })).toEqual(["one", "usable", undefined]);
    expect(next({ one: { last: undefined, failedUntil: NOW + MINUTE }, two: LEFT })).toEqual(["two", "usable", undefined]);
    // Nor is a limit that Claude Code reported undone by it.
    expect(next({ one: { last: far }, two: LEFT }, { one: { failure: "quota", until: at(30) } })).toEqual(["two", "usable", undefined]);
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
