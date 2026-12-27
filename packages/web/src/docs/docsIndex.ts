/**
 * Pure filtering, search, sorting, pinned grouping, and keyboard step helpers
 * for the `Docs` index (`#/docs`).
 *
 * The index's list comes from `GET /api/docs` without `status`, so it holds archived Docs too, and these helpers
 * split active from archived themselves (docs/DESIGN.md §4.3 item 4). Folders are normalized with
 * `normalizeDocFolder`, as the server does.
 */

import { docNumberOf, normalizeDocFolder, type ConversationDto, type DocDto, type DocStatus, type InboxEntry } from "@pier/shared/protocol";

import { marksMention } from "../messages/inboxSummary.ts";
import { commentHref } from "./docsForMe.ts";
import type { DocsStatusTab } from "../routes.ts";
import { channelBareName } from "../sidebar.ts";

export type DocIndexStatusFilter = DocsStatusTab;

export const DOC_INDEX_SORTS = ["updated", "newest"] as const;
export type DocIndexSort = (typeof DOC_INDEX_SORTS)[number];

/** `"all"`, `"everyone"` (`doc.home === null`), or `"home:<conversation.id>"` keyed by immutable channel ID. */
export type DocIndexHomeFilter = "all" | "everyone" | `home:${string}`;

export const docHomeFilterKey = (home: Pick<ConversationDto, "id">): DocIndexHomeFilter => `home:${home.id}`;

/**
 * Which folder `#/docs` shows: `undefined` for every Doc, `null` for Docs with no folder ("Unfiled"),
 * or a stored folder such as `pier`, which also takes in `pier/release` but not `pierx`.
 */
export type DocFolderSelection = string | null | undefined;

