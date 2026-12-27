/**
 * Single source of truth for browser display time zone storage, time zone lookup,
 * and every calendar-day or clock formatter in the web app.
 *
 * The chosen time zone is display-only and stored in browser `localStorage`
 * (`null` means follow the browser's own time zone). Server storage, API payloads,
 * CLI, and agents stay in UTC.
 */

export const DISPLAY_TIME_ZONE_STORAGE_KEY = "pier.displayTimeZone";

export type TimeZoneStorage = Pick<Storage, "getItem" | "setItem" | "removeItem">;

type StorageListener = (event: { readonly key: string | null }) => void;
/** What is used of the window, if there is one: `tests/` reads this module too, without the browser's types. */
const browser = globalThis as {
  readonly window?: {
    addEventListener?(type: "storage", listener: StorageListener): void;
    removeEventListener?(type: "storage", listener: StorageListener): void;
  };
};

const MAX_TIME_ZONE_LENGTH = 100;
const MAX_CACHED_FORMATTERS = 256;
const MS_PER_DAY = 86_400_000;

/** Curated zones pinned near the top of the picker (right after Browser default). */
export const COMMON_TIME_ZONES: readonly string[] = [
  "UTC",
  "America/Los_Angeles",
  "America/Denver",
  "America/Chicago",
  "America/New_York",
  "America/Toronto",
  "America/Sao_Paulo",
  "Europe/London",
  "Europe/Paris",
  "Europe/Berlin",
  "Asia/Dubai",
  "Asia/Kolkata",
  "Asia/Bangkok",
  "Asia/Singapore",
  "Asia/Shanghai",
  "Asia/Hong_Kong",
  "Asia/Taipei",
  "Asia/Seoul",
  "Asia/Tokyo",
  "Australia/Sydney",
  "Pacific/Auckland",
];

const FORMATTERS = new Map<string, Intl.DateTimeFormat>();

function cachedDateTimeFormat(
  locale: string | undefined,
  options: Intl.DateTimeFormatOptions,
): Intl.DateTimeFormat {
  const key = JSON.stringify([locale ?? null, options]);
  const existing = FORMATTERS.get(key);
  if (existing !== undefined) return existing;
  const created = new Intl.DateTimeFormat(locale, options);
  if (FORMATTERS.size >= MAX_CACHED_FORMATTERS) {
    FORMATTERS.clear();
  }
  FORMATTERS.set(key, created);
  return created;
}

/** Validates an IANA time zone name and returns its canonical spelling, or `null` when invalid. */
export function normalizeTimeZone(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (trimmed === "" || trimmed.length > MAX_TIME_ZONE_LENGTH) return null;
  try {
    return cachedDateTimeFormat("en-US", { timeZone: trimmed }).resolvedOptions().timeZone;
  } catch {
    return null;
  }
}

/**
 * How long a detected time zone holds. Asking the browser is slow, and every time shown on the page asks: that took a
 * quarter of drawing a channel. A traveller's device may change it while the page stays open.
 */
const DETECTED_HOLDS_MS = 60_000;
let detected: { readonly zone: string; readonly at: number } | undefined;

/** The browser's local IANA time zone, or `UTC` if unavailable. */
export function detectBrowserTimeZone(): string {
  const now = Date.now();
  if (detected === undefined || Math.abs(now - detected.at) >= DETECTED_HOLDS_MS) detected = { zone: askBrowserTimeZone(), at: now };
  return detected.zone;
}

function askBrowserTimeZone(): string {
  try {
    const resolved = Intl.DateTimeFormat().resolvedOptions().timeZone?.trim();
    if (resolved !== undefined && resolved !== "") {
      const normalized = normalizeTimeZone(resolved);
      if (normalized !== null) return normalized;
    }
  } catch {
    // Fall through to UTC when Intl is unavailable.
  }
  return "UTC";
}

function defaultStorage(): TimeZoneStorage | undefined {
  try {
    return typeof localStorage === "undefined" ? undefined : localStorage;
  } catch {
    return undefined;
  }
}

export function loadDisplayTimeZonePreference(
  storage: TimeZoneStorage | undefined = defaultStorage(),
): string | null {
  if (storage === undefined) return null;
  try {
    return normalizeTimeZone(storage.getItem(DISPLAY_TIME_ZONE_STORAGE_KEY));
  } catch {
    return null;
  }
}

