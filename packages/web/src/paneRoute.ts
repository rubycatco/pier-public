import { HANDLE_PATTERN, TASK_REF_PATTERN, UUID_PATTERN } from "@pier/shared/protocol";

import { splitHashQuery } from "./routeHash.ts";
import {
  boardScope, hashForActivity, hashForBoard, hashForChannelTask, hashForTarget, placeFromHash, streamOf, threadOf, type Place,
} from "./routes.ts";

type Destination = Extract<Place, { kind: "doc" | "conversation" }>;

export type ManagePane = { readonly kind: "computer" | "limits" | "agent"; readonly id: string };

export type TodayPanel = "week" | "usage" | "requests" | "computers" | "done" | "merged" | "moving" | `hour-${number}`;

export const todayPaneHash = (base: string, panel: TodayPanel) => withField(base, "pane", panel);

function todayPanel(value: string | null): TodayPanel | undefined {
  if (value && /^(?:week|usage|requests|computers|done|merged|moving|hour-(?:[0-9]|1[0-9]|2[0-4]))$/.test(value)) {
    return value as TodayPanel;
  }
  return undefined;
}

export interface PaneRoute {
  readonly today?: TodayPanel;
  readonly manage?: ManagePane;
  /** Where closing a directly opened link leads. */
  readonly base: string;
  readonly task: string | undefined;
  /** An Activity item or a reference for which the source page has no dedicated query parameter. */
  readonly detail: Destination | undefined;
  readonly trace: string | undefined;
  readonly withoutTrace: string;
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

export const traceHash = (hash: string, id: string): string => withField(hash, "trace", id);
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
  const field = params.get("pane");
  const today = place?.kind === "today" && todayPanel(field);
  if (place?.kind === "manage" || (place?.kind === "today" && (today || managePane(field)))) {
    const manage = managePane(field);
    return {
      base: withField(hash, "pane", undefined), withoutTrace: hash, open: Boolean(manage || today), ...(today && { today }),
      detail: undefined, task: undefined, trace: undefined, ...(manage && { manage }),
    };
  }
  const supported = place?.kind === "today" || place?.kind === "board" || place?.kind === "activity" || place?.kind === "conversation" ||
    place?.kind === "debug" || place?.kind === "doc";
  const id = params.get("trace");
  const trace = supported && id && UUID_PATTERN.test(id) ? id : undefined;
  const withoutTrace = trace ? withField(hash, "trace", undefined) : hash;
  const task = supported && "taskRef" in place ? place.taskRef : undefined;
  const native = place?.kind === "conversation" && (place.details || threadOf(place.target) !== undefined);
  const detail = supported && !task && !native ? destination(params.get("pane")) : undefined;
  const base = place?.kind === "conversation" && (native || task)
    ? hashForTarget(streamOf(place.target))
    : task ? (place?.kind === "board" ? hashForBoard(undefined, boardScope(place), place.home) : path) : detail ? withField(withoutTrace, "pane", undefined) : withoutTrace;
  if (detail?.kind === "conversation" && TASK_REF_PATTERN.test(detail.target) && !detail.message && detail.view === undefined) {
    return { base, task: detail.target.toUpperCase(), detail: undefined, trace, withoutTrace, open: true };
  }
  return { base, task, detail, trace, withoutTrace, open: Boolean(native || task || detail || trace) };
}

/** Keep the existing Task and thread links wherever the source page already understands them. */
export function paneHref(base: string, href: string): string | undefined {
  const source = placeFromHash(base);
  if (source?.kind === "today" && placeFromHash(href)?.kind === "today") {
    const { manage, today } = paneRoute(href);
    if (manage) return managePaneHash(base, manage.kind, manage.id);
    if (today) return todayPaneHash(base, today);
    return undefined;
  }
  if (source?.kind === "manage") {
    const panel = paneRoute(href).manage;
    return panel ? managePaneHash(base, panel.kind, panel.id) : undefined;
  }
  const target = destination(href.startsWith("#/") ? href.slice(1) : null);
  if (!target || !source || !["today", "board", "activity", "doc", "conversation", "debug"].includes(source.kind)) return undefined;
  if (target.kind === "conversation") {
    const ref = target.target;
    if (TASK_REF_PATTERN.test(ref) && target.message === undefined && target.view === undefined) {
      if (source.kind === "board") return hashForBoard(ref, boardScope(source), source.home);
      if (source.kind === "activity") return hashForActivity(ref, base);
      if (source.kind === "conversation" && source.target.startsWith("#")) return hashForChannelTask(source.target, ref);
    }
    if (source.kind === "conversation" && threadOf(ref)?.channel === source.target) return href;
  }
  return detailHash(base, href);
}