export interface DocIndexFilter {
  readonly status: DocIndexStatusFilter;
  readonly folder?: DocFolderSelection;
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
    filter.folder !== undefined ||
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
  /** Where its row opens it: at the first unread comment for the reader, else at its top (T-2172). */
  readonly href: string;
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
  /**
   * The Home the filter names, as seen in an earlier list: it stays a choice when this list has none of its
   * Docs (they came from a folder query that no longer applies), rather than the filter falling back to all.
   */
  readonly keptHome?: ConversationDto | undefined;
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

/** True when a Doc's folder is the selected one or under it; `null` selects Docs with no folder. */
export function matchesDocFolder(folder: string | null | undefined, selection: DocFolderSelection): boolean {
  if (selection === undefined) return true;
  const own = folder ?? null;
  if (selection === null) return own === null;
  return own !== null && (own === selection || own.startsWith(`${selection}/`));
}

export interface DocFolderNode {
  /** The whole folder, such as `pier/release`. */
  readonly path: string;
  /** Its last part, such as `release`. */
  readonly name: string;
  /** Docs in it and in the folders under it. */
  readonly count: number;
  readonly children: readonly DocFolderNode[];
}

export interface DocFolderTree {
  /** Docs the tree counts: those of the chosen Home and status. */
  readonly total: number;
  /** Of those, the Docs with no folder. */
  readonly unfiled: number;
  readonly nodes: readonly DocFolderNode[];
}

interface MutableFolderNode {
  readonly path: string;
  readonly name: string;
  count: number;
  readonly children: Map<string, MutableFolderNode>;
}

function freezeFolderNodes(nodes: Map<string, MutableFolderNode>): readonly DocFolderNode[] {
  return [...nodes.values()]
    .toSorted((left, right) => left.name.localeCompare(right.name))
    .map((node) => ({ path: node.path, name: node.name, count: node.count, children: freezeFolderNodes(node.children) }));
}

/**
 * The folders of the Docs a Home and a status show, each counting the Docs in it and under it. A folder
 * exists only while a Doc is in it, so one that holds only archived Docs, or only Docs of another Home,
 * is not there. Search and Unread narrow the list, not the tree.
 */
export function buildDocFolderTree(
  docs: readonly DocDto[],
  { home, status }: { readonly home: DocIndexHomeFilter; readonly status: DocIndexStatusFilter },
): DocFolderTree {
  const roots = new Map<string, MutableFolderNode>();
  let total = 0;
  let unfiled = 0;
  for (const doc of docs) {
    if (!matchesDocHomeFilter(doc.home, home) || !matchesDocStatusFilter(doc.status, status)) continue;
    total += 1;
    const folder = doc.folder ?? null;
    if (folder === null) {
      unfiled += 1;
      continue;
    }
    let level = roots;
    let path = "";
    for (const name of folder.split("/")) {
      path = path === "" ? name : `${path}/${name}`;
      let node = level.get(name);
      if (node === undefined) {
        node = { path, name, count: 0, children: new Map() };
        level.set(name, node);
      }
      node.count += 1;
      level = node.children;
    }
  }
  return { total, unfiled, nodes: freezeFolderNodes(roots) };
}

/** True when the tree has the folder (so it holds a Doc in this view). */
export function docFolderTreeHas(tree: DocFolderTree, folder: string): boolean {
  let level = tree.nodes;
  let path = "";
  for (const name of folder.split("/")) {
    path = path === "" ? name : `${path}/${name}`;
    const node = level.find((candidate) => candidate.path === path);
    if (node === undefined) return false;
    level = node.children;
  }
  return true;
}

/** A tree with at most this many folders in all starts with every folder open: the whole of it fits beside the list. */
export const DOC_FOLDER_TREE_OPEN_LIMIT = 12;

function folderPaths(nodes: readonly DocFolderNode[], into: string[] = []): string[] {
  for (const node of nodes) {
    into.push(node.path);
    folderPaths(node.children, into);
  }
  return into;
}

/**
 * The folders of the tree that show open: those the reader opened, and the selected folder and those above it
 * unless the reader closed them. `turned` holds the reader's own choices, open (true) or closed (false), so
 * selecting a folder never closes one the reader opened. Given a `tree` of few folders, every folder with
 * folders under it starts open too, so where each Doc lives shows at once.
 */
export function openDocFolders(
  turned: ReadonlyMap<string, boolean>,
  selection: DocFolderSelection,
  tree?: DocFolderTree,
): ReadonlySet<string> {
  const open = new Set<string>();
  if (tree !== undefined) {
    const paths = folderPaths(tree.nodes);
    if (paths.length <= DOC_FOLDER_TREE_OPEN_LIMIT) for (const path of paths) if (turned.get(path) !== false) open.add(path);
  }
  for (const [path, isOpen] of turned) if (isOpen) open.add(path);
  if (typeof selection === "string") {
    for (const crumb of docFolderCrumbs(selection)) if (turned.get(crumb.path) !== false) open.add(crumb.path);
  }
  return open;
}

export interface DocFolderOption {
  readonly path: string;
  readonly name: string;
  readonly depth: number;
  readonly count: number;
}

/** The tree as one list in path order, for a picker that cannot nest. */
export function flattenDocFolderTree(tree: DocFolderTree): readonly DocFolderOption[] {
  const out: DocFolderOption[] = [];
  const walk = (nodes: readonly DocFolderNode[], depth: number): void => {
    for (const node of nodes) {
      out.push({ path: node.path, name: node.name, depth, count: node.count });
      walk(node.children, depth + 1);
    }
  };
  walk(tree.nodes, 0);
  return out;
}

/** Each folder a Doc is in, and each folder above one, sorted: what a folder field suggests. */
export function knownDocFolders(docs: readonly Pick<DocDto, "folder">[]): readonly string[] {
  const folders = new Set<string>();
  for (const doc of docs) {
    const folder = doc.folder ?? null;
    if (folder === null) continue;
    let path = "";
    for (const name of folder.split("/")) {
      path = path === "" ? name : `${path}/${name}`;
      folders.add(path);
    }
  }
  return [...folders].toSorted((left, right) => left.localeCompare(right));
}

export interface DocFolderCrumb {
  readonly name: string;
  readonly path: string;
}

/** `pier/release` as `pier` (→ `pier`) and `release` (→ `pier/release`). */
export function docFolderCrumbs(folder: string): readonly DocFolderCrumb[] {
  const crumbs: DocFolderCrumb[] = [];
  let path = "";
  for (const name of folder.split("/")) {
    path = path === "" ? name : `${path}/${name}`;
    crumbs.push({ name, path });
  }
  return crumbs;
}

export type DocFolderInputCheck =
  | {
      readonly ok: true;
      /** What is stored: null for no folder. */
      readonly folder: string | null;
      /** Said when it is stored otherwise than typed, such as `Pier/ Release/` as `pier/release`. */
      readonly savedAs: string | undefined;
    }
  | { readonly ok: false; readonly reason: string };

/** What a typed folder is stored as, or why it is refused, before it is sent. */
export function checkDocFolderInput(text: string): DocFolderInputCheck {
  const normalized = normalizeDocFolder(text);
  if ("refused" in normalized) return { ok: false, reason: normalized.refused };
  const folder = normalized.folder;
  return { ok: true, folder, savedAs: folder !== null && folder !== text.trim() ? folder : undefined };
}

/**
 * The Docs `#/docs` arranges: the workspace's list, with the Docs a folder query found put in by id (it
 * reaches Docs older than the newest 200, so a Doc's folder breadcrumb finds it there). The folder
 * query's copy wins, being the one asked for last.
 */
export function mergeDocLists(base: readonly DocDto[], extra: readonly DocDto[] | undefined): readonly DocDto[] {
  if (extra === undefined || extra.length === 0) return base;
  const byId = new Map(base.map((doc) => [doc.id, doc]));
  for (const doc of extra) byId.set(doc.id, doc);
  return [...byId.values()];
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
  const needsMe = inboxEntry !== undefined && marksMention(inboxEntry, true);
  const hasUnread = unreadCount > 0 || needsMe;
  return {
    doc,
    href: commentHref(doc.ref, needsMe ? inboxEntry.doc?.for_me?.number : undefined),
    pinned,
    pinnedAt: pinned ? doc.pinned_at! : null,
    unread:
      unreadCount > 0
        ? {
            count: unreadCount,
            capped: inboxEntry?.unread_capped === true,
            mentioned: needsMe,
          }
        : undefined,
    needsMe,
    hasUnread,
    hasDraft: draftRefs?.has(refUpper) === true,
    homeLabel: doc.home === null ? "Everyone" : channelBareName(doc.home),
    isPrivateHome: doc.home?.kind === "private",
  };
}

function collectHomeOptions(
  docs: readonly DocDto[],
  selectedHome: DocIndexHomeFilter,
  keptHome: ConversationDto | undefined,
): readonly DocHomeOption[] {
  let hasEveryone = selectedHome === "everyone";
  const byId = new Map<string, { readonly id: string; readonly label: string; readonly sortName: string }>();

  const homes: { readonly home: ConversationDto | null }[] =
    keptHome !== undefined && selectedHome === docHomeFilterKey(keptHome) ? [...docs, { home: keptHome }] : [...docs];
  for (const doc of homes) {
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
  keptHome,
}: ArrangeDocsIndexInput): ArrangedDocsIndex {
  const homeOptions = collectHomeOptions(docs, filter.home, keptHome);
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
    if (!matchesDocFolder(doc.folder, filter.folder)) continue;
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

/** Concise count summary placed beside the `Docs` heading; empty when only the status tab narrows the list. */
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
  // The status tabs already count their Docs: the header speaks only when something else narrows the list.
  if (totalDocs === 0 || !hasNarrowingDocIndexFilter({ ...filter, status: DEFAULT_DOC_INDEX_FILTER.status })) return "";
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
  /** `all_folders` leaves the folder and keeps the other filters, such as the Home. */
  readonly action: "show_archived" | "reset" | "all_folders";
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
  if (filter.folder !== undefined) {
    // The folder may have gone from the tree (its last Doc moved, another Home or status chosen): the way out is here.
    const where = filter.folder === null ? "with no folder" : `in ${filter.folder}`;
    const what = filter.unreadOnly ? `unread ${filter.status}` : filter.status;
    return {
      message: query === "" ? `No ${what} Docs ${where}.` : `No ${what} Docs ${where} match “${query}”.`,
      action: "all_folders",
      actionLabel: "All Docs",
    };
  }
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
