/**
 * Exhaustive checks for the sidebar badge functions in `inboxSummary.ts` (T-326).
 *
 * The inputs these functions read are few and finite once every count is reduced to a handful of
 * representative values, so this file enumerates all of them instead of hand-picking scenarios.
 * Each output is compared with a reference written from the documented contract (T-112, T-43) rather
 * than from the implementation, and a second group of assertions states the one property that must
 * never break whatever the reference says: an item waiting on the person, or an unread followed
 * thread, is never shown as nothing.
 *
 * Scope: these functions consume `needs_me` and unread counts that the server computed. Whether the
 * server counted a mention or an approval correctly is not covered here.
 */
import { describe, expect, it } from "vitest";

import type {
  ConversationKind,
  InboxEntry,
  InboxGroupSummary,
  InboxResponse,
  InboxThreadsSummary,
} from "@pier/shared/protocol";

import {
  hasActivityAttention,
  sidebarActionIndicator,
  sidebarActivityIndicator,
  titleAttentionCount,
  type SidebarActionIndicator,
  type SidebarActionOptions,
} from "./inboxSummary.ts";

const CAP = 99;

// --- The input domain ---

/**
 * Counts as the server can send them: the protocol caps a count at 99 and sets the `*_capped` flag
 * only when there are more, so a capped count is always 99. 99 without the flag and 99 with it are
 * both kept because they sit on either side of the `99+` display.
 */
const REACHABLE_COUNTS: readonly { readonly count: number; readonly capped: boolean }[] = [
  { count: 0, capped: false },
  { count: 1, capped: false },
  { count: 50, capped: false },
  { count: CAP, capped: false },
  { count: CAP, capped: true },
];

/** Counts no server sends (the flag set below 99), used only for the robustness observations. */
const UNREACHABLE_COUNTS: readonly { readonly count: number; readonly capped: boolean }[] = [
  { count: 0, capped: true },
  { count: 1, capped: true },
  { count: 50, capped: true },
];

function groupSummaries(
  counts: readonly { readonly count: number; readonly capped: boolean }[],
): readonly InboxGroupSummary[] {
  const result: InboxGroupSummary[] = [];
  for (const { count, capped } of counts) {
    for (const has_unread of [false, true]) {
      result.push({ needs_me: count, needs_me_capped: capped, has_unread });
    }
  }
  return result;
}

function threadSummaries(
  counts: readonly { readonly count: number; readonly capped: boolean }[],
): readonly InboxThreadsSummary[] {
  const result: InboxThreadsSummary[] = [];
  for (const { count, capped } of counts) {
    // A mention is an unread message, so `mentioned` needs something unread.
    for (const mentioned of count > 0 || capped ? [false, true] : [false]) {
      result.push({ unread: count, unread_capped: capped, mentioned });
    }
  }
  return result;
}

const GROUPS: readonly (InboxGroupSummary | undefined)[] = [undefined, ...groupSummaries(REACHABLE_COUNTS)];
const THREADS: readonly (InboxThreadsSummary | undefined)[] = [undefined, ...threadSummaries(REACHABLE_COUNTS)];

let entryNumber = 0;
function entry(kind: ConversationKind, target: string, unread: number, extra: Partial<InboxEntry> = {}): InboxEntry {
  entryNumber += 1;
  return {
    conversation: {
      id: `00000000-0000-4000-8000-${entryNumber.toString().padStart(12, "0")}`,
      kind,
      name: kind === "channel" || kind === "private" ? target.slice(1) : null,
      target,
    },
    unread,
    unread_capped: false,
    mentioned: false,
    last_chat_at: "2026-12-11T09:00:00.000Z",
    ...extra,
  };
}

/**
 * The thread entries on a page. Two entries catch a sum that degrades to "first" or "last"; 60 + 45
 * passes 99 without any entry being capped; the read entry is how `include_read=true` lists a thread.
 */
const THREAD_ENTRY_SETS: readonly (readonly InboxEntry[])[] = [
  [],
  [entry("thread", "#dev:1", 0)],
  [entry("thread", "#dev:1", 1)],
  [entry("thread", "#dev:1", 3), entry("thread", "#dev:2", 5, { mentioned: true })],
  [entry("thread", "#dev:1", 60), entry("thread", "#dev:2", 45)],
  [entry("thread", "#dev:1", CAP, { unread_capped: true })],
];

