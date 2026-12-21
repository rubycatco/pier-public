import { TASK_REF_PATTERN, UUID_PATTERN } from "@pier/shared/protocol";

import { splitHashQuery } from "./routeHash.ts";
import {
  COMPUTERS_HASH, MANAGE_HASH, hashForManageSection, managePane, type ManagePane,
  boardScope, hashForActivity, hashForBoard, hashForChannelTask, hashForTarget, placeFromHash, streamOf, threadOf, type Place,
} from "./routes.ts";

type Destination = Extract<Place, { kind: "doc" | "conversation" }>;

export interface PaneRoute {
  readonly manage?: ManagePane;
  /** Where closing a directly opened link leads. */
  readonly base: string;
  readonly task: string | undefined;
  /** An Activity item or a reference for which the source page has no dedicated query parameter. */
  readonly detail: Destination | undefined;
  readonly open: boolean;
}

function withField(hash: string, name: string, value: string | undefined): string {
  const { path, query } = splitHashQuery(hash);
  const params = new URLSearchParams(query);
  if (value === undefined) params.delete(name);
  else params.set(name, value);
  return params.size ? `${path}?${params}` : path;
}

export const managePaneHash = (base: string, kind: ManagePane["kind"], id: string): string =>
  withField(base, "pane", `${kind}:${id}`);

export const detailHash = (base: string, href: string): string => withField(base, "pane", href.slice(1));

/** Only the workspace's own Doc and conversation routes are valid inside a pane. */
function destination(path: string | null): Destination | undefined {
  if (!path?.startsWith("/")) return undefined;
  const place = placeFromHash("#" + path);
  if (place?.kind === "doc") return place;
  if (place?.kind !== "conversation" || place.taskRef || place.details) return undefined;
  const target = streamOf(place.target);
  return /^(?:[#@][^\s:#@/]+|[TD]-[1-9]\d{0,14})$/i.test(target) || UUID_PATTERN.test(target) ? place : undefined;
}

export function paneRoute(hash: string): PaneRoute {
  const { path, query } = splitHashQuery(hash);
  const params = new URLSearchParams(query);
  const place = placeFromHash(hash);
  if (place?.kind === "manage" || place?.kind === "computers") {
    const manage = managePane(params.get("pane"));
    // Old computer links close to Computers. Keep an explicit section when opening a pane from Agents.
    const base = place.kind === "computers" && path === MANAGE_HASH ? COMPUTERS_HASH
      : place.kind === "manage" && !place.section ? hashForManageSection("agents") : withField(hash, "pane", undefined);
    return { base, open: Boolean(manage), detail: undefined, task: undefined, ...(manage && { manage }) };
  }
  const supported = place?.kind === "board" || place?.kind === "activity" || place?.kind === "conversation" ||
    place?.kind === "doc";
  const task = supported && "taskRef" in place ? place.taskRef : undefined;
  const native = place?.kind === "conversation" && (place.details || threadOf(place.target) !== undefined);
  const detail = supported && !task && !native ? destination(params.get("pane")) : undefined;
  const base = place?.kind === "conversation" && (native || task)
    ? hashForTarget(streamOf(place.target))
    : task
      ? place?.kind === "board"
        ? hashForBoard(undefined, boardScope(place), place.home, place.decisions)
        // The Threads page's All stays All under a Task (T-1241).
        : place?.kind === "activity" ? hashForActivity(undefined, hash) : path
      : detail ? withField(hash, "pane", undefined) : hash;
  if (detail?.kind === "conversation" && TASK_REF_PATTERN.test(detail.target) && !detail.message) {
    return { base, task: detail.target.toUpperCase(), detail: undefined, open: true };
  }
  return { base, task, detail, open: Boolean(native || task || detail) };
}

/**
 * A maximized pane stays maximized on the same page, including between Unread and All on Threads (T-1241).
 */
export function samePaneSource(before: string, after: string): boolean {
  if (before === after) return true;
  const [from, to] = [placeFromHash(before), placeFromHash(after)];
  return from?.kind === "activity" && to?.kind === "activity" && from.threads === true && to.threads === true;
}

/** Keep the existing Task and thread links wherever the source page already understands them. */
export function paneHref(base: string, href: string): string | undefined {
  const source = placeFromHash(base);
  if (source?.kind === "manage" || source?.kind === "computers") {
    const panel = paneRoute(href).manage;
    return panel ? managePaneHash(base, panel.kind, panel.id) : undefined;
  }
  const target = destination(href.startsWith("#/") ? href.slice(1) : null);
  if (!target || !source || !["board", "activity", "doc", "conversation"].includes(source.kind)) return undefined;
  if (target.kind === "conversation") {
    const ref = target.target;
    if (TASK_REF_PATTERN.test(ref) && target.message === undefined) {
      if (source.kind === "board") return hashForBoard(ref, boardScope(source), source.home, source.decisions);
      if (source.kind === "activity") return hashForActivity(ref, base);
      if (source.kind === "conversation" && source.target.startsWith("#")) return hashForChannelTask(source.target, ref);
    }
    if (source.kind === "conversation" && threadOf(ref)?.channel === source.target) return href;
  }
  return detailHash(base, href);
}
