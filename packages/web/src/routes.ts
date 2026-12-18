/**
 * What the page shows is kept in the URL's fragment, so a reload or a bookmark
 * returns to it and the server needs to know nothing about the page's places:
 * `#/c/general`, `#/c/general:12` for #general with the thread under message 12 open beside it,
 * `#/c/general?task=T-42` for #general with Task T-42 open beside it,
 * `#/c/general?details=1` for #general with its channel details open beside it,
 * `?m=<seq>` on a conversation (`#/t/T-42?m=5`, `#/c/general:12?m=3`) for it with that message brought into view,
 * `#/dm/keel` (or `#/dm/keel?details=1` with `@keel`'s agent details open beside it),
 * `#/t/<conversation id>`, `#/t/T-42` for a Task's standalone
 * conversation (`#/t/T-42?v=flow` for its Flow), `#/board` (or `#/board?task=T-42`) for the board of Tasks
 * (`#/board?home=general` for the Tasks whose Home is #general, T-913),
 * `#/collab` (or `#/collab?period=today`, `?period=30d`) for who reached whom,
 * `#/today` (or `#/today?day=2026-12-11` for an earlier day) for what a day did to the Tasks,
 * `#/search?q=fly%20deploy` for messages and Docs that hold every word (`&sort=newest` for the newest first),
 * `#/docs` for the list of Docs (`#/docs?folder=pier/release` for one folder and those under it,
 * `?unfiled=1` for Docs with no folder, `&status=archived` for a status tab other than Active, `?home=general` for
 * those whose Home is #general), `#/d/D-12` for a Doc, `#/runs` for the agents
 * at work, `#/debug` for an owner's wake traces, `#/manage` for an owner's
 * computers, agents and channels (`#/pair/ABCD-EFGH` is that page with a
 * computer's code entered, as `pier daemon login` links to it), and `#/` for the
 * explicit mobile conversation list (distinct from opening `/` with no fragment,
 * which lands on Activity or the primary channel on narrow screens).
 */

import {
  DOC_REF_PATTERN,
  normalizeDocFolder,
  TASK_REF_PATTERN,
  UUID_PATTERN,
  WORKSPACE_USAGE_DIMENSIONS,
  WORKSPACE_USAGE_PERIODS,
  type ConversationDto,
  type WorkspaceUsageDimension,
  type WorkspaceUsagePeriod,
} from "@pier/shared/protocol";

import { COLLAB_PERIODS, DEFAULT_COLLAB_PERIOD, type CollabPeriod } from "./collab/graph.ts";
import { pushTargetFromPath, type PushTarget } from "./pushTarget.ts";
import { hashForDoc, hashForDocLinks, hashForTarget, messageFromHash, splitHashQuery, targetFromHash } from "./routeHash.ts";

export { hashForDoc, hashForDocLinks, hashForTarget, targetFromHash };

export const CHANNELS_HASH = "#/";
export const ACTIVITY_HASH = "#/activity";
/** Activity showing only the threads with unread replies, newest reply first: the sidebar's Threads entry (T-655). */
export const THREADS_HASH = "#/activity?kind=thread";
export const INBOX_HASH = "#/inbox";
export const BOARD_HASH = "#/board";
export const DOCS_HASH = "#/docs";
export const RUNS_HASH = "#/runs";
export const DEBUG_HASH = "#/debug";
export const SEARCH_HASH = "#/search";
export const SAVED_HASH = "#/saved";
export const COLLAB_HASH = "#/collab";
export const TODAY_HASH = "#/today";
export const SETTINGS_HASH = "#/settings";
export const MANAGE_HASH = "#/manage";
const MANAGE_SECTIONS = ["computers", "agents", "channels", "repeating-wakes", "github"] as const;
export type ManageSection = (typeof MANAGE_SECTIONS)[number];
export const hashForManageSection = (section: ManageSection): string => `${MANAGE_HASH}?section=${section}`;
/** Where the retired Agent review page was (T-499, removed in T-690); old links open Manage at its Agents. */
const RETIRED_REVIEW_HASH = "#/manage/review";
export const MANAGE_USAGE_HASH = "#/manage/usage";

/** True when the browser opened `/` without a destination fragment (distinct from explicit `#/`). */
export const isImplicitRootHash = (hash: string): boolean => hash === "" || hash === "#";

