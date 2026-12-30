import { afterEach, describe, expect, it, vi } from "vitest";

import { span } from "@pier/shared/protocol";

import {
  balanceText,
  heldResets,
  keepPendingReset,
  pendingReset,
  planWindows,
  percentUsed,
  randomUuid,
  readAgo,
  resetBody,
  resetCount,
  resetNote,
  shortWindow,
  underWindows,
  upcoming,
  usageLevel,
  usageRuntimes,
} from "./runtimeUsage.ts";

const NOW = new Date("2026-12-07T10:00:00.000Z");
const at = (iso: string): string => `at ${iso.slice(11, 16)}`;

describe("the windows of one of several accounts", () => {
  const windows = [
    { label: "Current session", used_ratio: 0.12, resets_at: "2026-12-07T14:00:00.000Z" },
    { label: "Current week (all models)", used_ratio: 0.57, resets_at: "2026-12-09T04:00:00.120Z" },
    { label: "Current week (Fable)", used_ratio: 0.13, resets_at: "2026-12-09T04:00:00.480Z" },
    { id: "extra_usage", label: "Extra usage", used_ratio: 0.832 },
  ];

  it("have short names, and leave out what holds nobody up", () => {
    expect(planWindows(windows).map(({ label }) => shortWindow(label))).toEqual(["Session", "Week", "Week (Fable)"]);
    expect(shortWindow("Codex · 1 week")).toBe("Codex · 1 week");
  });

  it("say each reset once, then what was spent over the plan", () => {
    expect(underWindows(windows, NOW, at)).toEqual(["Resets: session at 14:00, week at 04:00", "Extra usage: 83% used"]);
    // A reset that has passed says nothing of the next one.
    expect(underWindows([{ ...windows[0]!, resets_at: "2026-12-07T09:00:00.000Z" }], NOW, at)).toEqual([]);
  });
});

describe("a computer's runtime usage", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("is asked of the runtimes its daemon found installed and signed in", () => {
    expect(usageRuntimes({ runtimes: { claude: { status: "ok", models: [] }, antigravity: { status: "unavailable", reason: "not installed" }, codex: { status: "ok", models: [] } } })).toEqual([
      "claude",
      "codex",
    ]);
    expect(usageRuntimes({ runtimes: null })).toEqual([]);
  });

  it("shows how much is used as a percentage, a little as a little and a full window as full", () => {
    expect([0, 0.004, 0.0778, 0.76, 0.999, 1, 1.4].map(percentUsed)).toEqual(["0%", "<1%", "8%", "76%", ">99%", "100%", "100%"]);
    expect([0.5, 0.8, 1].map(usageLevel)).toEqual(["normal", "high", "full"]);
  });

  it("says when a window resets only for a time still to come, as some runtimes report 1970 for none", () => {
    expect(resetNote({ resets_at: "2026-12-07T13:20:00.000Z" }, NOW, at)).toBe("Resets in 3 h 20 min, at 13:20");
    expect(resetNote({ resets_at: "1970-01-01T00:00:00.000Z" }, NOW, at)).toBeUndefined();
    expect(resetNote({}, NOW, at)).toBeUndefined();
    expect(upcoming("not a time", NOW)).toBeUndefined();
    expect([30_000, 12 * 60_000, 2 * 3_600_000, 5 * 86_400_000 + 3_600_000].map(span)).toEqual(["under a minute", "12 min", "2 h", "5 d 1 h"]);
    expect(readAgo("2026-12-07T09:58:00.000Z", NOW)).toBe("2 min ago");
    expect(readAgo("2026-12-07T09:59:40.000Z", NOW)).toBe("just now");
  });

  it("shows a credits balance without a unit, and a long number shortened", () => {
    expect(balanceText("1234.5678900000")).toBe("1,234.57");
    expect(balanceText("$12")).toBe("$12");
  });

  it("lists the limit resets that can be spent now", () => {
    const usage = {
      status: "available",
      rate_limited: false,
      windows: [],
      limit_resets: {
        available: 1,
        resets: [
          { id: "a", status: "available" },
          { id: "b", status: "redeemed" },
        ],
      },
    } as const;

    expect(heldResets(usage).map((reset) => reset.id)).toEqual(["a"]);
    expect(heldResets({ status: "unsupported", reason: "no" })).toEqual([]);
    expect([resetCount(1), resetCount(2)]).toEqual(["1 limit reset", "2 limit resets"]);
  });

  it("names each attempt to spend one with a fresh UUID the server takes", () => {
    const keys = new Set(Array.from({ length: 50 }, randomUuid));

    expect(keys.size).toBe(50);
    for (const key of keys) expect(key).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  });

  it("keeps an attempt with the account it was confirmed on, and reads one kept before accounts were named", () => {
    const kept = new Map<string, string>();
    vi.stubGlobal("sessionStorage", {
      getItem: (name: string) => kept.get(name) ?? null,
      setItem: (name: string, value: string) => void kept.set(name, value),
      removeItem: (name: string) => void kept.delete(name),
    });
    const key = randomUuid();

    // What it names the account by is the server's own affair, spaces included.
    for (const accountRef of ["ref-of-ada", "ref of ada", undefined]) {
      keepPendingReset("mini", "codex", { key, accountRef });
      expect(pendingReset("mini", "codex")).toEqual({ key, accountRef });
    }
    expect(pendingReset("mini", "claude")).toBeUndefined();
    keepPendingReset("mini", "codex", undefined);
    expect(pendingReset("mini", "codex")).toBeUndefined();

    kept.set("pier.limitReset.mini.codex", key);
    const old = pendingReset("mini", "codex");
    expect(old).toEqual({ key, accountRef: undefined });
    expect(resetBody(old!)).toStrictEqual({ idempotency_key: key });
    expect(resetBody({ key, accountRef: "ref-of-ada" })).toStrictEqual({ idempotency_key: key, account_ref: "ref-of-ada" });
  });
});
