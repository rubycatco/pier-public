/**
 * What the ⌘K command palette lists and in which order (T-425). Pure: the palette component hands in what the page
 * already holds (channels, people and agents, the newest Tasks and Docs) and the places opened last on this device,
 * and renders what comes back.
 *
 * - With nothing typed: the places opened last, then the pages ("Go to"), then the actions.
 * - With a query: one ranked list. A full `T-n` or `D-n` opens that Task or Doc even when the page holds no list
 *   entry for it; a channel or person is offered only when they exist, so `#de` never ranks a made-up `#de` above
 *   `#dev`. The last entry always searches messages and Docs for the query.
 */

import { DOC_REF_PATTERN, TASK_REF_PATTERN, type ActorDto, type ChannelsResponse, type DocDto, type TaskDto } from "@pier/shared/protocol";

import { channelKey, dmKey, docKey, taskKey } from "./recentPlaces.ts";
import {
  ACTIVITY_HASH,
  BOARD_HASH,
  COMPUTERS_HASH,
  USAGE_HASH,
  RECAP_HASH,
  SCHEDULED_HASH,
  DECISIONS_HASH,
  THREADS_HASH,
  DOCS_HASH,
  hashForDoc,
  hashForSearch,
  hashForTarget,
  MANAGE_HASH,
  RUNS_HASH,
  SAVED_HASH,
  SETTINGS_HASH,
  SEARCH_HASH,
} from "./routes.ts";

export type PaletteActionId = "new-task" | "new-doc" | "mark-tasks-read" | "mark-docs-read" | "copy-link" | "shortcuts";

export type PaletteItemKind = "page" | "action" | "channel" | "dm" | "task" | "doc" | "search";

/** What choosing an entry does: open a place, or run one of the palette's actions. */
export type PaletteRun = { readonly go: string } | { readonly action: PaletteActionId };

export interface PaletteItem {
  /** Unique among the entries; for channels, people, Tasks and Docs also the key a recent visit is kept under. */
  readonly id: string;
  readonly kind: PaletteItemKind;
  readonly label: string;
  /** A quieter second part, such as a Task's ref and status or a person's display name. */
  readonly detail?: string | undefined;
  /** A private channel, drawn with a padlock. */
  readonly private?: true | undefined;
  /** The keys that do the same from anywhere, shown at the end of the row (`["G", "B"]`). */
  readonly keys?: readonly string[] | undefined;
  /** What a query is matched against, besides the label. */
  readonly terms: readonly string[];
  readonly run: PaletteRun;
}

export interface PaletteSection {
  /** Absent for the single ranked list a query gives. */
  readonly title?: string | undefined;
  readonly items: readonly PaletteItem[];
}

type ListedChannel = Pick<ChannelsResponse["channels"][number], "id" | "kind" | "name" | "target" | "archived_at" | "former_names">;

export interface PaletteSources {
  /** The signed-in actor, left out of the direct messages. */
  readonly meId: string;
  readonly showShortcuts: boolean;
  readonly channels: readonly ListedChannel[];
  readonly actors: readonly Pick<ActorDto, "id" | "handle" | "kind" | "display_name" | "archived_at">[];
  readonly tasks: readonly Pick<TaskDto, "ref" | "title" | "status">[];
  readonly docs: readonly Pick<DocDto, "ref" | "title" | "folder">[];
}

/** The most entries a query lists before the search entry. */
export const PALETTE_RESULT_LIMIT = 50;
/** The most recent places shown with nothing typed. */
export const PALETTE_RECENT_SHOWN = 8;