/** The status tabs of `#/docs` a fragment can name; `active` is the default and goes unnamed. */
export const DOCS_STATUS_TABS = ["active", "working", "settled", "archived"] as const;
export type DocsStatusTab = (typeof DOCS_STATUS_TABS)[number];

/**
 * A channel a Board or Docs page is narrowed to (T-913), as `#name`, from its `home=name` parameter: the Board and the
 * Docs of one channel, reached from its `Chat | Board | Docs` switch.
 */
function channelHomeFromSearch(params: URLSearchParams): `#${string}` | undefined {
  const raw = params.get("home")?.trim().replace(/^#/, "");
  return raw !== undefined && /^[^\s:#/?&]+$/.test(raw) ? `#${raw}` : undefined;
}

/** Adds `home=name` for a channel `#name`; any other Home (a direct conversation) is not a channel's page. */
function setChannelHome(params: URLSearchParams, home: string | undefined): void {
  if (home !== undefined && /^#[^\s:#/?&]+$/.test(home)) params.set("home", home.slice(1));
}

/** `#/docs`, for a folder (`null`: Docs with no folder), a status tab and a channel when they are given. */
export function hashForDocs({
  folder,
  status,
  home,
}: {
  readonly folder?: string | null | undefined;
  readonly status?: DocsStatusTab | undefined;
  readonly home?: string | undefined;
} = {}): string {
  const params = new URLSearchParams();
  setChannelHome(params, home);
  if (folder === null) params.set("unfiled", "1");
  else if (folder !== undefined && folder !== "") params.set("folder", folder);
  if (status !== undefined && status !== "active") params.set("status", status);
  const query = params.toString();
  // Keep `/` readable in the fragment: `#/docs?folder=pier/release`.
  return query === "" ? DOCS_HASH : `${DOCS_HASH}?${query.replaceAll("%2F", "/")}`;
}

function docsPlaceFromSearch(query: string): Place {
  if (query === "") return { kind: "docs" };
  const params = new URLSearchParams(query);
  const rawStatus = params.get("status");
  const status = DOCS_STATUS_TABS.find((tab) => tab === rawStatus && tab !== "active");
  const rawFolder = params.get("folder");
  const normalized = rawFolder === null ? undefined : normalizeDocFolder(rawFolder);
  const folder =
    params.get("unfiled") === "1"
      ? null
      : normalized !== undefined && "folder" in normalized && normalized.folder !== null
        ? normalized.folder
        : undefined;
  const home = channelHomeFromSearch(params);
  return {
    kind: "docs",
    ...(folder === undefined ? {} : { folder }),
    ...(status === undefined ? {} : { status }),
    ...(home === undefined ? {} : { home }),
  };
}

/** How `#/search` orders what it finds: the best match first, or the newest first. */
export type SearchSort = "relevance" | "newest";

/** `#/search`, with the words to search for and the order when they are given; `relevance` goes unnamed. */
export function hashForSearch({ q = "", sort = "relevance" }: { readonly q?: string; readonly sort?: SearchSort } = {}): string {
  const params = new URLSearchParams();
  const words = q.trim();
  if (words !== "") params.set("q", words);
  if (sort === "newest") params.set("sort", sort);
  // `%20` rather than `+` between words, so the fragment reads as typed.
  const query = params.toString().replaceAll("+", "%20");
  return query === "" ? SEARCH_HASH : `${SEARCH_HASH}?${query}`;
}

function searchPlaceFromSearch(query: string): Place {
  const params = new URLSearchParams(query);
  return {
    kind: "search",
    q: params.get("q")?.trim() ?? "",
    sort: params.get("sort") === "newest" ? "newest" : "relevance",
  };
}

/** Optional view parameters carried in `#/manage/usage?...`. */
export interface ManageUsageFilters {
  readonly period?: WorkspaceUsagePeriod | undefined;
  readonly by?: WorkspaceUsageDimension | "token_kind" | undefined;
  readonly metric?: "all" | "uncached" | "output" | undefined;
}

/** Optional filters carried in `#/debug?...`. */
export interface DebugFilters {
  readonly agent?: string | undefined;
  readonly conversationId?: string | undefined;
  readonly runId?: string | undefined;
}

/** A place in the page: the board of Tasks, the list of Docs, a Doc, the Runs, wake traces, the owner's settings, or a conversation. */
export type Place =
  /** A tapped notification (`#/push/<actor id>/<pushTargetPath>`), checked before it opens its target. */
  | { readonly kind: "push"; readonly actorId: string; readonly target: PushTarget }
  | { readonly kind: "activity"; readonly taskRef?: string; readonly threads?: true }
  | {
      readonly kind: "board";
      readonly taskRef?: string;
      /** Only the Tasks labelled `outcome=<this Doc>` (`#/board?outcome=D-12`, T-593). */
      readonly outcome?: string;
      /** One row per piece of work instead of the columns (`#/board?by=work`, D-166 ③). */
      readonly byWork?: true;
      /** Only the Tasks whose Home is this channel, `#name` (`#/board?home=name`, T-913). */
      readonly home?: `#${string}`;
    }
  | { readonly kind: "runs" }
  | { readonly kind: "debug"; readonly filters: DebugFilters }
  /** Who reached whom over `period` (T-251). */
  | { readonly kind: "collab"; readonly period: CollabPeriod }
  /** What a day did to the Tasks (T-422): `day` as `YYYY-MM-DD`, absent for today. */
  | { readonly kind: "today"; readonly day?: string }
  /** Messages and Docs that hold every word of `q` (empty: nothing asked yet), in `sort` order. */
  | { readonly kind: "search"; readonly q: string; readonly sort: SearchSort }
  /** The messages the reader saved, the newest first (T-410). */
  | { readonly kind: "saved" }
  /** `pairCode`: a computer's code, to approve it. */
  | { readonly kind: "settings" }
  | { readonly kind: "manage"; readonly pairCode?: string; readonly section?: ManageSection }
  | { readonly kind: "manage_usage"; readonly filters: ManageUsageFilters }
  /**
   * `folder`: one folder and those under it, `null` for Docs with no folder; absent for all. `status`: a tab
   * other than Active, which is the default.
   */
  | { readonly kind: "docs"; readonly folder?: string | null; readonly status?: DocsStatusTab; readonly home?: `#${string}` }
  | {
      readonly kind: "doc";
      readonly ref: string;
      readonly section?: string | undefined;
      readonly heading?: string | undefined;
      /** Its Links rather than its text (`#/d/D-12?v=links`, T-593). */
      readonly view?: "links";
    }
  /** `message`: the `conv_seq` brought into view (`?m=<seq>`, T-212), in the thread when `target` names one. */
  | {
      readonly kind: "conversation";
      readonly target: string;
      readonly taskRef?: string;
      readonly details?: true;
      readonly message?: number;
      /**
       * A Task's page showing its Map (`#/t/T-42?v=links`, T-679) rather than its conversation. The Map took in the
       * Flow (T-250) and the Links (T-591): `?v=flow` opens it too.
       */
      readonly view?: "links";
    };

function taskFromSearch(query: string): string | undefined {
  if (query === "") return undefined;
  const raw = new URLSearchParams(query).get("task")?.trim();
  return raw !== undefined && TASK_REF_PATTERN.test(raw) ? raw.toUpperCase() : undefined;
}

function detailsFromSearch(query: string): boolean {
  return query !== "" && new URLSearchParams(query).get("details") === "1";
}

function searchParam(query: string, name: "section" | "heading"): string | undefined {
  if (query === "") return undefined;
  const raw = new URLSearchParams(query).get(name)?.trim();
  return raw !== undefined && raw !== "" ? raw : undefined;
}

/** The fragment of the owner's wake trace stream, optionally filtered by agent, conversation or Run. */
export function hashForDebug(filters: DebugFilters = {}): string {
  const params = new URLSearchParams();
  const agent = filters.agent?.trim().replace(/^@/, "");
  const conversationId = filters.conversationId?.trim();
  const runId = filters.runId?.trim();
  if (agent !== undefined && agent !== "") params.set("agent", agent);
  if (conversationId !== undefined && UUID_PATTERN.test(conversationId)) params.set("conversation_id", conversationId);
  if (runId !== undefined && UUID_PATTERN.test(runId)) params.set("run_id", runId);
  const query = params.toString();
  return query === "" ? DEBUG_HASH : `${DEBUG_HASH}?${query}`;
}

function debugFiltersFromSearch(query: string): DebugFilters {
  const params = new URLSearchParams(query);
  const agent = params.get("agent")?.trim().replace(/^@/, "");
  const conversationId = (params.get("conversation_id") ?? params.get("conversation"))?.trim();
  const runId = (params.get("run_id") ?? params.get("run"))?.trim();
  return {
    ...(agent !== undefined && agent !== "" ? { agent } : {}),
    ...(conversationId !== undefined && UUID_PATTERN.test(conversationId) ? { conversationId } : {}),
    ...(runId !== undefined && UUID_PATTERN.test(runId) ? { runId } : {}),
  };
}

/** When the browser opened `/debug` by pathname, the `#/debug` fragment that names the same view. */
export function debugHashFromLocation(pathname: string, search: string): string | undefined {
  if (pathname !== "/debug" && pathname !== "/debug/") return undefined;
  return hashForDebug(debugFiltersFromSearch(search.replace(/^\?/, "")));
}

const VALID_USAGE_BY = [...WORKSPACE_USAGE_DIMENSIONS, "token_kind"] as const;
const VALID_USAGE_METRICS = ["all", "uncached", "output"] as const;

/** The fragment of the workspace daily token usage page (`#/manage/usage`), omitting default view values. */
export function hashForManageUsage(filters: ManageUsageFilters = {}): string {
  const params = new URLSearchParams();
  if (filters.period !== undefined && filters.period !== "14d") params.set("period", filters.period);
  if (filters.by !== undefined && filters.by !== "model") params.set("by", filters.by);
  if (filters.metric !== undefined && filters.metric !== "all") params.set("metric", filters.metric);
  const query = params.toString();
  return query === "" ? MANAGE_USAGE_HASH : `${MANAGE_USAGE_HASH}?${query}`;
}

function manageUsageFiltersFromSearch(query: string): ManageUsageFilters {
  if (query === "") return {};
  const params = new URLSearchParams(query);
  const rawPeriod = params.get("period");
  const rawBy = params.get("by");
  const rawMetric = params.get("metric");
  const period =
    rawPeriod !== null && (WORKSPACE_USAGE_PERIODS as readonly string[]).includes(rawPeriod)
      ? (rawPeriod as WorkspaceUsagePeriod)
      : undefined;
  const by =
    rawBy !== null && (VALID_USAGE_BY as readonly string[]).includes(rawBy)
      ? (rawBy as ManageUsageFilters["by"])
      : undefined;
  const metric =
    rawMetric !== null && (VALID_USAGE_METRICS as readonly string[]).includes(rawMetric)
      ? (rawMetric as ManageUsageFilters["metric"])
      : undefined;
  return {
    ...(period !== undefined ? { period } : {}),
    ...(by !== undefined ? { by } : {}),
    ...(metric !== undefined ? { metric } : {}),
  };
}

/** The fragment for a `ConversationDto`, routing Docs (`D-12`) to the Doc page rather than raw messages. */
export function hashForConversation(conversation: Pick<ConversationDto, "kind" | "target">): string {
  return conversation.kind === "doc" ? hashForDoc(conversation.target) : hashForTarget(conversation.target);
}

/** The fragment for the Activity stream, optionally with a Task open in its right sidebar. */
export function hashForActivity(taskRef?: string, baseHash: string = ACTIVITY_HASH): string {
  const base = baseHash === INBOX_HASH ? INBOX_HASH : ACTIVITY_HASH;
  const clean = taskRef?.trim();
  if (clean === undefined || !TASK_REF_PATTERN.test(clean)) return base;
  return `${base}?task=${clean.toUpperCase()}`;
}

const DAY_KEY = /^\d{4}-(?:0[1-9]|1[0-2])-(?:0[1-9]|[12]\d|3[01])$/;

/** `#/today`, or the page for an earlier day (`YYYY-MM-DD`). */
export function hashForToday(day?: string): string {
  return day === undefined || !DAY_KEY.test(day) ? TODAY_HASH : `${TODAY_HASH}?day=${day}`;
}

/** What the Board shows in place of all work: one Doc's work (T-593), or a row per piece of work (D-166 ③). */
export const BY_WORK = "work";

/** The `scope` of `hashForBoard` a Board place has. */
export const boardScope = (place: { readonly outcome?: string; readonly byWork?: true }): string | undefined => (place.byWork ? BY_WORK : place.outcome);

/**
 * The fragment for the Task board, optionally with a Task open in its right sidebar, with only one Doc's work
 * (T-593) or one row per piece of work when `scope` is that Doc or `BY_WORK`, and with only the Tasks whose Home is
 * the channel `home` (T-913).
 */
export function hashForBoard(taskRef?: string, scope?: string, home?: string): string {
  const clean = taskRef?.trim();
  const params = new URLSearchParams();
  setChannelHome(params, home);
  if (scope === BY_WORK) params.set("by", BY_WORK);
  else if (scope !== undefined && DOC_REF_PATTERN.test(scope.trim())) params.set("outcome", scope.trim().toUpperCase());
  if (clean !== undefined && TASK_REF_PATTERN.test(clean)) params.set("task", clean.toUpperCase());
  const query = params.toString();
  return query === "" ? BOARD_HASH : `${BOARD_HASH}?${query}`;
}

/** The three views of one channel (T-913): its messages, its Tasks on the Board, and its Docs. */
export type ChannelView = "chat" | "board" | "docs";

/** Where a channel's `Chat | Board | Docs` switch leads. */
export function hashForChannelView(channel: `#${string}`, view: ChannelView): string {
  return view === "chat" ? hashForTarget(channel) : view === "board" ? hashForBoard(undefined, undefined, channel) : hashForDocs({ home: channel });
}

function outcomeFromSearch(query: string): string | undefined {
  if (query === "") return undefined;
  const raw = new URLSearchParams(query).get("outcome")?.trim();
  return raw !== undefined && DOC_REF_PATTERN.test(raw) ? raw.toUpperCase() : undefined;
}

/** The fragment for a channel with a Task open in its right sidebar (`#/c/<channel>?task=T-42`). */
export function hashForChannelTask(channel: string, taskRef: string): string {
  const base = hashForTarget(streamOf(channel));
  const clean = taskRef.trim();
  return TASK_REF_PATTERN.test(clean) ? `${base}?task=${clean.toUpperCase()}` : base;
}

/** The fragment for a channel with its Details sidebar open (`#/c/<channel>?details=1`). */
export function hashForChannelDetails(channel: string): string {
  return `${hashForTarget(streamOf(channel))}?details=1`;
}

/** The fragment for a direct conversation with an agent's Details sidebar open (`#/dm/<handle>?details=1`). */
export function hashForAgentDetails(handleOrTarget: string): string {
  const handle = handleOrTarget.trim().replace(/^@/, "");
  return `${hashForTarget(`@${handle}`)}?details=1`;
}

/**
 * The thread a target such as `#general:12`, `@keel:12` (under a direct message) or `<conversation-id>:12` names: the
 * conversation it is in and the message it is under.
 */
export function threadOf(target: string): { readonly channel: string; readonly seq: number } | undefined {
  const at = target.lastIndexOf(":");
  if (at <= 0) return undefined;
  const channel = target.slice(0, at);
  const rawSeq = target.slice(at + 1);
  if (!/^[1-9]\d{0,14}$/.test(rawSeq)) return undefined;
  if (!/^#[^\s:#]+$/.test(channel) && !/^@[^\s:@]+$/.test(channel) && !UUID_PATTERN.test(channel)) return undefined;
  return { channel, seq: Number(rawSeq) };
}

/** The target of the thread under message `seq` of a channel or direct message. */
export const threadTarget = (channel: string, seq: number): string => `${channel}:${seq}`;

/** The other participant's `@handle` when `target` names a thread under a direct message (`@handle:<seq>`), else undefined. */
export function dmParentOfThread(target: string): string | undefined {
  const parsed = threadOf(target);
  return parsed !== undefined && parsed.channel.startsWith("@") ? parsed.channel : undefined;
}

/** True when `conversation` is a thread under a direct message (`kind === "thread"` and target `@handle:<seq>`). */
export function isDmThreadConversation(conversation: Pick<ConversationDto, "kind" | "target">): boolean {
  return conversation.kind === "thread" && dmParentOfThread(conversation.target) !== undefined;
}

/** The conversation shown on the left: for a thread such as `#general:12` or `@keel:12`, its parent conversation. */
export const streamOf = (target: string): string => threadOf(target)?.channel ?? target;

/** The place a fragment names, or undefined when it names none. */
export function placeFromHash(hash: string): Place | undefined {
  if (hash.startsWith("#/push/")) {
    const [, actorId, path] = /^#\/push\/([^/]+)\/(.+)$/.exec(hash) ?? [];
    const target = path === undefined ? undefined : pushTargetFromPath(path);
    return actorId && UUID_PATTERN.test(actorId) && target ? { kind: "push", actorId, target } : { kind: "activity" };
  }
  const { path, query } = splitHashQuery(hash);
  if (path === ACTIVITY_HASH || path === INBOX_HASH) {
    const taskRef = taskFromSearch(query);
    const threads = path === ACTIVITY_HASH && new URLSearchParams(query).get("kind") === "thread";
    return { kind: "activity", ...(taskRef === undefined ? {} : { taskRef }), ...(threads ? { threads: true as const } : {}) };
  }
  if (path === BOARD_HASH) {
    const taskRef = taskFromSearch(query);
    const outcome = outcomeFromSearch(query);
    const params = new URLSearchParams(query);
    const byWork = outcome === undefined && params.get("by") === BY_WORK;
    const home = channelHomeFromSearch(params);
    return {
      kind: "board",
      ...(taskRef === undefined ? {} : { taskRef }),
      ...(outcome === undefined ? {} : { outcome }),
      ...(byWork ? { byWork: true as const } : {}),
      ...(home === undefined ? {} : { home }),
    };
  }
  if (path === DOCS_HASH) return docsPlaceFromSearch(query);
  if (path === RUNS_HASH && query === "") return { kind: "runs" };
  if (path === DEBUG_HASH) return { kind: "debug", filters: debugFiltersFromSearch(query) };
  // The owner's list of others' direct conversations until T-471: the map lists them by who reached whom.
  if (path === "#/agent-dms") return { kind: "collab", period: DEFAULT_COLLAB_PERIOD };
  if (path === SEARCH_HASH) return searchPlaceFromSearch(query);
  if (path === SAVED_HASH && query === "") return { kind: "saved" };
  if (path === COLLAB_HASH) {
    const period = new URLSearchParams(query).get("period");
    return { kind: "collab", period: COLLAB_PERIODS.find((each) => each === period) ?? DEFAULT_COLLAB_PERIOD };
  }
  if (path === TODAY_HASH) {
    const day = new URLSearchParams(query).get("day");
    return day !== null && DAY_KEY.test(day) ? { kind: "today", day } : { kind: "today" };
  }
  if (path === SETTINGS_HASH && query === "") return { kind: "settings" };
  if (path === MANAGE_HASH) {
    const requested = new URLSearchParams(query).get("section");
    const section = MANAGE_SECTIONS.find((name) => name === requested);
    return section === undefined ? { kind: "manage" } : { kind: "manage", section };
  }
  if (path === RETIRED_REVIEW_HASH) return { kind: "manage", section: "agents" };
  if (path === MANAGE_USAGE_HASH) return { kind: "manage_usage", filters: manageUsageFiltersFromSearch(query) };
  if (query === "" || new URLSearchParams(query).has("pane")) {
    const pairCode = /^#\/pair\/([A-Za-z0-9-]{1,16})$/.exec(path)?.[1];
    if (pairCode !== undefined) return { kind: "manage", pairCode: pairCode.toUpperCase() };
  }
  const doc = /^#\/d\/(D-[1-9]\d{0,14})$/i.exec(path)?.[1];
  if (doc !== undefined) {
    const section = searchParam(query, "section");
    if (section === undefined) {
      return new URLSearchParams(query).get("v") === "links" ? { kind: "doc", ref: doc.toUpperCase(), view: "links" } : { kind: "doc", ref: doc.toUpperCase() };
    }
    const heading = searchParam(query, "heading");
    return { kind: "doc", ref: doc.toUpperCase(), section, ...(heading === undefined ? {} : { heading }) };
  }
  const target = targetFromHash(hash);
  if (target === undefined) return undefined;
  if (target.startsWith("#")) {
    const taskRef = taskFromSearch(query);
    if (taskRef !== undefined) return { kind: "conversation", target: streamOf(target), taskRef };
    if (detailsFromSearch(query)) return { kind: "conversation", target: streamOf(target), details: true };
  }
  if (target.startsWith("@") && detailsFromSearch(query)) {
    return { kind: "conversation", target: streamOf(target), details: true };
  }
  const view = new URLSearchParams(query).get("v");
  if (TASK_REF_PATTERN.test(target) && (view === "flow" || view === "links")) return { kind: "conversation", target, view: "links" };
  const message = messageFromHash(hash);
  return message === undefined ? { kind: "conversation", target } : { kind: "conversation", target, message };
}

/** `#/collab`, for a period other than the default. */
export function hashForCollab(period: CollabPeriod = DEFAULT_COLLAB_PERIOD): string {
  return period === DEFAULT_COLLAB_PERIOD ? COLLAB_HASH : `${COLLAB_HASH}?period=${period}`;
}

/** A Task's page showing its Map (T-679), or its conversation. */
export function hashForTaskView(taskRef: string, view: "conversation" | "links"): string {
  const base = hashForTarget(taskRef.toUpperCase());
  return view === "conversation" ? base : `${base}?v=${view}`;
}

/**
 * Normalizes an internal workspace fragment (`#/d/D-7?section=...`) or a same-origin URL
 * pointing to one (`https://host/#/d/D-7?section=...`, `/#/d/D-7`) into its `#/...` fragment,
 * leaving external URLs and standalone server routes (`/p/...`, `/api/...`) untouched.
 */
export function internalHashFromHref(
  href: string | undefined,
  currentOrigin?: string,
  currentPathname = "/",
): string | undefined {
  if (href === undefined || href === "") return undefined;
  if (href.startsWith("#")) return placeFromHash(href) === undefined ? undefined : href;
  if (currentOrigin === undefined && !href.startsWith("/#")) return undefined;
  try {
    const parsed = new URL(href, currentOrigin ?? "http://pier.local");
    if (currentOrigin !== undefined && parsed.origin !== currentOrigin) return undefined;
    if (parsed.pathname !== "/" && parsed.pathname !== currentPathname) return undefined;
    if (parsed.search !== "") return undefined;
    return placeFromHash(parsed.hash) === undefined ? undefined : parsed.hash;
  } catch {
    return undefined;
  }
}

/** The Task reference a standalone Task link (`#/t/T-42`) names, or undefined. */
export function taskRefFromHref(href: string | undefined): string | undefined {
  if (href === undefined || href.includes("?")) return undefined;
  const place = placeFromHash(href);
  if (place?.kind !== "conversation") return undefined;
  return TASK_REF_PATTERN.test(place.target) ? place.target.toUpperCase() : undefined;
}

export interface ClickModifiers {
  readonly button: number;
  readonly metaKey: boolean;
  readonly ctrlKey: boolean;
  readonly shiftKey: boolean;
  readonly altKey: boolean;
  readonly defaultPrevented: boolean;
}

/** True for an unmodified primary-button click that nothing else has handled. */
export const isPlainLeftClick = (event: ClickModifiers): boolean =>
  !event.defaultPrevented &&
  event.button === 0 &&
  !event.metaKey &&
  !event.ctrlKey &&
  !event.shiftKey &&
  !event.altKey;

/**
 * Navigates to `hash` by pushing or replacing the current browser history entry,
 * and notifies `usePlace` immediately.
 */
export function navigateHash(hash: string, mode: "push" | "replace" = "push", state: unknown = null): void {
  if (location.hash === hash) return;
  if (mode === "replace") {
    history.replaceState(state, "", hash);
  } else {
    history.pushState(state, "", hash);
  }
  window.dispatchEvent(new PopStateEvent("popstate"));
}

/**
 * Goes where the page goes by itself when it is opened at no place, unless the address has moved on from `drawn`, the
 * one that was drawn: an effect can run after the reader, or a test, has opened something, and that stays (T-1055).
 */
export function landAt(hash: string, drawn: string): void {
  if (location.hash === drawn) navigateHash(hash, "replace");
}

/**
 * Another view of the same visit (a Doc's Text and Links, T-593): replaces the entry and keeps its history state,
 * so where the reader came from (`pierBack`) survives.
 */
export const switchViewInPlace = (hash: string): void => navigateHash(hash, "replace", history.state);

/** A link's click handler that switches to its view in place; modified clicks keep the browser's own behaviour. */
export const switchViewOnClick =
  (hash: string) =>
  (event: ClickModifiers & { preventDefault(): void }): void => {
    if (!isPlainLeftClick(event)) return;
    event.preventDefault();
    switchViewInPlace(hash);
  };