const OPTIONAL_ENTRIES: readonly InboxEntry[] = [
  entry("channel", "#dev", 4),
  entry("private", "#sec", 2),
  entry("dm", "@pick", 1, { mentioned: true }),
  entry("task", "T-40", 7, { mentioned: true }),
  entry("doc", "D-2", 6),
];

const ENTRY_SETS: readonly (readonly InboxEntry[])[] = (() => {
  const result: (readonly InboxEntry[])[] = [];
  for (const threadEntries of THREAD_ENTRY_SETS) {
    for (let mask = 0; mask < 1 << OPTIONAL_ENTRIES.length; mask += 1) {
      result.push([...OPTIONAL_ENTRIES.filter((_, index) => (mask & (1 << index)) !== 0), ...threadEntries]);
    }
  }
  return result;
})();

function buildInbox(
  entries: readonly InboxEntry[],
  board: InboxGroupSummary | undefined,
  docs: InboxGroupSummary | undefined,
  threads: InboxThreadsSummary | undefined,
): InboxResponse {
  return {
    entries,
    ...(board === undefined ? {} : { board }),
    ...(docs === undefined ? {} : { docs }),
    ...(threads === undefined ? {} : { threads }),
  };
}

/**
 * The server gained `board` and `docs` together, and `threads` later, so a real response is one of
 * three shapes. The other combinations of absent summaries never existed and are left out.
 */
type Generation = "entries-only" | "board-docs" | "board-docs-threads";

function* everyInbox(): Generator<{ readonly inbox: InboxResponse; readonly generation: Generation }> {
  for (const entries of ENTRY_SETS) {
    yield { inbox: buildInbox(entries, undefined, undefined, undefined), generation: "entries-only" };
    for (const board of GROUPS) {
      if (board === undefined) continue;
      for (const docs of GROUPS) {
        if (docs === undefined) continue;
        for (const threads of THREADS) {
          yield {
            inbox: buildInbox(entries, board, docs, threads),
            generation: threads === undefined ? "board-docs" : "board-docs-threads",
          };
        }
      }
    }
  }
}

const OPTION_VALUES: readonly (boolean | undefined)[] = [undefined, false, true];
const EVERY_OPTIONS: readonly (SidebarActionOptions | undefined)[] = [
  undefined,
  ...OPTION_VALUES.flatMap((open) =>
    OPTION_VALUES.map(
      (showPassiveDot): SidebarActionOptions => ({
        ...(open === undefined ? {} : { open }),
        ...(showPassiveDot === undefined ? {} : { showPassiveDot }),
      }),
    ),
  ),
];

// --- The reference, written from the contract ---

const NONE: SidebarActionIndicator = { kind: "none" };

/** `Board` and `Docs` rows: the count of items waiting on the person, else an opted-in dot while closed. */
function referenceAction(
  summary: InboxGroupSummary | undefined,
  options: SidebarActionOptions | undefined,
): SidebarActionIndicator {
  if (summary === undefined) return NONE;
  if (summary.needs_me >= 1) return { kind: "count", count: summary.needs_me, capped: summary.needs_me_capped };
  const dotWanted = options?.showPassiveDot === true;
  const pageOpen = options?.open === true;
  return dotWanted && !pageOpen && summary.has_unread ? { kind: "dot" } : NONE;
}

/** Unread messages in followed threads: the server's summary when it sends one, else this page's entries. */
function referenceThreadUnread(inbox: InboxResponse): { readonly unread: number; readonly capped: boolean } {
  if (inbox.threads !== undefined) return { unread: inbox.threads.unread, capped: inbox.threads.unread_capped };
  const threadEntries = inbox.entries.filter((item) => item.conversation.kind === "thread");
  return {
    unread: threadEntries.map((item) => item.unread).reduce((left, right) => left + right, 0),
    capped: threadEntries.some((item) => item.unread_capped),
  };
}

/** T-112: thread unreads + Tasks waiting on me + Docs waiting on me, hidden at zero, `99+` past 99. */
function referenceActivity(inbox: InboxResponse): SidebarActionIndicator {
  const threads = referenceThreadUnread(inbox);
  const parts = [
    threads,
    { unread: inbox.board?.needs_me ?? 0, capped: inbox.board?.needs_me_capped ?? false },
    { unread: inbox.docs?.needs_me ?? 0, capped: inbox.docs?.needs_me_capped ?? false },
  ];
  const total = parts.map((part) => part.unread).reduce((left, right) => left + right, 0);
  const more = parts.some((part) => part.capped) || total > CAP;
  if (more) return { kind: "count", count: CAP, capped: true };
  return total === 0 ? NONE : { kind: "count", count: total, capped: false };
}