export function saveDisplayTimeZonePreference(
  preference: string | null,
  storage: TimeZoneStorage | undefined = defaultStorage(),
): string | null {
  const normalized = preference === null ? null : normalizeTimeZone(preference);
  if (preference !== null && normalized === null) return null;
  if (storage !== undefined) {
    try {
      if (normalized === null) {
        storage.removeItem(DISPLAY_TIME_ZONE_STORAGE_KEY);
      } else {
        storage.setItem(DISPLAY_TIME_ZONE_STORAGE_KEY, normalized);
      }
    } catch {
      // Private browsing or quota exhaustion still keeps the in-memory choice for this tab.
    }
  }
  return normalized;
}

export interface DisplayTimeZoneStore {
  /** `null` when following the browser's own time zone; otherwise a canonical IANA name. */
  getPreference(): string | null;
  /** The effective IANA time zone used for formatting (`getPreference() ?? detectBrowserTimeZone()`). */
  getEffective(): string;
  setPreference(next: string | null): void;
  reloadFromStorage(): void;
  subscribe(listener: () => void): () => void;
}

/**
 * Store keeping the display time zone preference synchronized across components and
 * browser tabs (via `StorageEvent`) while persisting changes to `localStorage`.
 */
export function createDisplayTimeZoneStore(options: {
  readonly storage?: TimeZoneStorage | undefined;
  readonly detectBrowser?: (() => string) | undefined;
  readonly listenWindowStorage?: boolean | undefined;
} = {}): DisplayTimeZoneStore {
  const storage = "storage" in options ? options.storage : defaultStorage();
  const detectBrowser = options.detectBrowser ?? detectBrowserTimeZone;
  const listenWindowStorage = options.listenWindowStorage ?? false;

  let preference = loadDisplayTimeZonePreference(storage);
  const listeners = new Set<() => void>();

  const notify = (): void => {
    for (const listener of listeners) listener();
  };

  const reloadFromStorage = (): void => {
    const next = loadDisplayTimeZonePreference(storage);
    if (next === preference) return;
    preference = next;
    notify();
  };

  const onStorage: StorageListener = (event) => {
    if (event.key !== null && event.key !== DISPLAY_TIME_ZONE_STORAGE_KEY) return;
    reloadFromStorage();
  };

  return {
    getPreference: () => preference,
    getEffective: () => preference ?? detectBrowser(),
    setPreference(next) {
      if (next !== null) {
        const normalized = normalizeTimeZone(next);
        if (normalized === null) return;
        saveDisplayTimeZonePreference(normalized, storage);
        if (normalized === preference) return;
        preference = normalized;
        notify();
        return;
      }
      saveDisplayTimeZonePreference(null, storage);
      if (preference === null) return;
      preference = null;
      notify();
    },
    reloadFromStorage,
    subscribe(listener) {
      const wasEmpty = listeners.size === 0;
      listeners.add(listener);
      if (wasEmpty && listenWindowStorage) browser.window?.addEventListener?.("storage", onStorage);
      return () => {
        listeners.delete(listener);
        if (listeners.size === 0 && listenWindowStorage) browser.window?.removeEventListener?.("storage", onStorage);
      };
    },
  };
}

export const displayTimeZoneStore = createDisplayTimeZoneStore({ listenWindowStorage: true });

export const getDisplayTimeZonePreference = (): string | null => displayTimeZoneStore.getPreference();
export const getEffectiveDisplayTimeZone = (): string => displayTimeZoneStore.getEffective();
export const setDisplayTimeZonePreference = (next: string | null): void => displayTimeZoneStore.setPreference(next);
export const subscribeDisplayTimeZone = (listener: () => void): (() => void) =>
  displayTimeZoneStore.subscribe(listener);

export interface TimeZoneOption {
  /** `null` selects Browser default; otherwise a canonical IANA time zone name. */
  readonly value: string | null;
  readonly label: string;
  readonly searchText: string;
}

function supportedIanaTimeZones(): readonly string[] {
  const intlWithSupported = Intl as typeof Intl & {
    supportedValuesOf?: (key: "timeZone") => string[];
  };
  if (typeof intlWithSupported.supportedValuesOf === "function") {
    try {
      return intlWithSupported.supportedValuesOf("timeZone");
    } catch {
      // Fall through to curated list.
    }
  }
  return COMMON_TIME_ZONES;
}

function buildSearchText(terms: Iterable<string>): string {
  const parts: string[] = [];
  for (const term of terms) {
    if (term === "") continue;
    parts.push(term, term.replaceAll("_", " "), term.replaceAll("/", " ").replaceAll("_", " "));
  }
  return parts.join(" ").toLowerCase();
}

/**
 * Builds the selectable time zone list: `Browser default (<detected>)`, `UTC`,
 * common zones, and every other IANA zone reported by the browser runtime.
 */
