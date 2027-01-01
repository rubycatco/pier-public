// When an account's usage is read for the choice among an agent's accounts, and what a failed read leaves (T-2322, T-2403).

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { ACCOUNT_NOT_SAID, USAGE_LATE, type ClaudeAccountRef, type RuntimeUsageDto } from "@pier/shared/protocol";

import type { AccountReading } from "./accountOrder.ts";
import { createAccountUsages } from "./accountUsage.ts";
import type { ClaudeAccountsOfRunner } from "./claudeAccounts.ts";

const TEAM: ClaudeAccountRef = { name: "team", who: "keel" };
const ON: ClaudeAccountsOfRunner = { accounts: {} };
const MINUTE = 60_000;
const PAUSE = "15000 ms";

const LATE: RuntimeUsageDto = { status: "unavailable", reason: USAGE_LATE };
const SIGNED_OUT: RuntimeUsageDto = { status: "reauth_required", reason: "Pier could not confirm the Claude account team: Nobody is signed in to it." };
const left = (ratio: number): RuntimeUsageDto => ({ status: "available", rate_limited: false, windows: [{ id: "five_hour", label: "5 hours", used_ratio: ratio }] });

let now: number;
let kept: AccountReading | undefined;
/** What the database has from before the server started. */
let stored: AccountReading | undefined;
let online: boolean;
let loadFails: boolean;
/** What each read says, in turn; past them, that Claude Code was too slow. */
let answers: (() => Promise<RuntimeUsageDto | undefined>)[];
let asked: string[];
/** Runs in the pause between two reads. */
let meanwhile: () => void;
let logged: string[];

const reading = (ratio: number): AccountReading => ({ readAt: now, usage: left(ratio) });
const onRead = vi.fn();
const usages = () =>
  createAccountUsages({
    usage: {
      claudeReading: () => kept,
      loadClaudeReading: async () => {
        asked.push("database");
        if (loadFails) throw new Error("The database is away.");
        kept ??= stored;
        return stored !== undefined;
      },
      readClaude: async (runnerId, { name }) => {
        asked.push(`${runnerId} ${name}`);
        const said = await (answers.shift() ?? (async () => LATE))();
        if (said?.status === "available") kept = { readAt: now, usage: said };
        return said;
      },
    },
    isRunnerOnline: () => online,
    onRead,
    now: () => now,
    wait: async (ms) => {
      asked.push(`${ms} ms`);
      now += ms;
      meanwhile();
    },
  });
type Usages = ReturnType<typeof usages>;
/** For how many minutes from now the account is passed over. */
const passedOver = (known: Usages): number | undefined => {
  const { failedUntil } = known.of("mini", TEAM, ON);
  return failedUntil === undefined ? undefined : (failedUntil - now) / MINUTE;
};
/** What is read of it when it may be asked again. */
const nextRead = async (known: Usages): Promise<readonly string[]> => {
  now += (passedOver(known) ?? 0) * MINUTE;
  asked = [];
  await known.read("mini", TEAM);
  return asked;
};

beforeEach(() => {
  now = Date.parse("2026-12-05T12:00:00Z");
  [kept, stored, online, answers, asked, meanwhile, logged] = [undefined, undefined, true, [], [], () => {}, []];
  loadFails = false;
  onRead.mockClear();
  vi.spyOn(console, "error").mockImplementation((...said: unknown[]) => void logged.push(said.map(String).join(" ")));
});
afterEach(() => vi.restoreAllMocks());

describe("reading an account", () => {
  it("looks first at what the database has, once, and only then asks", async () => {
    stored = reading(0.3);
    const known = usages();
    await known.read("mini", TEAM);
    expect(asked).toEqual(["database"]);
    expect(known.of("mini", TEAM, ON)).toEqual({ last: stored });
    // That it is too old to count is for the next pass to say, which asks again.
    answers = [async () => left(0.4)];
    await known.read("mini", TEAM);
    expect(asked).toEqual(["database", "mini team"]);
    expect(onRead).toHaveBeenCalledTimes(2);
  });

  it("asks once more after a while when that said nothing, and no third time", async () => {
    answers = [async () => LATE, async () => left(0.4)];
    const known = usages();
    await known.read("mini", TEAM);
    expect(asked).toEqual(["database", "mini team", PAUSE, "mini team"]);
    expect(known.of("mini", TEAM, ON)).toEqual({ last: reading(0.4) });
  });

  it("is one read for all who ask at the same time, and two when it fails", async () => {
    const first = Promise.withResolvers<RuntimeUsageDto>();
    answers = [() => first.promise];
    const known = usages();
    const all = Promise.all(Array.from({ length: 8 }, () => known.read("mini", TEAM)));
    await vi.waitFor(() => expect(asked).toEqual(["database", "mini team"]));
    // Nothing that is known already says yes meanwhile.
    expect(known.of("mini", TEAM, ON)).toEqual({ last: undefined });
    first.resolve(LATE);
    await all;
    expect(asked).toEqual(["database", "mini team", PAUSE, "mini team"]);
    expect(onRead).toHaveBeenCalledTimes(1);
    expect(passedOver(known)).toBe(2);
  });
});