/** A `Board` or `Docs` summary with something waiting on the person or something unread. */
function groupWants(group: InboxGroupSummary | undefined): boolean {
  return group !== undefined && (group.needs_me >= 1 || group.needs_me_capped || group.has_unread);
}

/** Anything waiting on the person, or anything unread, in followed threads, Tasks or Docs. */
function referenceAttention(inbox: InboxResponse, generation: Generation): boolean {
  const threads = referenceThreadUnread(inbox);
  const threadUnread = threads.unread >= 1 || threads.capped;
  if (generation === "entries-only") {
    // The historical contract, before the server sent summaries: any unread thread, Task or Doc entry.
    return inbox.entries.some(
      (item) => item.unread >= 1 && ["thread", "task", "doc"].includes(item.conversation.kind),
    );
  }
  return threadUnread || groupWants(inbox.board) || groupWants(inbox.docs);
}

/** The page title: unread chat (channels, direct messages, threads) plus items waiting on me, uncapped. */
function referenceTitle(inbox: InboxResponse): number {
  let chat = 0;
  for (const item of inbox.entries) {
    const kind = item.conversation.kind;
    if (kind === "channel" || kind === "private" || kind === "dm") chat += item.unread;
  }
  return chat + referenceThreadUnread(inbox).unread + (inbox.board?.needs_me ?? 0) + (inbox.docs?.needs_me ?? 0);
}

function threadsWith(unread: number, unread_capped = false): InboxThreadsSummary {
  return { unread, unread_capped, mentioned: false };
}

/** The summaries a newer server would send for a world in which this page's entries are everything. */
function sameFactsWithSummaries(entries: readonly InboxEntry[]): {
  readonly board: InboxGroupSummary;
  readonly docs: InboxGroupSummary;
  readonly threads: InboxThreadsSummary | undefined;
} {
  const unreadOf = (kind: ConversationKind): boolean =>
    entries.some((item) => item.conversation.kind === kind && item.unread >= 1);
  const threadEntries = entries.filter((item) => item.conversation.kind === "thread");
  const sum = threadEntries.map((item) => item.unread).reduce((left, right) => left + right, 0);
  const capped = threadEntries.some((item) => item.unread_capped);
  return {
    // An entry alone does not say that the item waits on the person, so `needs_me` stays 0.
    board: { needs_me: 0, needs_me_capped: false, has_unread: unreadOf("task") },
    docs: { needs_me: 0, needs_me_capped: false, has_unread: unreadOf("doc") },
    // Past 99 the summary would say `99+` where the entries say 105: not the same fact, so no summary.
    threads:
      sum > CAP
        ? undefined
        : { unread: sum, unread_capped: capped, mentioned: threadEntries.some((item) => item.mentioned) },
  };
}

// --- The tests ---

describe("sidebarActionIndicator over every summary and option", () => {
  it("matches the reference on all 110 reachable inputs", () => {
    let checked = 0;
    for (const summary of GROUPS) {
      for (const options of EVERY_OPTIONS) {
        const actual = options === undefined ? sidebarActionIndicator(summary) : sidebarActionIndicator(summary, options);
        expect(actual, JSON.stringify({ summary, options })).toEqual(referenceAction(summary, options));
        checked += 1;
      }
    }
    expect(checked).toBe(110);
  });

  it("never hides items waiting on the person, whatever the page and dot options", () => {
    for (const summary of groupSummaries(REACHABLE_COUNTS)) {
      if (summary.needs_me === 0) continue;
      for (const options of EVERY_OPTIONS) {
        expect(sidebarActionIndicator(summary, options), JSON.stringify({ summary, options })).toEqual({
          kind: "count",
          count: summary.needs_me,
          capped: summary.needs_me_capped,
        });
      }
    }
  });

  it("gives the same result when the options are left out as when they hold their defaults", () => {
    for (const summary of GROUPS) {
      const explicit = sidebarActionIndicator(summary, { open: false, showPassiveDot: false });
      expect(sidebarActionIndicator(summary)).toEqual(explicit);
      expect(sidebarActionIndicator(summary, {})).toEqual(explicit);
      expect(sidebarActionIndicator(summary, { open: false })).toEqual(explicit);
      expect(sidebarActionIndicator(summary, { showPassiveDot: false })).toEqual(explicit);
      // Without the dot opted in, an open page changes nothing either.
      expect(sidebarActionIndicator(summary, { open: true })).toEqual(explicit);
    }
  });
});

