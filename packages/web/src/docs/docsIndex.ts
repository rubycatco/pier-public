/**
 * Pure filtering, search, sorting, pinned grouping, and keyboard step helpers
 * for the `Docs` index (`#/docs`).
 */

import { docNumberOf, type ConversationDto, type DocDto, type DocStatus, type InboxEntry } from "@pier/shared/protocol";

import { channelBareName } from "../sidebar.ts";

export const DOC_INDEX_STATUS_FILTERS = ["active", "working", "settled", "archived"] as const;
export type DocIndexStatusFilter = (typeof DOC_INDEX_STATUS_FILTERS)[number];

export const DOC_INDEX_SORTS = ["updated", "newest"] as const;
export type DocIndexSort = (typeof DOC_INDEX_SORTS)[number];

/** `"all"`, `"everyone"` (`doc.home === null`), or `"home:<conversation.id>"` keyed by immutable channel ID. */
export type DocIndexHomeFilter = "all" | "everyone" | `home:${string}`;

export const docHomeFilterKey = (home: Pick<ConversationDto, "id">): DocIndexHomeFilter => `home:${home.id}`;

export interface DocIndexFilter {
  readonly status: DocIndexStatusFilter;
  readonly sort: DocIndexSort;
  readonly home: DocIndexHomeFilter;
  readonly unreadOnly: boolean;
  readonly query: string;
}

export const DEFAULT_DOC_INDEX_FILTER: DocIndexFilter = {
  status: "active",
  sort: "updated",
  home: "all",
  unreadOnly: false,
  query: "",
};

/** True when any filter criterion narrows which Docs are shown (excluding `sort`). */
export function hasNarrowingDocIndexFilter(filter: DocIndexFilter): boolean {
  return (
    filter.status !== DEFAULT_DOC_INDEX_FILTER.status ||
    filter.home !== DEFAULT_DOC_INDEX_FILTER.home ||
    filter.unreadOnly !== DEFAULT_DOC_INDEX_FILTER.unreadOnly ||
    filter.query.trim() !== ""
  );
}

export interface DocRowUnread {
  readonly count: number;
  readonly capped: boolean;
  readonly mentioned: boolean;
}

export interface DocIndexRowView {
  readonly doc: DocDto;
  readonly pinned: boolean;
  readonly pinnedAt: string | null;
  readonly unread: DocRowUnread | undefined;
  readonly needsMe: boolean;
  readonly hasUnread: boolean;
  readonly hasDraft: boolean;
  readonly homeLabel: string;
  readonly isPrivateHome: boolean;
}

export interface DocIndexCounts {
  readonly active: number;
  readonly working: number;
  readonly settled: number;
  readonly archived: number;
  /** Unread or actionable Docs within the current `(query, home, status)` slice. */
  readonly unreadInStatus: number;
  /** Unread archived Docs within the current `(query, home)` slice. */
  readonly unreadArchived: number;
  /** Total archived Docs across the workspace before search/channel narrowing. */
  readonly totalArchived: number;
}

export interface DocHomeOption {
  readonly value: DocIndexHomeFilter;
  readonly label: string;
}

export interface ArrangeDocsIndexInput {
  readonly docs: readonly DocDto[];
  readonly inboxByRef: ReadonlyMap<string, InboxEntry>;
  /** Uppercase `D-n` refs with an unsaved local body edit draft. */
  readonly draftRefs?: ReadonlySet<string> | undefined;
  readonly filter: DocIndexFilter;
}

export interface ArrangedDocsIndex {
  readonly counts: DocIndexCounts;
  readonly homeOptions: readonly DocHomeOption[];
  readonly pinnedRows: readonly DocIndexRowView[];
  readonly mainRows: readonly DocIndexRowView[];
  /** Ordered `D-n` references as rendered top-to-bottom (`pinnedRows` followed by `mainRows`). */
  readonly visibleRefs: readonly string[];
  readonly totalVisible: number;
}

const isPinnedTimestamp = (value: string | null | undefined): value is string =>
  typeof value === "string" && value !== "";

export function matchesDocStatusFilter(status: DocStatus, filter: DocIndexStatusFilter): boolean {
  if (filter === "active") return status === "working" || status === "settled";
  return status === filter;
}

export function matchesDocHomeFilter(home: ConversationDto | null, filter: DocIndexHomeFilter): boolean {
  if (filter === "all") return true;
  if (filter === "everyone") return home === null;
  return home !== null && docHomeFilterKey(home) === filter;
}

export function matchesDocQuery(doc: DocDto, rawQuery: string): boolean {
  const trimmed = rawQuery.trim().toLowerCase();
  if (trimmed === "") return true;
  const tokens = trimmed.split(/\s+/).filter((token) => token !== "");
  if (tokens.length === 0) return true;
  const num = docNumberOf(doc.ref);
  const homeText =
    doc.home === null
      ? "everyone"
      : `${doc.home.target} ${channelBareName(doc.home)}`;
  const haystack = `${doc.ref} ${num ?? ""} ${doc.title} ${homeText} @${doc.created_by} ${doc.status}`.toLowerCase();
  return tokens.every((token) => haystack.includes(token));
}