export function listTimeZoneOptions(
  browserTimeZone: string = detectBrowserTimeZone(),
  extraZones: readonly string[] = supportedIanaTimeZones(),
): readonly TimeZoneOption[] {
  const browserAliases = new Set<string>(["Browser default", "system", "auto", browserTimeZone]);
  const normalizedBrowser = normalizeTimeZone(browserTimeZone);
  if (normalizedBrowser !== null) browserAliases.add(normalizedBrowser);

  const byNormalized = new Map<
    string,
    { readonly value: string; readonly label: string; readonly aliases: Set<string> }
  >();

  const addZone = (raw: string): void => {
    const trimmed = raw.trim();
    const normalized = normalizeTimeZone(trimmed);
    if (normalized === null) return;
    const existing = byNormalized.get(normalized);
    if (existing !== undefined) {
      existing.aliases.add(trimmed);
      return;
    }
    const aliases = new Set<string>([trimmed, normalized]);
    if (normalized === "UTC") {
      aliases.add("Coordinated Universal Time");
      aliases.add("GMT");
    }
    byNormalized.set(normalized, {
      value: normalized,
      label: trimmed,
      aliases,
    });
  };

  for (const zone of COMMON_TIME_ZONES) addZone(zone);

  const remaining = [...extraZones].toSorted((one, other) => one.localeCompare(other));
  for (const zone of remaining) addZone(zone);

  const options: TimeZoneOption[] = [
    {
      value: null,
      label: `Browser default (${browserTimeZone})`,
      searchText: buildSearchText(browserAliases),
    },
  ];
  for (const entry of byNormalized.values()) {
    options.push({
      value: entry.value,
      label: entry.label,
      searchText: buildSearchText(entry.aliases),
    });
  }

  return options;
}

/** Filters time zone options by whitespace-separated city or IANA name tokens. */
export function filterTimeZoneOptions(
  options: readonly TimeZoneOption[],
  query: string,
): readonly TimeZoneOption[] {
  const tokens = query
    .trim()
    .toLowerCase()
    .replaceAll("_", " ")
    .split(/\s+/)
    .filter((token) => token !== "");
  if (tokens.length === 0) return options;
  return options.filter((option) => tokens.every((token) => option.searchText.includes(token)));
}

function resolveTimeZone(timeZone: string | undefined): string {
  if (timeZone !== undefined) {
    const normalized = normalizeTimeZone(timeZone);
    if (normalized !== null) return normalized;
  }
  return getEffectiveDisplayTimeZone();
}

export interface CalendarDateParts {
  readonly year: number;
  readonly month: number;
  readonly day: number;
}