describe("the Activity badge, attention flag and title count over every inbox response", () => {
  it("match the reference on all 192,192 reachable responses", () => {
    let checked = 0;
    const differences: string[] = [];
    const note = (name: string, inbox: InboxResponse, actual: unknown, expected: unknown): void => {
      if (differences.length < 5) differences.push(`${name}: ${JSON.stringify({ inbox, actual, expected })}`);
    };
    for (const { inbox, generation } of everyInbox()) {
      checked += 1;
      const activity = sidebarActivityIndicator(inbox);
      const expectedActivity = referenceActivity(inbox);
      if (JSON.stringify(activity) !== JSON.stringify(expectedActivity)) {
        note("sidebarActivityIndicator", inbox, activity, expectedActivity);
      }
      const title = titleAttentionCount(inbox);
      if (title !== referenceTitle(inbox)) note("titleAttentionCount", inbox, title, referenceTitle(inbox));
      const attention = hasActivityAttention(inbox);
      const expectedAttention = referenceAttention(inbox, generation);
      if (attention !== expectedAttention) note("hasActivityAttention", inbox, attention, expectedAttention);
    }
    expect(differences).toEqual([]);
    // 192 entry sets x (1 entries-only + 10 `board` x 10 `docs` x 10 `threads`, absent or one of 9).
    expect(checked).toBe(ENTRY_SETS.length * (1 + 10 * 10 * THREADS.length));
    expect(checked).toBe(192_192);
  });

  it("show nothing for a missing response", () => {
    expect(sidebarActivityIndicator(undefined)).toEqual(NONE);
    expect(hasActivityAttention(undefined)).toBe(false);
    expect(titleAttentionCount(undefined)).toBe(0);
  });

  it("never drop an item waiting on the person or an unread followed thread", () => {
    let waiting = 0;
    const missed: string[] = [];
    for (const { inbox } of everyInbox()) {
      const boardWaits = (inbox.board?.needs_me ?? 0) >= 1;
      const docsWaits = (inbox.docs?.needs_me ?? 0) >= 1;
      const threads = referenceThreadUnread(inbox);
      const threadUnread = threads.unread >= 1;
      const activity = sidebarActivityIndicator(inbox);
      const attention = hasActivityAttention(inbox);

      // Each row answers for its own group: `Board` follows `board.needs_me`, `Docs` follows `docs.needs_me`.
      for (const [waits, group] of [
        [boardWaits, inbox.board],
        [docsWaits, inbox.docs],
      ] as const) {
        const row = sidebarActionIndicator(group, { open: true });
        if (waits !== (row.kind === "count")) missed.push(`row: ${JSON.stringify({ group, row })}`);
      }

      if (boardWaits || docsWaits || threadUnread) {
        waiting += 1;
        const lit = activity.kind === "count" && activity.count >= 1;
        if (!lit) missed.push(`Activity badge: ${JSON.stringify(inbox)}`);
        if (titleAttentionCount(inbox) < 1) missed.push(`title: ${JSON.stringify(inbox)}`);
        if (!attention) missed.push(`attention: ${JSON.stringify(inbox)}`);
      }
      // Whenever the `Activity` row shows a number, a phone must land on `Activity` too.
      if (activity.kind === "count" && !attention) missed.push(`badge without attention: ${JSON.stringify(inbox)}`);
      // Unread channel and direct messages reach the title even though `Activity` leaves them out.
      const chatUnread = inbox.entries.some(
        (item) => item.unread >= 1 && ["channel", "private", "dm"].includes(item.conversation.kind),
      );
      if (chatUnread && titleAttentionCount(inbox) < 1) missed.push(`title chat: ${JSON.stringify(inbox)}`);
      if (missed.length > 5) break;
    }
    expect(missed).toEqual([]);
    expect(waiting).toBeGreaterThan(100_000);
  });

  it("keep both sides of the 99+ boundary apart", () => {
    const quiet: InboxGroupSummary = { needs_me: 0, needs_me_capped: false, has_unread: false };
    expect(sidebarActivityIndicator(buildInbox([], quiet, quiet, threadsWith(CAP)))).toEqual({ kind: "count", count: 99, capped: false });
    expect(sidebarActivityIndicator(buildInbox([], quiet, quiet, threadsWith(CAP, true)))).toEqual({ kind: "count", count: 99, capped: true });
    expect(
      sidebarActivityIndicator(buildInbox([], { ...quiet, needs_me: 1 }, quiet, threadsWith(CAP))),
    ).toEqual({ kind: "count", count: 99, capped: true });
    expect(
      sidebarActivityIndicator(buildInbox([], { ...quiet, needs_me: 49 }, { ...quiet, needs_me: 50 }, threadsWith(0))),
    ).toEqual({ kind: "count", count: 99, capped: false });
    // The title has no display cap of its own.
    expect(titleAttentionCount(buildInbox([], { ...quiet, needs_me: 50 }, { ...quiet, needs_me: 50 }, threadsWith(50)))).toBe(150);
  });
});

