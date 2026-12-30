import { describe, expect, it } from "vitest";

import type { RuntimeLoginDto, RuntimeUsageResponse } from "@pier/shared/protocol";

import { accountInUse, codeIn, endOf, endSays, foundOut, listedSignedOut, maybeMac, needsSignIn, signedOut, signInNow, stillOpen, timeLeft, usageCards, vendorOf, type SignInCode } from "./runtimeLogin.ts";

const NOW = Date.parse("2026-12-27T18:00:00.000Z");
const at = (ms: number): string => new Date(NOW + ms).toISOString();
const waiting = (over: Partial<RuntimeLoginDto> = {}): RuntimeLoginDto => ({
  id: "one",
  status: "waiting",
  verification_url: "https://auth.openai.com/codex/device",
  user_code: "WXYZ-12345",
  expires_at: at(60_000),
  ...over,
});
const seen = (over: Partial<RuntimeLoginDto> = {}): SignInCode => codeIn(waiting(over))!;
const how = (over: Partial<Parameters<typeof signInNow>[0]>) => signInNow({ answer: null, seen: undefined, watched: undefined, now: NOW, ...over });

const says = (login: Omit<RuntimeLoginDto, "id">) => endSays({ id: "one", ...login }, "Codex", "mini");
const usage = (over: Partial<RuntimeUsageResponse>): RuntimeUsageResponse => ({
  runner_id: "r",
  runtime: "codex",
  read_at: at(0),
  can_redeem: false,
  usage: { status: "available", account: "ada@example.com", rate_limited: false, windows: [] },
  ...over,
});

const asked = (before: RuntimeLoginDto | null | undefined) => ({ before, until: NOW, failure: "The Pier server cannot be reached.", refused: false });

describe("signInNow", () => {
  it("shows the code of one that waits, also on a page that did not start it", () => {
    expect(how({ answer: waiting() })).toEqual({ kind: "code", code: seen() });
    expect(how({ answer: undefined })).toBeUndefined();
    expect(how({})).toBeUndefined();
  });

  it("takes the code away once it has expired, by the time or by the server's word", () => {
    expect(how({ answer: waiting({ expires_at: at(0) }), watched: "one" })).toMatchObject({ kind: "expired", id: "one", message: expect.stringContaining("has expired") });
    expect(how({ answer: { id: "one", status: "waiting", message: "The code has expired. Waiting." } })).toEqual({ kind: "expired", id: "one", message: "The code has expired. Waiting." });
  });

  it("tells how one ended only where it was seen to wait", () => {
    const failed: RuntimeLoginDto = { id: "one", status: "failed", message: "Refused." };
    expect(how({ answer: failed })).toBeUndefined();
    expect(how({ answer: failed, watched: "another", seen: seen({ id: "another" }) })).toBeUndefined();
    expect(how({ answer: failed, watched: "one" })).toEqual({ kind: "ended", login: failed });
  });

  it("goes on showing the code while a server that restarted has not heard of it, then says that nobody knows", () => {
    expect(how({ seen: seen(), watched: "one" })).toEqual({ kind: "code", code: seen() });
    expect(how({ seen: seen({ expires_at: at(-1) }), watched: "one" })).toMatchObject({ kind: "ended", login: { id: "one", status: "unknown" } });
    // Reloaded meanwhile: the code is not kept.
    expect(how({ watched: "one" })).toMatchObject({ kind: "ended", login: { status: "unknown" } });
    // Not asked yet, or in vain: it may still wait.
    expect(how({ answer: undefined, watched: "one" })).toEqual({ kind: "unread", id: "one" });
  });

  it("goes on asking while there may be news", () => {
    expect(stillOpen(waiting(), undefined)).toBe(true);
    expect(stillOpen(null, "one")).toBe(true);
    expect(stillOpen(null, undefined)).toBe(false);
    expect(stillOpen(undefined, "one")).toBe(true);
    expect(stillOpen(undefined, undefined)).toBe(false);
    expect(stillOpen({ id: "one", status: "signed_in" }, "one")).toBe(false);
  });
});

describe("endOf", () => {
  it("names each end once, and one that turned out to have gone through again", () => {
    expect([endOf(undefined), endOf(null), endOf(waiting())]).toEqual([undefined, undefined, undefined]);
    expect(endOf({ id: "one", status: "unknown" })).not.toBe(endOf({ id: "one", status: "signed_in" }));
    expect(endOf({ id: "one", status: "signed_in", email: "bob@example.com" })).toBe(endOf({ id: "one", status: "signed_in" }));
  });
});

describe("foundOut", () => {
  const old: RuntimeLoginDto = { id: "old", status: "cancelled" };
  const ended: RuntimeLoginDto = { id: "one", status: "failed", message: "Refused." };

  it("waits for a code for as long as one may come", () => {
    expect(foundOut(asked(null), null, NOW)).toBeUndefined();
    expect(foundOut(asked(old), old, NOW - 1)).toBeUndefined();
    expect(foundOut(asked(null), waiting(), NOW + 1)).toBeUndefined();
    expect(foundOut(asked(null), null, NOW + 1)).toBe("none");
    expect(foundOut(asked(old), old, NOW + 1)).toBe("none");
  });

  it("knows one that ended for its own only by what was there before", () => {
    expect(foundOut(asked(null), ended, NOW)).toBe("ended");
    expect(foundOut(asked(old), ended, NOW)).toBe("ended");
    expect(foundOut(asked(undefined), ended, NOW)).toBeUndefined();
  });
});