/** Extracts the calendar `(year, month, day)` of `date` in `timeZone`. */
export function calendarDateParts(date: Date, timeZone?: string): CalendarDateParts {
  const tz = resolveTimeZone(timeZone);
  const parts = cachedDateTimeFormat("en-US", {
    timeZone: tz,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(date);

  let year = 1970;
  let month = 1;
  let day = 1;
  for (const part of parts) {
    if (part.type === "year") year = Number(part.value);
    else if (part.type === "month") month = Number(part.value);
    else if (part.type === "day") day = Number(part.value);
  }
  return { year, month, day };
}

function calendarDayNumber(parts: CalendarDateParts): number {
  return Math.floor(Date.UTC(parts.year, parts.month - 1, parts.day) / MS_PER_DAY);
}

/** True when two `Date` values fall on the same calendar year, month, and day in `timeZone`. */
export function sameCalendarDay(one: Date, other: Date, timeZone?: string): boolean {
  if (Number.isNaN(one.getTime()) || Number.isNaN(other.getTime())) return false;
  const tz = resolveTimeZone(timeZone);
  const a = calendarDateParts(one, tz);
  const b = calendarDateParts(other, tz);
  return a.year === b.year && a.month === b.month && a.day === b.day;
}

/** Calendar day key (`YYYY-MM-DD`) in `timeZone`, or `null` when absent or invalid. */
export function calendarDayKey(iso: string | null | undefined, timeZone?: string): string | null {
  if (iso === null || iso === undefined || iso === "") return null;
  const parsed = new Date(iso);
  if (Number.isNaN(parsed.getTime())) return null;
  const parts = calendarDateParts(parsed, timeZone);
  const year = String(parts.year).padStart(4, "0");
  const month = String(parts.month).padStart(2, "0");
  const day = String(parts.day).padStart(2, "0");
  return `${year}-${month}-${day}`;
}

/** The time of day for today's timestamps; the date as well for older or future days. */
export function formatTime(iso: string, now: Date = new Date(), timeZone?: string): string {
  const at = new Date(iso);
  if (Number.isNaN(at.getTime())) return iso;
  const tz = resolveTimeZone(timeZone);
  return cachedDateTimeFormat(
    undefined,
    sameCalendarDay(at, now, tz)
      ? { timeZone: tz, hour: "2-digit", minute: "2-digit" }
      : { timeZone: tz, month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" },
  ).format(at);
}

/** The first message of an older day can appear without a day divider, including a thread root. */
export function formatMessageTime(iso: string, now: Date = new Date(), timeZone?: string): string {
  const { date, clock } = messageTimeParts(iso, now, timeZone);
  return date === undefined ? clock : `${date} · ${clock}`;
}

/** The two parts of `formatMessageTime`, for a place that sets them apart. No date for today. */
export function messageTimeParts(iso: string, now: Date = new Date(), timeZone?: string): { readonly date?: string; readonly clock: string } {
  const at = new Date(iso);
  if (Number.isNaN(at.getTime())) return { clock: iso };
  const clock = formatHourMinute(iso, timeZone);
  if (sameCalendarDay(at, now, timeZone)) return { clock };
  const date = cachedDateTimeFormat(undefined, { timeZone: resolveTimeZone(timeZone), month: "short", day: "numeric" });
  return { date: date.format(at), clock };
}

/** Estimate the space a short date takes beside an activity. CJK characters are wider. */
const DATE_COLUMN = { px: 44, letter: 6, wideLetter: 10 };

/** The date of `messageTimeParts` for a narrow column: `Dec 21`, or in numbers in a language whose short month is too long for it. */
export function columnDate(iso: string, timeZone?: string, locale?: string): string {
  const at = new Date(iso);
  const write = (month: "short" | "numeric") => cachedDateTimeFormat(locale, { timeZone: resolveTimeZone(timeZone), month, day: "numeric" }).format(at);
  const short = write("short");
  const px = [...short].reduce((sum, letter) => sum + (letter > "\u2e80" ? DATE_COLUMN.wideLetter : DATE_COLUMN.letter), 0);
  return px <= DATE_COLUMN.px ? short : write("numeric");
}

/** Deterministic 24-hour `HH:mm` timestamp in `timeZone` for compact gutters and activity rows. */
export function formatHourMinute(iso: string, timeZone?: string): string {
  const at = new Date(iso);
  if (Number.isNaN(at.getTime())) return iso;
  const tz = resolveTimeZone(timeZone);
  const parts = cachedDateTimeFormat("en-GB", {
    timeZone: tz,
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).formatToParts(at);

  let hour = "00";
  let minute = "00";
  for (const part of parts) {
    if (part.type === "hour") hour = part.value === "24" ? "00" : part.value.padStart(2, "0");
    else if (part.type === "minute") minute = part.value.padStart(2, "0");
  }
  return `${hour}:${minute}`;
}

/** Second-precision clock (`HH:MM:SS`) in `timeZone` for Run transcript entries. */
export function formatClockSeconds(iso: string, timeZone?: string): string {
  const at = new Date(iso);
  if (Number.isNaN(at.getTime())) return iso;
  const tz = resolveTimeZone(timeZone);
  return cachedDateTimeFormat(undefined, {
    timeZone: tz,
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  }).format(at);
}

/** Full date, time with seconds, and short time zone label in `timeZone` (for hover tooltips). */
export function formatFullDateTime(iso: string, timeZone?: string): string {
  const at = new Date(iso);
  if (Number.isNaN(at.getTime())) return iso;
  const tz = resolveTimeZone(timeZone);
  return cachedDateTimeFormat(undefined, {
    timeZone: tz,
    year: "numeric",
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    timeZoneName: "short",
  }).format(at);
}

/** Formats a cross-day timeline divider label (`Today`, `Yesterday`, `Dec 5`, or `Dec 5, 2025`). */
export function formatDayDivider(iso: string, now: Date = new Date(), timeZone?: string): string {
  const at = new Date(iso);
  if (Number.isNaN(at.getTime())) return iso;
  const tz = resolveTimeZone(timeZone);
  const atParts = calendarDateParts(at, tz);
  const nowParts = calendarDateParts(now, tz);
  const dayDiff = calendarDayNumber(nowParts) - calendarDayNumber(atParts);
  if (dayDiff === 0) return "Today";
  if (dayDiff === 1) return "Yesterday";
  return cachedDateTimeFormat(
    undefined,
    atParts.year === nowParts.year
      ? { timeZone: tz, month: "short", day: "numeric" }
      : { timeZone: tz, year: "numeric", month: "short", day: "numeric" },
  ).format(at);
}

/**
 * Formats a short single-token timestamp for compact mobile conversation rows:
 * `HH:mm` for today, `Dec 7` for earlier days in the same year, and `Dec 7, 25` for older years.
 */
export function formatCompactSidebarTime(
  iso: string | null | undefined,
  now: Date = new Date(),
  timeZone?: string,
): string | undefined {
  if (iso === null || iso === undefined || iso === "") return undefined;
  const parsed = new Date(iso);
  if (Number.isNaN(parsed.getTime())) return undefined;
  const tz = resolveTimeZone(timeZone);
  const parsedParts = calendarDateParts(parsed, tz);
  const nowParts = calendarDateParts(now, tz);
  if (
    parsedParts.year === nowParts.year &&
    parsedParts.month === nowParts.month &&
    parsedParts.day === nowParts.day
  ) {
    return formatHourMinute(iso, tz);
  }
  return cachedDateTimeFormat(
    undefined,
    parsedParts.year === nowParts.year
      ? { timeZone: tz, month: "short", day: "numeric" }
      : { timeZone: tz, month: "short", day: "numeric", year: "2-digit" },
  ).format(parsed);
}

/** Formats an ISO `built_at` timestamp into short (sidebar) and full (dialog/tooltip) strings. */
export function formatBuiltTimestamp(
  iso: string,
  now: Date = new Date(),
  timeZone?: string,
): { readonly short: string; readonly full: string } {
  const trimmed = iso.trim();
  const at = new Date(trimmed);
  if (Number.isNaN(at.getTime())) return { short: trimmed, full: trimmed };

  const tz = resolveTimeZone(timeZone);
  const atParts = calendarDateParts(at, tz);
  const nowParts = calendarDateParts(now, tz);
  const isSameDay =
    atParts.year === nowParts.year && atParts.month === nowParts.month && atParts.day === nowParts.day;

  const short = cachedDateTimeFormat(
    undefined,
    isSameDay
      ? { timeZone: tz, hour: "2-digit", minute: "2-digit" }
      : atParts.year === nowParts.year
        ? { timeZone: tz, month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" }
        : { timeZone: tz, year: "numeric", month: "short", day: "numeric" },
  ).format(at);
  const full = cachedDateTimeFormat(undefined, {
    timeZone: tz,
    year: "numeric",
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  }).format(at);
  return { short, full };
}

function parseDateKeyAsUtcNoon(dateKey: string): Date {
  const [y, m, d] = dateKey.split("-").map(Number);
  return new Date(Date.UTC(y ?? 1970, (m ?? 1) - 1, d ?? 1, 12, 0, 0));
}

/**
 * Short calendar date label (`Dec 8`) for a server-bucketed `YYYY-MM-DD` key.
 * Anchored to UTC noon so extreme time zones (e.g. `Pacific/Kiritimati`, UTC+14) never shift the day.
 */
export function formatDateKeyShort(dateKey: string): string {
  return cachedDateTimeFormat("en-US", {
    timeZone: "UTC",
    month: "short",
    day: "numeric",
  }).format(parseDateKeyAsUtcNoon(dateKey));
}

/** The `YYYY-MM-DD` key `days` later: counted on the calendar, so a day of 23 or 25 hours is one day. */
export function dateKeyPlus(dateKey: string, days: number): string {
  return new Date(parseDateKeyAsUtcNoon(dateKey).getTime() + days * MS_PER_DAY).toISOString().slice(0, 10);
}

/** Day of the week and date (`Fri, Dec 25`) for a `YYYY-MM-DD` key. */
export function formatDateKeyDay(dateKey: string): string {
  return cachedDateTimeFormat("en-US", { timeZone: "UTC", weekday: "short", month: "short", day: "numeric" }).format(parseDateKeyAsUtcNoon(dateKey));
}

/**
 * Full calendar date heading (`Tue, Dec 8, 2026`) for a server-bucketed `YYYY-MM-DD` key.
 * Anchored to UTC noon so extreme time zones (e.g. `Pacific/Kiritimati`, UTC+14) never shift the day.
 */
export function formatDateKeyFull(dateKey: string): string {
  return cachedDateTimeFormat("en-US", {
    timeZone: "UTC",
    weekday: "short",
    month: "short",
    day: "numeric",
    year: "numeric",
  }).format(parseDateKeyAsUtcNoon(dateKey));
}
