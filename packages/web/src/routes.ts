/**
 * What the page shows is kept in the URL's fragment, so a reload or a bookmark
 * returns to it and the server needs to know nothing about the page's places:
 * `#/c/general`, `#/c/general:12` for #general with the thread under message 12 open beside it,
 * `#/c/general?task=T-42` for #general with Task T-42 open beside it,
 * `#/c/general?details=1` for #general with its channel details open beside it,
 * `?m=<seq>` on a conversation (`#/t/T-42?m=5`, `#/c/general:12?m=3`) for it with that message brought into view,
 * `#/dm/keel` (or `#/dm/keel?details=1` with `@keel`'s agent details open beside it),
 * `#/t/<conversation id>`, `#/t/T-42` for a Task's standalone
 * conversation (`#/t/T-42?v=flow` for its Flow), `#/board` (or `#/board?task=T-42`) for the board of Tasks,
 * `#/agent-dms` for the owner's list of the direct conversations of two others, read-only,
 * `#/collab` (or `#/collab?period=today`, `?period=30d`) for who reached whom,
 * `#/search?q=fly%20deploy` for messages and Docs that hold every word (`&sort=newest` for the newest first),
 * `#/docs` for the list of Docs (`#/docs?folder=pier/release` for one folder and those under it,
 * `?unfiled=1` for Docs with no folder, `&status=archived` for a status tab other than Active), `#/d/D-12` for a Doc, `#/runs` for the agents
 * at work, `#/debug` for an owner's wake traces, `#/manage` for an owner's
 * computers, agents and channels (`#/pair/ABCD-EFGH` is that page with a
 * computer's code entered, as `pier daemon login` links to it), and `#/` for the
 * explicit mobile conversation list (distinct from opening `/` with no fragment,
 * which lands on Activity or the primary channel on narrow screens).
 */