describe("responses from older servers", () => {
  it("follow the historical contract when no summary is present", () => {
    for (const entries of ENTRY_SETS) {
      const inbox = buildInbox(entries, undefined, undefined, undefined);
      const unread = (kinds: readonly ConversationKind[]): number =>
        entries
          .filter((item) => kinds.includes(item.conversation.kind))
          .map((item) => item.unread)
          .reduce((left, right) => left + right, 0);
      const threadUnread = unread(["thread"]);
      const threadCapped = entries.some((item) => item.conversation.kind === "thread" && item.unread_capped);
      const activity = sidebarActivityIndicator(inbox);
      if (threadUnread === 0) expect(activity).toEqual(NONE);
      else if (threadUnread > CAP || threadCapped) expect(activity).toEqual({ kind: "count", count: CAP, capped: true });
      else expect(activity).toEqual({ kind: "count", count: threadUnread, capped: false });
      expect(hasActivityAttention(inbox)).toBe(unread(["thread", "task", "doc"]) >= 1);
      expect(titleAttentionCount(inbox)).toBe(unread(["channel", "private", "dm", "thread"]));
    }
  });

  it("give the same results once the newer summaries state the same facts", () => {
    let compared = 0;
    for (const entries of ENTRY_SETS) {
      const { board, docs, threads } = sameFactsWithSummaries(entries);
      const oldest = buildInbox(entries, undefined, undefined, undefined);
      const middle = buildInbox(entries, board, docs, undefined);
      const label = JSON.stringify(entries.map((item) => `${item.conversation.target}=${item.unread.toString()}`));
      const steps: InboxResponse[] = [middle];
      if (threads !== undefined) steps.push(buildInbox(entries, board, docs, threads));
      for (const newer of steps) {
        expect(sidebarActivityIndicator(newer), label).toEqual(sidebarActivityIndicator(oldest));
        expect(titleAttentionCount(newer), label).toBe(titleAttentionCount(oldest));
        expect(hasActivityAttention(newer), label).toBe(hasActivityAttention(oldest));
        compared += 1;
      }
    }
    // Every entry set against the middle generation, and all but the 32 sets past 99 against the newest.
    expect(compared).toBe(ENTRY_SETS.length * 2 - 32);
  });

  it("read thread unread from the page when `board` and `docs` are present but `threads` is not (T-327)", () => {
    const quiet: InboxGroupSummary = { needs_me: 0, needs_me_capped: false, has_unread: false };
    const unreadThread = [entry("thread", "#general:4", 1)];
    const middle = buildInbox(unreadThread, quiet, quiet, undefined);
    expect(sidebarActivityIndicator(middle)).toEqual({ kind: "count", count: 1, capped: false });
    expect(hasActivityAttention(middle)).toBe(true);
    // A `threads` summary that says zero wins over the page's entries.
    expect(hasActivityAttention(buildInbox(unreadThread, quiet, quiet, threadsWith(0)))).toBe(false);
  });
});

describe("counts no server sends: the capped flag below 99", () => {
  it("still light the Activity badge and the attention flag", () => {
    const quiet: InboxGroupSummary = { needs_me: 0, needs_me_capped: false, has_unread: false };
    for (const odd of groupSummaries(UNREACHABLE_COUNTS)) {
      for (const inbox of [buildInbox([], odd, quiet, undefined), buildInbox([], quiet, odd, undefined)]) {
        expect(sidebarActivityIndicator(inbox)).toEqual({ kind: "count", count: CAP, capped: true });
        expect(hasActivityAttention(inbox)).toBe(true);
      }
    }
    for (const odd of threadSummaries(UNREACHABLE_COUNTS)) {
      const inbox = buildInbox([], quiet, quiet, odd);
      expect(sidebarActivityIndicator(inbox)).toEqual({ kind: "count", count: CAP, capped: true });
      expect(hasActivityAttention(inbox)).toBe(true);
    }
  });
});
