/**
 * Which Tasks named in the texts on screen need their mark, and the mark each has (T-1755). A Doc can name a hundred
 * Tasks: only those near the screen are asked about, together, and a number draws again only when its own mark changes.
 */

import type { TaskDto } from "@pier/shared/protocol";

import { isClosed } from "./board.ts";
import { freshestTasks, type HeldTasks } from "./freshest.ts";
import { requestsNow } from "./requestNow.ts";
import type { ShortLine } from "./shortLine.ts";

/** What a Task's stub shows of how it stands. */
export interface RefMark extends Pick<ShortLine, "mark" | "tone"> {
  /** The requests (`waiting_event_id`) that wait on the reader, when some do: a Doc answers those in place. */
  readonly requests?: readonly string[] | undefined;
}

/** Of a request without an id nothing could tell whether it is still the one the reader saw, so it is answered on the Task. */
export function refMark(task: Parameters<typeof requestsNow>[0], { mark, tone }: Pick<ShortLine, "mark" | "tone">, me: string): RefMark {
  const requests = mark === "you" ? requestsNow(task, [], me).others : [];
  return { mark, tone, ...(requests.length > 0 ? { requests } : {}) };
}

export interface RefMarks {
  /** Counts `element`, which names `ref`, while it is near the screen. Returns what stops it. */
  watch(element: Element, ref: string): () => void;
  subscribe(ref: string, listener: () => void): () => void;
  /** Undefined until it is known, and for a Task the reader cannot see. */
  markOf(ref: string): RefMark | undefined;
  subscribeNear(listener: () => void): () => void;
  /** The references near the screen, sorted; the same array until they change. */
  near(): readonly string[];
  /** Marks not in `marks` stay as they were: a number that left the screen keeps its last one. */
  publish(marks: ReadonlyMap<string, RefMark>): void;
}

/** How far off the screen a number may be to be asked about, so that its mark is there when it scrolls in. */
const AHEAD = "400px";
/** Numbers that come near within this time are asked about together. */
const SETTLE_MS = 120;

export function createRefMarks(): RefMarks {
  const marks = new Map<string, RefMark>();
  const listeners = new Map<string, Set<() => void>>();
  const nearListeners = new Set<() => void>();
  const refs = new WeakMap<Element, string>();
  const shown = new Set<Element>();
  let near: readonly string[] = [];
  let timer: ReturnType<typeof setTimeout> | undefined;

  const settle = () => {
    timer = undefined;
    const next = [...new Set([...shown].map((element) => refs.get(element)!))].toSorted();
    if (next.join() === near.join()) return;
    near = next;
    for (const listener of nearListeners) listener();
  };
  const changed = () => {
    timer ??= setTimeout(settle, SETTLE_MS);
  };
  let observer: IntersectionObserver | undefined;
  const observe = () => {
    observer ??= new IntersectionObserver((entries) => {
      for (const { target, isIntersecting } of entries) {
        if (isIntersecting) shown.add(target);
        else shown.delete(target);
      }
      changed();
      // `scrollMargin` reaches past the edge of a list that scrolls inside the page; where it is not known it is ignored.
    }, { rootMargin: AHEAD, scrollMargin: AHEAD } as IntersectionObserverInit);
    return observer;
  };

  return {
    watch(element, ref) {
      if (typeof IntersectionObserver === "undefined") return () => undefined;
      refs.set(element, ref);
      observe().observe(element);
      return () => {
        observer?.unobserve(element);
        if (shown.delete(element)) changed();
      };
    },
    subscribe(ref, listener) {
      const held = listeners.get(ref) ?? new Set();
      listeners.set(ref, held.add(listener));
      return () => {
        held.delete(listener);
        if (held.size === 0 && listeners.get(ref) === held) listeners.delete(ref);
      };
    },
    markOf: (ref) => marks.get(ref),
    subscribeNear(listener) {
      nearListeners.add(listener);
      return () => nearListeners.delete(listener);
    },
    near: () => near,
    publish(next) {
      for (const [ref, mark] of next) {
        const held = marks.get(ref);
        if (held?.mark === mark.mark && held.tone === mark.tone && held.requests?.join() === mark.requests?.join()) continue;
        marks.set(ref, mark);
        for (const listener of listeners.get(ref) ?? []) listener();
      }
    },
  };
}

/** A list of whole Tasks the page holds. `renewed` when the page reads it again by itself as Tasks change. */
export interface HeldList extends HeldTasks {
  readonly renewed: boolean;
}

/**
 * Of the Tasks named in `near`: the ones held, as the list fetched last has them, and which to ask the server about.
 * A closed Task seldom changes, so any copy will do; an open one is asked about while no list that renews itself has it.
 */
export function heldFor(near: readonly string[], lists: readonly HeldList[], missing: ReadonlySet<string>): { readonly held: ReadonlyMap<string, TaskDto>; readonly ask: readonly string[] } {
  const all = freshestTasks(lists);
  const renewed = freshestTasks(lists.filter((list) => list.renewed));
  const held = new Map<string, TaskDto>();
  const ask: string[] = [];
  for (const ref of near) {
    // A list that renews itself is right about an open Task, even where an older copy says it is closed.
    const task = renewed.get(ref) ?? all.get(ref);
    if (task !== undefined) held.set(ref, task);
    if (task === undefined ? !missing.has(ref) : !isClosed(task.status) && !renewed.has(ref)) ask.push(ref);
  }
  return { held, ask };
}

/** What the server said about the Tasks near the screen that no list of the page holds. */
export interface AskedTasks {
  readonly tasks: readonly TaskDto[];
  /** Asked about and not given: there is no such Task, or the reader cannot see it. */
  readonly missing: readonly string[];
  /** Since when the closed and the missing ones are taken as they were. */
  readonly settledAt: number;
}

/**
 * The page hears that some Task changed, never which. Asking about every finished Task of a long Doc each time would be
 * a hundred for one, so one that was opened again since may look finished for this long.
 */
export const SETTLED_FOR_MS = 5 * 60_000;

/** What to keep of `before`, and which Tasks to ask about now. `changed` when some Task changed since it was read. */
export function nextRead(near: readonly string[], before: AskedTasks | undefined, lists: readonly HeldList[], changed: boolean, now: number): { readonly kept: AskedTasks; readonly ask: readonly string[] } {
  if (before === undefined || (changed && now - before.settledAt >= SETTLED_FOR_MS)) {
    // A list the page has stopped reading may be older than that too.
    const { ask } = heldFor(near, before === undefined ? lists : lists.filter(({ renewed }) => renewed), new Set());
    return { kept: { tasks: [], missing: [], settledAt: now }, ask };
  }
  const kept = changed ? { ...before, tasks: before.tasks.filter(({ status }) => isClosed(status)) } : before;
  return { kept, ask: heldFor(near, [...lists, { data: kept, dataUpdatedAt: 0, renewed: !changed }], new Set(kept.missing)).ask };
}