describe("timeLeft", () => {
  it("counts whole minutes, and seconds in the last one", () => {
    expect(timeLeft(at(15 * 60_000), NOW)).toBe("15 minutes");
    expect(timeLeft(at(14 * 60_000 + 59_000), NOW)).toBe("14 minutes");
    expect(timeLeft(at(61_000), NOW)).toBe("1 minute");
    expect(timeLeft(at(60_000), NOW)).toBe("60 seconds");
    expect(timeLeft(at(900), NOW)).toBe("1 second");
    expect(timeLeft(at(-5_000), NOW)).toBe("0 seconds");
  });
});

describe("endSays", () => {
  it("names the account it went through for, where that is known", () => {
    expect(says({ status: "signed_in", email: "bob@example.com" })).toEqual({ text: "Codex on mini is signed in to bob@example.com.", tone: "fine" });
    expect(says({ status: "signed_in" })).toEqual({ text: "Codex on mini is signed in.", tone: "fine" });
  });

  it("gives the reason of any other end, and says where to look when nobody knows", () => {
    expect(says({ status: "failed", message: "Nobody confirmed the code in time." })).toEqual({ text: "Nobody confirmed the code in time.", tone: "warn" });
    expect(says({ status: "failed" }).text).toBe("The sign-in failed.");
    expect(says({ status: "cancelled" })).toEqual({ text: "Sign-in cancelled.", tone: "fine" });
    expect(says({ status: "cancelled", message: "The daemon on this computer stopped while it waited." }).tone).toBe("warn");
    expect(says({ status: "unknown" })).toEqual({ text: "It is not known how the sign-in ended. This card shows the account Codex is on.", tone: "warn" });
  });
});

describe("the account in use", () => {
  it("is not that of an earlier read once the runtime says its sign-in must be renewed", () => {
    expect(accountInUse(undefined)).toBeUndefined();
    expect(signedOut(undefined)).toBe(false);
    expect(accountInUse(usage({}))).toBe("ada@example.com");
    expect(signedOut(usage({ refresh_failed: { status: "unavailable", reason: "Too slow.", at: at(0) } }))).toBe(false);
    const lapsed = usage({ refresh_failed: { status: "reauth_required", reason: "Sign in again.", at: at(0) } });
    expect([signedOut(lapsed), accountInUse(lapsed)]).toEqual([true, undefined]);
    expect(signedOut(usage({ usage: { status: "reauth_required", reason: "Sign in." } }))).toBe(true);
  });

  it("is not that of usage read before the daemon listed the runtime as signed in nowhere", () => {
    const before = usage({ read_at: at(-3 * 3_600_000) });
    expect([needsSignIn(before, NOW), accountInUse(before, NOW)]).toEqual([true, undefined]);
    expect([needsSignIn(before, undefined), accountInUse(before, undefined)]).toEqual([false, "ada@example.com"]);
    expect(needsSignIn(undefined, NOW)).toBe(true);
    expect(needsSignIn(usage({ read_at: at(1), usage: { status: "unavailable", reason: "Too slow." } }), NOW)).toBe(true);
  });

  it("is that of usage read since, as after a sign-in that the list does not know of yet", () => {
    const since = usage({ read_at: at(1) });
    expect([needsSignIn(since, NOW), accountInUse(since, NOW)]).toEqual([false, "ada@example.com"]);
  });
});

describe("the runtimes with a card", () => {
  const out = { status: "unavailable", reason: "It is not logged in on this computer.", signed_out: true } as const;
  const ok = { status: "ok", models: [] } as const;

  it("take the daemon's word for one signed in nowhere, not that it is unavailable", () => {
    expect([out, ok, { status: "unavailable", reason: "It is not installed on this computer." } as const, undefined].map(listedSignedOut)).toEqual([true, false, false, false]);
  });

  it("are those signed in, and one signed in nowhere that Pier signs in by a code", () => {
    expect(usageCards({ runtimes: { grok: out, claude: ok, pi: out, codex: ok } })).toEqual(["grok", "claude", "codex"]);
  });

  it("are not one that is not installed, or that the owner turned off", () => {
    expect(usageCards({ runtimes: { grok: { status: "unavailable", reason: "It is not installed on this computer." } } })).toEqual([]);
    expect(usageCards({ runtimes: { grok: out, codex: ok }, disabled_runtimes: ["grok", "codex"] })).toEqual([]);
    expect(usageCards({ runtimes: null })).toEqual([]);
  });
});

describe("whose account signs a runtime in", () => {
  it("names the page of each, and what is done with the code there", () => {
    expect(vendorOf("codex")).toMatchObject({ name: "ChatGPT", verb: "Enter", command: "codex" });
    expect(vendorOf("grok")).toMatchObject({ name: "xAI", where: "at accounts.x.ai", verb: "Confirm", command: "grok" });
  });

  it("warns of a Mac's own browser unless the computer is known to be none", () => {
    const machine = { memory: null, disk: null };
    expect(maybeMac({ machine: { ...machine, device: "mac_mini" } })).toBe(true);
    expect(maybeMac({ machine: { ...machine, device: null } })).toBe(true);
    expect(maybeMac({ machine: { ...machine, device: "linux_cloud" } })).toBe(false);
  });
});
