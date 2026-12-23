import type { MessageDto } from "@pier/shared/protocol";
import { afterEach, describe, expect, it, vi } from "vitest";

import { describeActivityRow, groupActivityRowsByDay } from "./activityFeed.ts";
import { buildTimelineItems } from "./messages/activity.ts";
import { formatBuildSummary, formatReleaseTip } from "./release.ts";
import {
  calendarDayKey,
  columnDate,
  createDisplayTimeZoneStore,
  DISPLAY_TIME_ZONE_STORAGE_KEY,
  displayTimeZoneStore,
  filterTimeZoneOptions,
  formatBuiltTimestamp,
  formatClockSeconds,
  formatCompactSidebarTime,
  formatDayDivider,
  formatFullDateTime,
  formatHourMinute,
  formatMessageTime,
  formatTime,
  listTimeZoneOptions,
  normalizeTimeZone,
  sameCalendarDay,
  type TimeZoneStorage,
} from "./time.ts";
import { formatFullUsageDate, formatShortUsageDate } from "./usage/workspaceUsage.ts";

function memoryStorage(initial: Record<string, string> = {}): TimeZoneStorage & { readonly map: Map<string, string> } {
  const map = new Map<string, string>(Object.entries(initial));
  return {
    map,
    getItem: (key) => map.get(key) ?? null,
    setItem: (key, value) => {
      map.set(key, value);
    },
    removeItem: (key) => {
      map.delete(key);
    },
  };
}

function makeChatMessage(id: string, seq: number, createdAt: string): MessageDto {
  return {
    id,
    conversation_id: "conv-1",
    conv_seq: seq,
    sender_id: "actor-1",
    sender_handle: "marlow",
    kind: "chat",
    content: `Message ${seq}`,
    mentions: [],
    created_at: createdAt,
  };
}

describe("display time zone store", () => {
  afterEach(() => {
    displayTimeZoneStore.setPreference(null);
  });

  it("defaults to browser time zone without writing to storage and persists overrides", () => {
    const storage = memoryStorage();
    const store = createDisplayTimeZoneStore({ storage, detectBrowser: () => "America/Los_Angeles" });
    const listener = vi.fn();
    const unsubscribe = store.subscribe(listener);

    expect(store.getPreference()).toBeNull();
    expect(store.getEffective()).toBe("America/Los_Angeles");
    expect(storage.map.size).toBe(0);

    store.setPreference("Asia/Shanghai");
    expect(store.getPreference()).toBe("Asia/Shanghai");
    expect(store.getEffective()).toBe("Asia/Shanghai");
    expect(storage.map.get(DISPLAY_TIME_ZONE_STORAGE_KEY)).toBe("Asia/Shanghai");
    expect(listener).toHaveBeenCalledTimes(1);

    // Setting the same canonical zone again does not notify twice.
    store.setPreference("Asia/Shanghai");
    expect(listener).toHaveBeenCalledTimes(1);

    // Returning to browser default clears the storage key.
    store.setPreference(null);
    expect(store.getPreference()).toBeNull();
    expect(store.getEffective()).toBe("America/Los_Angeles");
    expect(storage.map.has(DISPLAY_TIME_ZONE_STORAGE_KEY)).toBe(false);
    expect(listener).toHaveBeenCalledTimes(2);

    unsubscribe();
  });

  it("ignores invalid values, canonicalizes aliases, and survives throwing storage", () => {
    expect(normalizeTimeZone("Etc/UTC")).toBe("UTC");
    expect(normalizeTimeZone("Mars/Olympus")).toBeNull();
    expect(normalizeTimeZone("   ")).toBeNull();

    const corrupted = memoryStorage({ [DISPLAY_TIME_ZONE_STORAGE_KEY]: "Not/A_Zone" });
    const storeFromCorrupted = createDisplayTimeZoneStore({
      storage: corrupted,
      detectBrowser: () => "Europe/London",
    });
    expect(storeFromCorrupted.getPreference()).toBeNull();
    expect(storeFromCorrupted.getEffective()).toBe("Europe/London");

    storeFromCorrupted.setPreference("Not/A_Zone");
    expect(storeFromCorrupted.getPreference()).toBeNull();

    const throwingStorage: TimeZoneStorage = {
      getItem: () => {
        throw new Error("denied");
      },
      setItem: () => {
        throw new Error("quota");
      },
      removeItem: () => {
        throw new Error("denied");
      },
    };
    const inMemoryStore = createDisplayTimeZoneStore({
      storage: throwingStorage,
      detectBrowser: () => "UTC",
    });
    expect(inMemoryStore.getEffective()).toBe("UTC");
    inMemoryStore.setPreference("Asia/Tokyo");
    expect(inMemoryStore.getPreference()).toBe("Asia/Tokyo");
    expect(inMemoryStore.getEffective()).toBe("Asia/Tokyo");
  });

  it("reloads external storage changes for cross-tab synchronization", () => {
    const storage = memoryStorage();
    const store = createDisplayTimeZoneStore({ storage, detectBrowser: () => "America/Los_Angeles" });
    const listener = vi.fn();
    store.subscribe(listener);

    storage.setItem(DISPLAY_TIME_ZONE_STORAGE_KEY, "Asia/Shanghai");
    store.reloadFromStorage();
    expect(store.getPreference()).toBe("Asia/Shanghai");
    expect(listener).toHaveBeenCalledTimes(1);

    storage.removeItem(DISPLAY_TIME_ZONE_STORAGE_KEY);
    store.reloadFromStorage();
    expect(store.getPreference()).toBeNull();
    expect(listener).toHaveBeenCalledTimes(2);
  });
});