const PAGES: readonly PaletteItem[] = [
  page("threads", "Threads", THREADS_HASH, ["G", "T"], ["unread", "replies"]),
  page("decisions", "Decisions", DECISIONS_HASH, ["G", "Q"], ["queue", "pending", "waiting on you", "for me", "for you", "approvals"]),
  page("board", "Board", BOARD_HASH, ["G", "B"], ["tasks"]),
  page("docs", "Docs", DOCS_HASH, ["G", "D"], ["documents"]),
  page("saved", "Saved", SAVED_HASH, ["G", "S"], ["bookmarks"]),
  page("search", "Search", SEARCH_HASH, ["/"], ["find"]),
  page("runs", "Runs", RUNS_HASH, ["G", "R"], ["agents at work"]),
  page("activity", "Activity", ACTIVITY_HASH, ["G", "A"], ["inbox"]),
  page("scheduled", "Scheduled", SCHEDULED_HASH, undefined, ["wakes", "calendar", "repeating", "timers"]),
  page("computers", "Computers", COMPUTERS_HASH, undefined, ["pair", "runners", "account limits"]),
  page("usage", "Token usage", USAGE_HASH, undefined, ["tokens", "cost"]),
  page("recap", "Day recap", RECAP_HASH, undefined, ["yesterday", "today", "daily", "report", "timeline"]),
  page("manage", "Manage", MANAGE_HASH, undefined, ["agents", "channels", "github"]),
  page("settings", "Settings", SETTINGS_HASH, undefined, ["preferences", "time zone", "avatar", "notifications", "chime", "idle"]),
];

const ACTIONS: readonly PaletteItem[] = [
  action("new-task", "New Task", ["C"], ["create task", "add task"]),
  action("new-doc", "New Doc", undefined, ["create doc", "add doc", "document"]),
  action("mark-tasks-read", "Mark all Tasks read", undefined, ["clear unread"]),
  action("mark-docs-read", "Mark all Docs read", undefined, ["clear unread"]),
  action("copy-link", "Copy link to this page", undefined, ["url", "share"]),
  action("shortcuts", "Keyboard shortcuts", ["?"], ["help", "keys"]),
];

function page(id: string, label: string, hash: string, keys: readonly string[] | undefined, aliases: readonly string[]): PaletteItem {
  return { id: `page:${id}`, kind: "page", label, keys, terms: aliases, run: { go: hash } };
}

function action(id: PaletteActionId, label: string, keys: readonly string[] | undefined, aliases: readonly string[]): PaletteItem {
  return { id: `action:${id}`, kind: "action", label, keys, terms: aliases, run: { action: id } };
}

