import { HANDLE_PATTERN, TASK_REF_PATTERN, UUID_PATTERN } from "@pier/shared/protocol";

import { splitHashQuery } from "./routeHash.ts";
import {
  boardScope, hashForActivity, hashForBoard, hashForChannelTask, hashForTarget, placeFromHash, streamOf, threadOf, type Place,
} from "./routes.ts";

type Destination = Extract<Place, { kind: "doc" | "conversation" }>;

export type ManagePane = { readonly kind: "computer" | "limits" | "agent"; readonly id: string };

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

function managePane(value: string | null): ManagePane | undefined {
  if (!value) return undefined;
  const [kind, id, extra] = value.split(":");
  if (!id || extra !== undefined) return undefined;
  if (kind === "agent" && HANDLE_PATTERN.test(id)) return { kind, id };
  if ((kind === "computer" || kind === "limits") && UUID_PATTERN.test(id)) return { kind, id };
  return undefined;
}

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
  if (place?.kind === "manage") {
    const manage = managePane(params.get("pane"));
    return { base: withField(hash, "pane", undefined), open: Boolean(manage), detail: undefined, task: undefined, ...(manage && { manage }) };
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
        ? hashForBoard(undefined, boardScope(place), place.home)
        // The Threads page's All stays All under a Task (T-1241).
        : place?.kind === "activity" ? hashForActivity(undefined, hash) : path
      : detail ? withField(hash, "pane", undefined) : hash;
  if (detail?.kind === "conversation" && TASK_REF_PATTERN.test(detail.target) && !detail.message) {
    return { base, task: detail.target.toUpperCase(), detail: undefined, open: true };
  }
  return { base, task, detail, open: Boolean(native || task || detail) };
}

/**
 * Whether going from the page at `before` to the one at `after` stays on the same page, so the pane beside it keeps
 * how it was shown (side by side, floating or maximized): the same base, or the Threads page's Unread and All (T-1241).
 */
export function samePaneSource(before: string, after: string): boolean {
  if (before === after) return true;
  const [from, to] = [placeFromHash(before), placeFromHash(after)];
  return from?.kind === "activity" && to?.kind === "activity" && from.threads === true && to.threads === true;
}

/** Keep the existing Task and thread links wherever the source page already understands them. */
export function paneHref(base: string, href: string): string | undefined {
  const source = placeFromHash(base);
  if (source?.kind === "manage") {
    const panel = paneRoute(href).manage;
    return panel ? managePaneHash(base, panel.kind, panel.id) : undefined;
  }
  const target = destination(href.startsWith("#/") ? href.slice(1) : null);
  if (!target || !source || !["board", "activity", "doc", "conversation"].includes(source.kind)) return undefined;
  if (target.kind === "conversation") {
    const ref = target.target;
    if (TASK_REF_PATTERN.test(ref) && target.message === undefined) {
      if (source.kind === "board") return hashForBoard(ref, boardScope(source), source.home);
      if (source.kind === "activity") return hashForActivity(ref, base);
      if (source.kind === "conversation" && source.target.startsWith("#")) return hashForChannelTask(source.target, ref);
    }
    if (source.kind === "conversation" && threadOf(ref)?.channel === source.target) return href;
  }
  return detailHash(base, href);
}