describe("time zone options and search", () => {
  it("lists Browser default and UTC first without duplicates and matches by city or IANA name", () => {
    const options = listTimeZoneOptions("America/Los_Angeles", [
      "Pacific/Kiritimati",
      "Asia/Shanghai",
      "America/Los_Angeles",
      "UTC",
    ]);

    expect(options[0]?.value).toBeNull();
    expect(options[0]?.label).toBe("Browser default (America/Los_Angeles)");
    expect(options[1]?.value).toBe("UTC");
    expect(options[1]?.label).toBe("UTC");

    const values = options.map((option) => option.value);
    expect(new Set(values).size).toBe(values.length);

    expect(filterTimeZoneOptions(options, "los angeles").map((o) => o.value)).toEqual([
      null,
      "America/Los_Angeles",
    ]);
    expect(filterTimeZoneOptions(options, "Asia/Shanghai").map((o) => o.value)).toEqual(["Asia/Shanghai"]);
    expect(filterTimeZoneOptions(options, "kiritimati").map((o) => o.value)).toEqual(["Pacific/Kiritimati"]);
    expect(filterTimeZoneOptions(options, "utc").map((o) => o.value)).toContain("UTC");
    expect(filterTimeZoneOptions(options, "nonexistent-city")).toEqual([]);
  });

  it("preserves modern and legacy IANA aliases in search text across runtime canonicalization", () => {
    const options = listTimeZoneOptions("America/Los_Angeles", [
      "Asia/Calcutta",
      "Asia/Kolkata",
      "Europe/Kiev",
      "Europe/Kyiv",
    ]);

    const kolkataMatches = filterTimeZoneOptions(options, "kolkata");
    const calcuttaMatches = filterTimeZoneOptions(options, "calcutta");
    expect(kolkataMatches).toHaveLength(1);
    expect(calcuttaMatches).toHaveLength(1);
    expect(kolkataMatches[0]?.value).toBe(calcuttaMatches[0]?.value);
    expect(kolkataMatches[0]?.label).toBe("Asia/Kolkata");

    const kyivMatches = filterTimeZoneOptions(options, "kyiv");
    const kievMatches = filterTimeZoneOptions(options, "kiev");
    expect(kyivMatches).toHaveLength(1);
    expect(kievMatches).toHaveLength(1);
    expect(kyivMatches[0]?.value).toBe(kievMatches[0]?.value);

    // Default supported list also keeps Kolkata searchable even when Intl normalizes it to Asia/Calcutta.
    expect(filterTimeZoneOptions(listTimeZoneOptions(), "kolkata").length).toBeGreaterThanOrEqual(1);
  });
});