describe("an account that cannot be read", () => {
  it("is not asked for two minutes after two reads, then once each time, and never for longer", async () => {
    const known = usages();
    kept = reading(0.1);
    now += 6 * MINUTE;
    await known.read("mini", TEAM);
    expect(passedOver(known)).toBe(2);
    // What was read before is still there, for accountOrder.ts to say how long it tells anything.
    expect(known.of("mini", TEAM, ON).last).toEqual(kept);

    for (let time = 0; time < 5; time += 1) {
      // oxlint-disable-next-line no-await-in-loop -- one after the other.
      expect(await nextRead(known)).toEqual(["mini team"]);
      expect(passedOver(known)).toBe(2);
    }
    answers = [async () => left(0.4)];
    await nextRead(known);
    expect(known.of("mini", TEAM, ON)).toEqual({ last: reading(0.4) });
    // From the start again.
    expect(await nextRead(known)).toEqual(["mini team", PAUSE, "mini team"]);
    expect(passedOver(known)).toBe(2);
  });

  it("is not, whoever asks for it meanwhile", async () => {
    const known = usages();
    await known.read("mini", TEAM);
    asked = [];
    now += 2 * MINUTE - 1;
    await known.read("mini", TEAM);
    expect(asked).toEqual([]);
    now += 1;
    await known.read("mini", TEAM);
    expect(asked).toEqual(["mini team"]);
  });

  it("is so no more once it was read for the Computers page, and its next failure is the first again", async () => {
    const known = usages();
    await known.read("mini", TEAM);
    await nextRead(known);
    expect(passedOver(known)).toBe(2);
    now += MINUTE;
    kept = reading(0.2);
    expect(known.of("mini", TEAM, ON)).toEqual({ last: kept });
    expect(await nextRead(known)).toEqual(["mini team", PAUSE, "mini team"]);
    expect(passedOver(known)).toBe(2);
  });

  it.each([
    ["is too slow", async () => LATE],
    ["fails in Pier", () => Promise.reject(new Error("The database is away."))],
  ])("is not given up when it was read for that page between the two reads, and the second %s", async (_what, second) => {
    const known = usages();
    answers = [async () => LATE, second];
    meanwhile = () => (kept = reading(0.2));
    await known.read("mini", TEAM);
    expect(asked).toEqual(["database", "mini team", PAUSE, "mini team"]);
    expect(known.of("mini", TEAM, ON)).toEqual({ last: kept });
    meanwhile = () => {};
    expect(await nextRead(known)).toEqual(["mini team", PAUSE, "mini team"]);
  });

  it("counts for nothing what was read before the answer that it is not signed in as chosen, however new", async () => {
    const known = usages();
    answers = [async () => LATE, async () => SIGNED_OUT];
    meanwhile = () => (kept = reading(0.2));
    await known.read("mini", TEAM);
    now += 1_000;
    expect(known.of("mini", TEAM, ON).last).toBeUndefined();
    expect(passedOver(known)).toBeGreaterThan(1.9);
    // Until it is read again.
    kept = reading(0.3);
    expect(known.of("mini", TEAM, ON)).toEqual({ last: kept });
  });

  it("has that answer held against it until it is read again, however often reads say nothing meanwhile", async () => {
    const known = usages();
    kept = reading(0.1);
    now += 6 * MINUTE;
    answers = [async () => SIGNED_OUT];
    await known.read("mini", TEAM);
    for (let time = 0; time < 3; time += 1) {
      expect(known.of("mini", TEAM, ON).last).toBeUndefined();
      // oxlint-disable-next-line no-await-in-loop -- one after the other.
      expect(await nextRead(known)).toEqual(["mini team"]);
    }
    expect(known.of("mini", TEAM, ON).last).toBeUndefined();
    expect(passedOver(known)).toBe(2);
    // One for the Computers page tells again, also when it came in while such a read was under way.
    answers = [
      async () => {
        kept = reading(0.2);
        now += 1_000;
        return LATE;
      },
    ];
    await nextRead(known);
    expect(known.of("mini", TEAM, ON).last).toEqual(kept);
    expect(passedOver(known)).toBe(2);
  });

  it("is read again when a read failed in Pier, its database's too", async () => {
    const known = usages();
    loadFails = true;
    answers = [() => Promise.reject(new Error("The database is away.")), async () => left(0.4)];
    await known.read("mini", TEAM);
    expect(asked).toEqual(["database", "mini team", PAUSE, "mini team"]);
    expect(known.of("mini", TEAM, ON)).toEqual({ last: reading(0.4) });
  });

  it("still is after a refresh there that failed, or that shows what was read before", async () => {
    const known = usages();
    const before = reading(0.2);
    await known.read("mini", TEAM);
    now += MINUTE;
    for (const shown of [before, { readAt: now, usage: LATE }, { readAt: now, usage: { ...left(0), windows: [] } as RuntimeUsageDto }]) {
      kept = shown;
      expect(passedOver(known)).toBe(1);
    }
  });

  it("is given up at once when the answer is that it is not signed in as chosen", async () => {
    answers = [async () => SIGNED_OUT];
    const known = usages();
    await known.read("mini", TEAM);
    expect(asked).toEqual(["database", "mini team"]);
    expect(passedOver(known)).toBe(2);
  });

  it("does not have it held against it that its computer went away, before the second read either", async () => {
    const known = usages();
    answers = [async () => ((online = false), undefined)];
    await known.read("mini", TEAM);
    expect(asked).toEqual(["database", "mini team"]);
    expect(known.of("mini", TEAM, ON)).toEqual({ last: undefined });

    online = true;
    meanwhile = () => (online = false);
    expect(await nextRead(known)).toEqual(["mini team", PAUSE]);
    expect(known.of("mini", TEAM, ON)).toEqual({ last: undefined });
    // Nor does it when it is back by then, or when the read fails in Pier because of it.
    [online, meanwhile] = [true, () => known.disconnected("mini")];
    expect(await nextRead(known)).toEqual(["mini team", PAUSE]);
    expect(known.of("mini", TEAM, ON)).toEqual({ last: undefined });
    answers = [async () => Promise.reject((known.disconnected("mini"), new Error("gone")))];
    expect(await nextRead(known)).toEqual(["mini team"]);
    expect(known.of("mini", TEAM, ON)).toEqual({ last: undefined });

    // Another computer's going is nothing to this one, and nothing of the above counts towards the next.
    meanwhile = () => known.disconnected("studio");
    expect(await nextRead(known)).toEqual(["mini team", PAUSE, "mini team"]);
    expect(passedOver(known)).toBe(2);
  });

  it("is kept apart from whoever else is signed in under the same name, and from other computers", async () => {
    const known = usages();
    await known.read("mini", TEAM);
    expect(known.of("mini", TEAM, ON).failedUntil).toBeDefined();
    expect(known.of("mini", { ...TEAM, who: "alice" }, ON).failedUntil).toBeUndefined();
    expect(known.of("studio", TEAM, ON).failedUntil).toBeUndefined();
  });

  it("is logged by its name with why, in none of the daemon's or an error's own words", async () => {
    const reasons: [() => Promise<RuntimeUsageDto | undefined>, string][] = [
      [async () => LATE, "Claude Code did not answer in time"],
      [async () => ({ status: "unavailable", reason: `Pier could not confirm the Claude account team: ${ACCOUNT_NOT_SAID}` }), "Claude Code did not say who is signed in"],
      [async () => ({ status: "unavailable", reason: "keel@example.com is held back" }), "Claude Code could not say"],
      [async () => ({ status: "unsupported", reason: "keel@example.com" }), "Claude Code there cannot say"],
      [async () => ({ ...left(0), windows: [], account: "keel@example.com" }) as RuntimeUsageDto, "Claude Code named none of the account's own limits"],
      [async () => SIGNED_OUT, "it is not signed in as chosen, or has to be signed in to again"],
      [async () => undefined, "its computer did not answer"],
      [() => Promise.reject(Object.assign(new Error("keel@example.com"), { name: "keel@example.com" })), "reading it failed in Pier itself"],
    ];
    const known = usages();
    await known.read("mini", TEAM);
    expect(logged).toEqual([
      "The usage of the Claude account team on runner mini was not read: Claude Code did not answer in time. It is read again in 15 seconds.",
      "The usage of the Claude account team on runner mini was not read: Claude Code did not answer in time. It is not asked again for 2 minutes.",
    ]);
    logged = [];
    for (const [answer] of reasons) {
      answers = [answer];
      // oxlint-disable-next-line no-await-in-loop -- one after the other.
      await nextRead(known);
    }
    expect(logged).toEqual(reasons.map(([, why]) => `The usage of the Claude account team on runner mini was not read: ${why}. It is not asked again for 2 minutes.`));
  });
});