import {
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
import { hashForDoc, hashForTarget, messageFromHash, splitHashQuery, targetFromHash } from "./routeHash.ts";

export { hashForDoc, hashForTarget, targetFromHash };

export const CHANNELS_HASH = "#/";
export const ACTIVITY_HASH = "#/activity";
export const INBOX_HASH = "#/inbox";
export const BOARD_HASH = "#/board";
export const DOCS_HASH = "#/docs";
export const RUNS_HASH = "#/runs";
export const DEBUG_HASH = "#/debug";
export const AGENT_DMS_HASH = "#/agent-dms";
export const SEARCH_HASH = "#/search";
export const COLLAB_HASH = "#/collab";
export const MANAGE_HASH = "#/manage";
export const MANAGE_USAGE_HASH = "#/manage/usage";

/** True when the browser opened `/` without a destination fragment (distinct from explicit `#/`). */
export const isImplicitRootHash = (hash: string): boolean => hash === "" || hash === "#";

/** The status tabs of `#/docs` a fragment can name; `active` is the default and goes unnamed. */
export const DOCS_STATUS_TABS = ["active", "working", "settled", "archived"] as const;
export type DocsStatusTab = (typeof DOCS_STATUS_TABS)[number];

/** `#/docs`, for a folder (`null`: Docs with no folder) and a status tab when they are given. */
export function hashForDocs({
  folder,
  status,
}: { readonly folder?: string | null | undefined; readonly status?: DocsStatusTab | undefined } = {}): string {
  const params = new URLSearchParams();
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
  return {
    kind: "docs",
    ...(folder === undefined ? {} : { folder }),
    ...(status === undefined ? {} : { status }),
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
  | { readonly kind: "push"; readonly actorId: string; readonly ref: string }
  | { readonly kind: "activity"; readonly taskRef?: string }
  | { readonly kind: "board"; readonly taskRef?: string }
  | { readonly kind: "runs" }
  | { readonly kind: "debug"; readonly filters: DebugFilters }
  /** The direct conversations of two others, which the owner reads without writing (T-235). */
  | { readonly kind: "agent_dms" }
  /** Who reached whom over `period` (T-251). */
  | { readonly kind: "collab"; readonly period: CollabPeriod }
  /** Messages and Docs that hold every word of `q` (empty: nothing asked yet), in `sort` order. */
  | { readonly kind: "search"; readonly q: string; readonly sort: SearchSort }
  /** `pairCode`: a computer's code, to approve it. */
  | { readonly kind: "manage"; readonly pairCode?: string }
  | { readonly kind: "manage_usage"; readonly filters: ManageUsageFilters }
  /**
   * `folder`: one folder and those under it, `null` for Docs with no folder; absent for all. `status`: a tab
   * other than Active, which is the default.
   */
  | { readonly kind: "docs"; readonly folder?: string | null; readonly status?: DocsStatusTab }
  | { readonly kind: "doc"; readonly ref: string; readonly section?: string | undefined }
  /** `message`: the `conv_seq` brought into view (`?m=<seq>`, T-212), in the thread when `target` names one. */
  | {
      readonly kind: "conversation";
      readonly target: string;
      readonly taskRef?: string;
      readonly details?: true;
      readonly message?: number;
      /** A Task's page showing its Flow (`#/t/T-42?v=flow`, T-250) rather than its conversation. */
      readonly flow?: true;
    };

function taskFromSearch(query: string): string | undefined {
  if (query === "") return undefined;
  const raw = new URLSearchParams(query).get("task")?.trim();
  return raw !== undefined && TASK_REF_PATTERN.test(raw) ? raw.toUpperCase() : undefined;
}

function detailsFromSearch(query: string): boolean {
  return query !== "" && new URLSearchParams(query).get("details") === "1";
}

function sectionFromSearch(query: string): string | undefined {
  if (query === "") return undefined;
  const raw = new URLSearchParams(query).get("section")?.trim();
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

/** The fragment for the Task board, optionally with a Task open in its right sidebar. */
export function hashForBoard(taskRef?: string): string {
  const clean = taskRef?.trim();
  if (clean === undefined || !TASK_REF_PATTERN.test(clean)) return BOARD_HASH;
  return `${BOARD_HASH}?task=${clean.toUpperCase()}`;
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
    const [, actorId, ref] = /^#\/push\/([^/]+)\/([^/]+)$/.exec(hash) ?? [];
    return actorId && UUID_PATTERN.test(actorId) && ref && TASK_REF_PATTERN.test(ref)
      ? { kind: "push", actorId, ref } : { kind: "activity" };
  }
  const { path, query } = splitHashQuery(hash);
  if (path === ACTIVITY_HASH || path === INBOX_HASH) {
    const taskRef = taskFromSearch(query);
    return taskRef === undefined ? { kind: "activity" } : { kind: "activity", taskRef };
  }
  if (path === BOARD_HASH) {
    const taskRef = taskFromSearch(query);
    return taskRef === undefined ? { kind: "board" } : { kind: "board", taskRef };
  }
  if (path === DOCS_HASH) return docsPlaceFromSearch(query);
  if (path === RUNS_HASH && query === "") return { kind: "runs" };
  if (path === DEBUG_HASH) return { kind: "debug", filters: debugFiltersFromSearch(query) };
  if (path === AGENT_DMS_HASH && query === "") return { kind: "agent_dms" };
  if (path === SEARCH_HASH) return searchPlaceFromSearch(query);
  if (path === COLLAB_HASH) {
    const period = new URLSearchParams(query).get("period");
    return { kind: "collab", period: COLLAB_PERIODS.find((each) => each === period) ?? DEFAULT_COLLAB_PERIOD };
  }
  if (path === MANAGE_HASH && query === "") return { kind: "manage" };
  if (path === MANAGE_USAGE_HASH) return { kind: "manage_usage", filters: manageUsageFiltersFromSearch(query) };
  if (query === "") {
    const pairCode = /^#\/pair\/([A-Za-z0-9-]{1,16})$/.exec(path)?.[1];
    if (pairCode !== undefined) return { kind: "manage", pairCode: pairCode.toUpperCase() };
  }
  const doc = /^#\/d\/(D-[1-9]\d{0,14})$/i.exec(path)?.[1];
  if (doc !== undefined) {
    const section = sectionFromSearch(query);
    return section === undefined ? { kind: "doc", ref: doc.toUpperCase() } : { kind: "doc", ref: doc.toUpperCase(), section };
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
  if (TASK_REF_PATTERN.test(target) && new URLSearchParams(query).get("v") === "flow") return { kind: "conversation", target, flow: true };
  const message = messageFromHash(hash);
  return message === undefined ? { kind: "conversation", target } : { kind: "conversation", target, message };
}

/** `#/collab`, for a period other than the default. */
export function hashForCollab(period: CollabPeriod = DEFAULT_COLLAB_PERIOD): string {
  return period === DEFAULT_COLLAB_PERIOD ? COLLAB_HASH : `${COLLAB_HASH}?period=${period}`;
}

/** A Task's page showing its Flow (T-250), or its conversation. */
export function hashForTaskView(taskRef: string, view: "conversation" | "flow"): string {
  const base = hashForTarget(taskRef.toUpperCase());
  return view === "flow" ? `${base}?v=flow` : base;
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
export function navigateHash(hash: string, mode: "push" | "replace" = "push"): void {
  if (location.hash === hash) return;
  if (mode === "replace") {
    history.replaceState(null, "", hash);
  } else {
    history.pushState(null, "", hash);
  }
  window.dispatchEvent(new PopStateEvent("popstate"));
}