describe("cross-time-zone conversion (Los Angeles vs Shanghai)", () => {
  it("updates clocks, cross-day dividers, activity day grouping, and hover tooltips together", () => {
    // 2026-12-09 15:30 UTC = LA Dec 9 07:30, Shanghai Dec 9 23:30
    // 2026-12-09 17:15 UTC = LA Dec 9 09:15, Shanghai Dec 10 01:15 (crosses midnight in Shanghai only)
    const msg1At = "2026-12-09T15:30:00.000Z";
    const msg2At = "2026-12-09T17:15:00.000Z";
    const now = new Date("2026-12-09T18:00:00.000Z");

    const messages = [makeChatMessage("m1", 1, msg1At), makeChatMessage("m2", 2, msg2At)];

    // Clocks
    expect(formatHourMinute(msg1At, "America/Los_Angeles")).toBe("07:30");
    expect(formatHourMinute(msg2At, "America/Los_Angeles")).toBe("09:15");
    expect(formatHourMinute(msg1At, "Asia/Shanghai")).toBe("23:30");
    expect(formatHourMinute(msg2At, "Asia/Shanghai")).toBe("01:15");

    // Midnight renders as 00:00, never 24:00
    expect(formatHourMinute("2026-12-09T16:00:00.000Z", "Asia/Shanghai")).toBe("00:00");

    // Timeline cross-day divider
    const laItems = buildTimelineItems(messages, {
      newFrom: undefined,
      myHandle: "marlow",
      tasksByRef: new Map(),
      now,
      timeZone: "America/Los_Angeles",
    });
    expect(laItems[1]?.dayDivider).toBeUndefined();

    const shItems = buildTimelineItems(messages, {
      newFrom: undefined,
      myHandle: "marlow",
      tasksByRef: new Map(),
      now,
      timeZone: "Asia/Shanghai",
    });
    expect(shItems[1]?.dayDivider).toBe("Today");

    // Activity day grouping
    const row1 = describeActivityRow(
      {
        conversation: { id: "c1", kind: "thread", name: null, target: "#general:1" },
        topic: "Morning sync",
        unread: 0,
        unread_capped: false,
        mentioned: false,
        last_chat_at: msg2At,
        last_activity_at: msg2At,
      },
      { myHandle: "marlow", workingByConversationId: new Map(), timeZone: "America/Los_Angeles" },
    );
    const row2 = describeActivityRow(
      {
        conversation: { id: "c2", kind: "thread", name: null, target: "#general:2" },
        topic: "Earlier sync",
        unread: 0,
        unread_capped: false,
        mentioned: false,
        last_chat_at: msg1At,
        last_activity_at: msg1At,
      },
      { myHandle: "marlow", workingByConversationId: new Map(), timeZone: "America/Los_Angeles" },
    );
    expect(row1.timeLabel).toBe("09:15");
    expect(row2.timeLabel).toBe("07:30");

    const laGroups = groupActivityRowsByDay([row1, row2], now, "America/Los_Angeles");
    expect(laGroups.map((group) => ({ key: group.key, label: group.label, count: group.rows.length }))).toEqual([
      { key: "2026-12-09", label: "Today", count: 2 },
    ]);

    const shRow1 = describeActivityRow(
      {
        conversation: { id: "c1", kind: "thread", name: null, target: "#general:1" },
        topic: "Morning sync",
        unread: 0,
        unread_capped: false,
        mentioned: false,
        last_chat_at: msg2At,
        last_activity_at: msg2At,
      },
      { myHandle: "marlow", workingByConversationId: new Map(), timeZone: "Asia/Shanghai" },
    );
    const shRow2 = describeActivityRow(
      {
        conversation: { id: "c2", kind: "thread", name: null, target: "#general:2" },
        topic: "Earlier sync",
        unread: 0,
        unread_capped: false,
        mentioned: false,
        last_chat_at: msg1At,
        last_activity_at: msg1At,
      },
      { myHandle: "marlow", workingByConversationId: new Map(), timeZone: "Asia/Shanghai" },
    );
    expect(shRow1.timeLabel).toBe("01:15");
    expect(shRow2.timeLabel).toBe("23:30");

    const shGroups = groupActivityRowsByDay([shRow1, shRow2], now, "Asia/Shanghai");
    expect(shGroups.map((group) => ({ key: group.key, label: group.label, count: group.rows.length }))).toEqual([
      { key: "2026-12-10", label: "Today", count: 1 },
      { key: "2026-12-09", label: "Yesterday", count: 1 },
    ]);

    // Hover tooltip / full date-time + formatTime differ across zones
    const laFull = formatFullDateTime(msg2At, "America/Los_Angeles");
    const shFull = formatFullDateTime(msg2At, "Asia/Shanghai");
    expect(laFull).not.toBe(shFull);
    expect(laFull).toContain("9");
    expect(shFull).toContain("10");

    expect(formatTime(msg1At, now, "America/Los_Angeles")).not.toBe(formatTime(msg1At, now, "Asia/Shanghai"));
    expect(formatClockSeconds(msg2At, "America/Los_Angeles")).not.toBe(formatClockSeconds(msg2At, "Asia/Shanghai"));

    // Mobile compact sidebar & release info follow the chosen zone
    expect(formatCompactSidebarTime(msg1At, now, "America/Los_Angeles")).toBe("07:30");
    expect(formatCompactSidebarTime(msg1At, now, "Asia/Shanghai")).not.toBe("23:30"); // Dec 9 is yesterday in Shanghai

    const releaseInfo = { version: "0.1.0", commit: "abcdef1234567890", built_at: msg2At };
    expect(formatBuildSummary(releaseInfo, now, "America/Los_Angeles")).not.toBe(
      formatBuildSummary(releaseInfo, now, "Asia/Shanghai"),
    );
    expect(formatReleaseTip(releaseInfo, false, now, "America/Los_Angeles")).not.toBe(
      formatReleaseTip(releaseInfo, false, now, "Asia/Shanghai"),
    );
    expect(formatBuiltTimestamp(msg2At, now, "America/Los_Angeles").full).not.toBe(
      formatBuiltTimestamp(msg2At, now, "Asia/Shanghai").full,
    );
  });
});