function compareDocsForSort(left: DocDto, right: DocDto, sort: DocIndexSort): number {
  if (sort === "updated") {
    const leftAt = Date.parse(left.updated_at);
    const rightAt = Date.parse(right.updated_at);
    if (Number.isFinite(leftAt) && Number.isFinite(rightAt) && rightAt !== leftAt) {
      return rightAt - leftAt;
    }
  }
  return (docNumberOf(right.ref) ?? 0) - (docNumberOf(left.ref) ?? 0);
}

function comparePinnedRows(left: DocIndexRowView, right: DocIndexRowView): number {
  if (left.pinnedAt !== null && right.pinnedAt !== null) {
    const diff = Date.parse(left.pinnedAt) - Date.parse(right.pinnedAt);
    if (Number.isFinite(diff) && diff !== 0) return diff;
  }
  return (docNumberOf(left.doc.ref) ?? 0) - (docNumberOf(right.doc.ref) ?? 0);
}

function toRowView(
  doc: DocDto,
  inboxEntry: InboxEntry | undefined,
  draftRefs: ReadonlySet<string> | undefined,
): DocIndexRowView {
  const refUpper = doc.ref.toUpperCase();
  const pinned = doc.status !== "archived" && isPinnedTimestamp(doc.pinned_at);
  const unreadCount = inboxEntry?.unread ?? 0;
  const mentioned = inboxEntry?.mentioned === true;
  const needsMe = inboxEntry?.doc?.needs_me === true || mentioned;
  const hasUnread = unreadCount > 0 || needsMe;
  return {
    doc,
    pinned,
    pinnedAt: pinned ? doc.pinned_at! : null,
    unread:
      unreadCount > 0
        ? {
            count: unreadCount,
            capped: inboxEntry?.unread_capped === true,
            mentioned,
          }
        : undefined,
    needsMe,
    hasUnread,
    hasDraft: draftRefs?.has(refUpper) === true,
    homeLabel: doc.home === null ? "Everyone" : channelBareName(doc.home),
    isPrivateHome: doc.home?.kind === "private",
  };
}

function collectHomeOptions(docs: readonly DocDto[], selectedHome: DocIndexHomeFilter): readonly DocHomeOption[] {
  let hasEveryone = selectedHome === "everyone";
  const byId = new Map<string, { readonly id: string; readonly label: string; readonly sortName: string }>();

  for (const doc of docs) {
    if (doc.home === null) {
      hasEveryone = true;
      continue;
    }
    if (!byId.has(doc.home.id)) {
      const bare = channelBareName(doc.home);
      const isArchived = doc.home.archived_at != null;
      const label =
        doc.home.kind === "dm"
          ? doc.home.target
          : doc.home.kind === "private"
            ? isArchived
              ? `#${bare} (private, archived)`
              : `#${bare} (private)`
            : isArchived
              ? `#${bare} (archived)`
              : `#${bare}`;
      byId.set(doc.home.id, {
        id: doc.home.id,
        label,
        sortName: bare.toLowerCase(),
      });
    }
  }

  if (byId.size === 0 && selectedHome === "all") return [];

  const options: DocHomeOption[] = [{ value: "all", label: "All channels" }];
  if (hasEveryone) {
    options.push({ value: "everyone", label: "Everyone" });
  }
  const sortedChannels = [...byId.values()].toSorted((a, b) => a.sortName.localeCompare(b.sortName));
  for (const channel of sortedChannels) {
    options.push({ value: `home:${channel.id}`, label: channel.label });
  }
  return options;
}

/** Filters, counts, groups, and sorts visible Docs for `#/docs`. */
export function arrangeDocsIndex({
  docs,
  inboxByRef,
  draftRefs,
  filter,
}: ArrangeDocsIndexInput): ArrangedDocsIndex {
  const homeOptions = collectHomeOptions(docs, filter.home);
  const validHome =
    filter.home === "all" || homeOptions.some((option) => option.value === filter.home)
      ? filter.home
      : "all";

  let working = 0;
  let settled = 0;
  let archived = 0;
  let totalArchived = 0;
  let unreadInStatus = 0;
  let unreadArchived = 0;

  const matchingRows: DocIndexRowView[] = [];

  for (const doc of docs) {
    if (doc.status === "archived") totalArchived += 1;
    if (!matchesDocHomeFilter(doc.home, validHome)) continue;
    if (!matchesDocQuery(doc, filter.query)) continue;

    const row = toRowView(doc, inboxByRef.get(doc.ref) ?? inboxByRef.get(doc.ref.toUpperCase()), draftRefs);
    if (doc.status === "working") working += 1;
    else if (doc.status === "settled") settled += 1;
    else if (doc.status === "archived") {
      archived += 1;
      if (row.hasUnread) unreadArchived += 1;
    }

    if (!matchesDocStatusFilter(doc.status, filter.status)) continue;
    if (row.hasUnread) unreadInStatus += 1;
    if (filter.unreadOnly && !row.hasUnread) continue;

    matchingRows.push(row);
  }

  const pinnedRows = matchingRows.filter((row) => row.pinned).toSorted(comparePinnedRows);
  const mainRows = matchingRows
    .filter((row) => !row.pinned)
    .toSorted((left, right) => compareDocsForSort(left.doc, right.doc, filter.sort));

  const visibleRefs = [...pinnedRows, ...mainRows].map((row) => row.doc.ref);

  return {
    counts: {
      active: working + settled,
      working,
      settled,
      archived,
      unreadInStatus,
      unreadArchived,
      totalArchived,
    },
    homeOptions,
    pinnedRows,
    mainRows,
    visibleRefs,
    totalVisible: visibleRefs.length,
  };
}