const bareName = (channel: ListedChannel): string =>
  channel.name !== null && channel.name !== "" ? channel.name : channel.target.replace(/^#/, "");

function channelItem(channel: ListedChannel): PaletteItem {
  const name = bareName(channel);
  const former = channel.former_names ?? [];
  return {
    id: channelKey(channel.id),
    kind: "channel",
    label: `#${name}`,
    ...(channel.kind === "private" ? { private: true as const, detail: "Private channel" } : {}),
    terms: [name, ...former, ...former.map((each) => `#${each}`)],
    run: { go: hashForTarget(channel.target) },
  };
}

function dmItem(actor: PaletteSources["actors"][number]): PaletteItem {
  const named = actor.display_name.trim() !== "" && actor.display_name !== actor.handle;
  return {
    id: dmKey(actor.id),
    kind: "dm",
    label: `@${actor.handle}`,
    detail: [named ? actor.display_name : undefined, actor.kind === "agent" ? "agent" : undefined].filter(Boolean).join(" · ") || undefined,
    terms: [actor.handle, ...(named ? [actor.display_name] : [])],
    run: { go: hashForTarget(`@${actor.handle}`) },
  };
}

function taskItem(task: Pick<TaskDto, "ref" | "title" | "status"> | { readonly ref: string }): PaletteItem {
  const ref = task.ref.toUpperCase();
  const title = "title" in task ? task.title : undefined;
  return {
    id: taskKey(ref),
    kind: "task",
    label: title ?? ref,
    detail: "status" in task ? `${ref} · ${task.status.replaceAll("_", " ")}` : title === undefined ? "Task" : ref,
    terms: [ref],
    run: { go: hashForTarget(ref) },
  };
}

function docItem(doc: Pick<DocDto, "ref" | "title" | "folder"> | { readonly ref: string }): PaletteItem {
  const ref = doc.ref.toUpperCase();
  const title = "title" in doc ? doc.title : undefined;
  const folder = "folder" in doc && doc.folder !== null && doc.folder !== undefined ? doc.folder : undefined;
  return {
    id: docKey(ref),
    kind: "doc",
    label: title ?? ref,
    detail: title === undefined ? "Doc" : folder === undefined ? ref : `${ref} · ${folder}`,
    terms: folder === undefined ? [ref] : [ref, folder],
    run: { go: hashForDoc(ref) },
  };
}

function searchItem(query: string): PaletteItem {
  return {
    id: "search",
    kind: "search",
    label: `Search messages and Docs for “${query}”`,
    terms: [],
    run: { go: hashForSearch({ q: query }) },
  };
}

/** Every entry the page's data gives: channels, direct messages, Tasks, Docs, then the pages and actions. */
export function paletteItems(sources: PaletteSources): readonly PaletteItem[] {
  const channels = sources.channels
    .filter((channel) => (channel.kind === "channel" || channel.kind === "private") && (channel.archived_at ?? null) === null)
    .map(channelItem);
  const dms = sources.actors
    .filter((actor) => actor.id !== sources.meId && (actor.archived_at ?? null) === null)
    .map(dmItem);
  const seenTasks = new Set<string>();
  const tasks = sources.tasks.filter((task) => {
    const ref = task.ref.toUpperCase();
    if (seenTasks.has(ref)) return false;
    seenTasks.add(ref);
    return true;
  });
  const actions = sources.showShortcuts ? ACTIONS : ACTIONS.filter((item) => item.id !== "action:shortcuts");
  return [...PAGES, ...actions, ...channels, ...dms, ...tasks.map(taskItem), ...sources.docs.map(docItem)];
}

/** Lower-cases and folds width and compatibility forms, so `ＴＡＳＫ` finds `task`. */
export const foldForMatch = (text: string): string => text.normalize("NFKC").toLowerCase();

const WORD_START = /[\s\-/#@_.:·]/;

/**
 * How well `query` (already folded) matches `text`: 0 the same, 1 its start, 2 the start of a word in it, 3 anywhere
 * in it, 4 its characters in order with others between (`gap` counts those). Undefined when it does not match.
 */
export function matchText(text: string, query: string): { readonly tier: number; readonly gap: number } | undefined {
  if (query === "") return undefined;
  const folded = foldForMatch(text);
  if (folded === query) return { tier: 0, gap: 0 };
  if (folded.startsWith(query)) return { tier: 1, gap: 0 };
  let at = folded.indexOf(query, 1);
  if (at !== -1) {
    for (; at !== -1; at = folded.indexOf(query, at + 1)) {
      if (WORD_START.test(folded.charAt(at - 1))) return { tier: 2, gap: 0 };
    }
    return { tier: 3, gap: 0 };
  }
  let from = 0;
  let gap = 0;
  for (const char of query) {
    const found = folded.indexOf(char, from);
    if (found === -1) return undefined;
    if (from > 0) gap += found - from;
    from = found + char.length;
  }
  return { tier: 4, gap };
}

function bestMatch(item: PaletteItem, query: string): { readonly tier: number; readonly gap: number } | undefined {
  let best: { readonly tier: number; readonly gap: number } | undefined;
  for (const term of [item.label, ...item.terms]) {
    const match = matchText(term, query);
    if (match !== undefined && (best === undefined || match.tier < best.tier || (match.tier === best.tier && match.gap < best.gap))) {
      best = match;
    }
  }
  return best;
}

const KIND_ORDER: Readonly<Record<PaletteItemKind, number>> = {
  page: 0,
  action: 1,
  channel: 2,
  dm: 3,
  task: 4,
  doc: 5,
  search: 6,
};

/**
 * Entries opened by their full reference: `T-n` and `D-n` (from the list when it holds them, else bare), and a thread
 * `#channel:12` under a channel the list holds. A channel on its own is never made up. A direct conversation has no
 * threads to open this way (T-669): one kept from before opens from its message.
 */
function directItems(query: string, byId: ReadonlyMap<string, PaletteItem>, items: readonly PaletteItem[]): PaletteItem[] {
  const trimmed = query.trim();
  if (TASK_REF_PATTERN.test(trimmed)) return [byId.get(taskKey(trimmed)) ?? taskItem({ ref: trimmed })];
  if (DOC_REF_PATTERN.test(trimmed)) return [byId.get(docKey(trimmed)) ?? docItem({ ref: trimmed })];
  const thread = /^#([^\s:#@]+):([1-9]\d{0,14})$/.exec(trimmed);
  if (thread === null) return [];
  const [, name, seq] = thread;
  const kind = "channel";
  const folded = foldForMatch(name ?? "");
  const listed = items.filter((item) => item.kind === kind);
  // A channel's name first; then a channel's former name.
  const parent =
    listed.find((item) => foldForMatch(item.label.slice(1)) === folded) ??
    listed.find((item) => item.terms.some((term) => foldForMatch(term.replace(/^#/, "")) === folded));
  if (parent === undefined || !("go" in parent.run)) return [];
  const target = `${parent.label}:${seq}`;
  return [{ id: `thread:${target}`, kind, label: `Thread ${target}`, terms: [], run: { go: hashForTarget(target) } }];
}

/**
 * The palette's sections for `query`. `recent` holds the keys of the places opened last on this device, the newest
 * first (see `recentPlaces.ts`); `currentKey`, the place on screen, is left out of Recent.
 */
export function paletteSections(
  items: readonly PaletteItem[],
  query: string,
  recent: readonly string[],
  currentKey?: string,
): readonly PaletteSection[] {
  const byId = new Map(items.map((item) => [item.id, item]));
  const folded = foldForMatch(query.trim());
  if (folded === "") {
    const recentItems: PaletteItem[] = [];
    for (const key of recent) {
      if (key === currentKey) continue;
      const item = byId.get(key) ?? bareRecent(key);
      if (item !== undefined) recentItems.push(item);
      if (recentItems.length === PALETTE_RECENT_SHOWN) break;
    }
    return [
      ...(recentItems.length > 0 ? [{ title: "Recent", items: recentItems }] : []),
      // Keep Activity searchable for old inbox workflows, out of the default destinations (T-1203).
      { title: "Go to", items: items.filter((item) => item.kind === "page" && item.id !== "page:activity") },
      { title: "Actions", items: items.filter((item) => item.kind === "action") },
    ];
  }

  const recency = new Map(recent.map((key, index) => [key, index]));
  const direct = directItems(query, byId, items);
  const directIds = new Set(direct.map((item) => item.id));
  const ranked = items
    .map((item, index) => ({ item, index, match: directIds.has(item.id) ? undefined : bestMatch(item, folded) }))
    .filter((entry): entry is { item: PaletteItem; index: number; match: { tier: number; gap: number } } => entry.match !== undefined)
    .toSorted(
      (a, b) =>
        a.match.tier - b.match.tier ||
        (a.match.tier === 4 ? a.match.gap - b.match.gap : 0) ||
        (recency.get(a.item.id) ?? Infinity) - (recency.get(b.item.id) ?? Infinity) ||
        KIND_ORDER[a.item.kind] - KIND_ORDER[b.item.kind] ||
        a.index - b.index,
    )
    .map((entry) => entry.item);
  return [{ items: [...direct, ...ranked].slice(0, PALETTE_RESULT_LIMIT).concat(searchItem(query.trim())) }];
}

/** A recent Task or Doc the page's lists no longer hold still opens by its reference; a channel or person does not. */
function bareRecent(key: string): PaletteItem | undefined {
  const [kind, ref] = key.split(":", 2);
  if (kind === "task" && ref !== undefined && TASK_REF_PATTERN.test(ref)) return taskItem({ ref });
  if (kind === "doc" && ref !== undefined && DOC_REF_PATTERN.test(ref)) return docItem({ ref });
  return undefined;
}