describe("the date in the narrow column of a message's time", () => {
  const at = "2026-09-28T02:00:00Z";

  it("has a short month where it fits, and numbers where a language has it longer", () => {
    expect(columnDate(at, "UTC", "en-US")).toBe("Sep 28");
    expect(columnDate(at, "UTC", "zh-CN")).toBe("9月28日");
    expect(columnDate(at, "UTC", "pt-BR")).toBe("28/09");
    expect(columnDate(at, "UTC", "hu-HU")).toBe("9. 28.");
  });

  it("is the day in the chosen time zone, either way", () => {
    expect(columnDate(at, "America/Los_Angeles", "en-US")).toBe("Sep 27");
    expect(columnDate(at, "America/Los_Angeles", "pt-BR")).toBe("27/09");
  });
});

describe("DST transition Yesterday boundaries", () => {
  it("labels the previous calendar day Yesterday across spring-forward (23h day)", () => {
    // America/Los_Angeles springs forward on 2026-03-08 (23-hour day).
    const now = new Date("2026-03-09T08:30:00.000Z"); // 2026-03-09 01:30 PDT
    expect(formatDayDivider("2026-03-09T07:15:00.000Z", now, "America/Los_Angeles")).toBe("Today"); // 00:15 PDT
    expect(formatDayDivider("2026-03-08T08:30:00.000Z", now, "America/Los_Angeles")).toBe("Yesterday"); // 00:30 PST (24h before now)
    expect(formatDayDivider("2026-03-08T10:30:00.000Z", now, "America/Los_Angeles")).toBe("Yesterday"); // 03:30 PDT (22h before now)
    expect(formatDayDivider("2026-03-07T18:00:00.000Z", now, "America/Los_Angeles")).not.toBe("Yesterday");
  });

  it("labels the previous calendar day Yesterday across fall-back (25h day)", () => {
    // America/Los_Angeles falls back on 2026-11-01 (25-hour day).
    const now = new Date("2026-11-02T09:30:00.000Z"); // 2026-11-02 01:30 PST
    expect(formatDayDivider("2026-11-02T08:15:00.000Z", now, "America/Los_Angeles")).toBe("Today"); // 00:15 PST
    expect(formatDayDivider("2026-11-01T07:30:00.000Z", now, "America/Los_Angeles")).toBe("Yesterday"); // 00:30 PDT (26h before now)
    expect(formatDayDivider("2026-11-01T10:30:00.000Z", now, "America/Los_Angeles")).toBe("Yesterday"); // 02:30 PST (23h before now)
    expect(formatDayDivider("2026-10-31T20:00:00.000Z", now, "America/Los_Angeles")).not.toBe("Yesterday");
  });
});

describe("extreme UTC+14 time zone (Pacific/Kiritimati)", () => {
  afterEach(() => {
    displayTimeZoneStore.setPreference(null);
  });

  it("converts UTC timestamps to Kiritimati calendar days while keeping server YYYY-MM-DD usage keys unshifted", () => {
    displayTimeZoneStore.setPreference("Pacific/Kiritimati");

    // 2026-12-09 11:00 UTC is already 2026-12-10 01:00 in Pacific/Kiritimati (UTC+14).
    expect(calendarDayKey("2026-12-09T11:00:00.000Z")).toBe("2026-12-10");
    expect(formatHourMinute("2026-12-09T11:00:00.000Z")).toBe("01:00");
    expect(sameCalendarDay(new Date("2026-12-09T11:00:00.000Z"), new Date("2026-12-10T09:00:00.000Z"))).toBe(true);

    // Server-bucketed YYYY-MM-DD usage keys must render as that exact date, never shifted to Dec 10.
    expect(formatShortUsageDate("2026-12-09")).toBe("Dec 9");
    expect(formatFullUsageDate("2026-12-09")).toBe("Wed, Dec 9, 2026");
  });
});

it("keeps the date on older messages when the display zone crosses midnight", () => {
  const at = "2026-06-15T15:30:00Z";
  const now = new Date("2026-06-15T17:00:00Z");
  expect(formatMessageTime(at, now, "America/Los_Angeles")).toBe("08:30");
  const june15 = formatCompactSidebarTime(at, now, "Asia/Shanghai");
  expect(formatMessageTime(at, now, "Asia/Shanghai")).toBe(`${june15} · 23:30`);
  // The UTC date is still June 14 for this second message, but both messages belong to June 15 in Shanghai.
  expect(formatMessageTime("2026-06-14T16:05:00Z", now, "Asia/Shanghai")).toBe(`${june15} · 00:05`);
  expect(formatMessageTime("invalid", now, "Asia/Shanghai")).toBe("invalid");
});