/** Concise count summary placed beside the `Docs` heading. */
export function describeDocsIndexSummary({
  totalDocs,
  counts,
  totalVisible,
  filter,
}: {
  readonly totalDocs: number;
  readonly counts: DocIndexCounts;
  readonly totalVisible: number;
  readonly filter: DocIndexFilter;
}): string {
  if (totalDocs === 0) return "";
  if (!hasNarrowingDocIndexFilter(filter)) {
    return `${counts.active} active`;
  }
  const pool =
    filter.status === "active"
      ? counts.active
      : filter.status === "working"
        ? counts.working
        : filter.status === "settled"
          ? counts.settled
          : counts.archived;
  if (filter.unreadOnly && totalVisible !== pool) {
    return `${totalVisible} of ${pool}`;
  }
  return `${totalVisible} ${totalVisible === 1 ? "Doc" : "Docs"}`;
}

export interface EmptyDocsFilterNotice {
  readonly message: string;
  readonly action: "show_archived" | "reset";
  readonly actionLabel: string;
}

/** Explains why no Docs match the active filter/search and names the quickest recovery action. */
export function describeEmptyDocsFilter({
  filter,
  counts,
  serverHasUnreadDocs = false,
}: {
  readonly filter: DocIndexFilter;
  readonly counts: DocIndexCounts;
  readonly serverHasUnreadDocs?: boolean | undefined;
}): EmptyDocsFilterNotice {
  const query = filter.query.trim();
  if (query !== "") {
    if (filter.status === "active" && counts.archived > 0) {
      return {
        message: `No active Docs match “${query}” (${counts.archived} archived ${counts.archived === 1 ? "Doc matches" : "Docs match"}).`,
        action: "show_archived",
        actionLabel: "Search archived Docs",
      };
    }
    return {
      message: `No Docs match “${query}”.`,
      action: "reset",
      actionLabel: "Clear filters",
    };
  }
  if (filter.unreadOnly) {
    if (filter.status === "active" && counts.unreadArchived > 0) {
      return {
        message: `No unread active Docs (${counts.unreadArchived} archived ${counts.unreadArchived === 1 ? "Doc has" : "Docs have"} unread activity).`,
        action: "show_archived",
        actionLabel: "Show archived Docs",
      };
    }
    if (serverHasUnreadDocs) {
      return {
        message: "No unread Docs match this filter.",
        action: "reset",
        actionLabel: "Show all active Docs",
      };
    }
    return {
      message: "All caught up — no unread Docs in this view.",
      action: "reset",
      actionLabel: "Show all active Docs",
    };
  }
  if (filter.status === "active" && filter.home === "all" && counts.totalArchived > 0) {
    return {
      message: `No active Docs right now. ${counts.totalArchived} archived ${counts.totalArchived === 1 ? "Doc is" : "Docs are"} kept for the record.`,
      action: "show_archived",
      actionLabel: "Show archived Docs",
    };
  }
  if (filter.status === "archived") {
    return {
      message: "No archived Docs.",
      action: "reset",
      actionLabel: "Show active Docs",
    };
  }
  return {
    message: `No ${filter.status} Docs match this filter.`,
    action: "reset",
    actionLabel: "Show active Docs",
  };
}

/** Maps vertical list navigation keys (`j` / `k` / `ArrowDown` / `ArrowUp`) to a row step delta. */
export function docStepForKey(key: string): 1 | -1 | undefined {
  if (key === "ArrowDown" || key === "j" || key === "J") return 1;
  if (key === "ArrowUp" || key === "k" || key === "K") return -1;
  return undefined;
}

/**
 * Returns the next `D-n` reference to focus when stepping `delta` (`1` down, `-1` up)
 * through `refs`, clamping at the first and last visible rows.
 */
export function stepDocRef(
  refs: readonly string[],
  currentRef: string | undefined,
  delta: 1 | -1,
): string | undefined {
  if (refs.length === 0) return undefined;
  if (currentRef === undefined) {
    return delta === 1 ? refs[0] : refs[refs.length - 1];
  }
  const index = refs.indexOf(currentRef);
  if (index === -1) {
    return delta === 1 ? refs[0] : refs[refs.length - 1];
  }
  const nextIndex = Math.max(0, Math.min(refs.length - 1, index + delta));
  return refs[nextIndex];
}
