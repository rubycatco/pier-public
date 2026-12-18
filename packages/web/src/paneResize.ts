/**
 * What every drag handle between two panes shares (`ui/ResizeHandle.tsx`): the width a drag or an arrow key asks
 * for, and a width kept in `localStorage` that every pane showing it follows. Each pane clamps the width to its own
 * room; this module only moves it and keeps it.
 */

export type WidthStorage = Pick<Storage, "getItem" | "setItem" | "removeItem">;

/** Which way the resized pane grows: one anchored on the right (a side panel, a reply column) grows as its handle moves left. */
export type Grows = "left" | "right";

/** The width asked for by moving the handle from `startX` to `x`, before the pane clamps it. */
export function draggedWidth(startWidth: number, startX: number, x: number, grows: Grows): number {
  return startWidth + (grows === "left" ? startX - x : x - startX);
}

/** `ArrowLeft` and `ArrowRight` move the handle by `step` that way; any other key asks for nothing. */
export function steppedWidth(width: number, key: string, grows: Grows, step: number): number | undefined {
  if (key !== "ArrowLeft" && key !== "ArrowRight") return undefined;
  return width + ((key === "ArrowLeft") === (grows === "left") ? step : -step);
}

export interface WidthSpec {
  /** The `localStorage` key. */
  readonly key: string;
  /** The least width ever kept; a smaller saved value comes back as this. */
  readonly min: number;
  /** The most ever kept, whatever the screen. */
  readonly max: number;
}

function defaultStorage(): WidthStorage | undefined {
  try {
    return globalThis.localStorage;
  } catch {
    return undefined;
  }
}

const normalize = (spec: WidthSpec, width: number): number => Math.min(spec.max, Math.max(spec.min, Math.round(width)));

/** The saved width, or `undefined` when none is saved, it is not a positive number, or storage is unavailable. */
export function loadWidth(spec: WidthSpec, storage: WidthStorage | undefined = defaultStorage()): number | undefined {
  let raw: string | null | undefined;
  try {
    raw = storage?.getItem(spec.key);
  } catch {
    return undefined;
  }
  if (raw == null || raw.trim() === "") return undefined;
  const parsed = Number(raw);
  return Number.isFinite(parsed) && parsed > 0 ? normalize(spec, parsed) : undefined;
}

export interface WidthStore {
  get(): number | undefined;
  set(width: number): void;
  /** Forgets the chosen width, so the pane returns to its default. */
  reset(): void;
  subscribe(listener: () => void): () => void;
}

/**
 * One chosen width for every pane of a kind, saved as it changes. A browser that refuses storage still keeps the
 * width for this visit.
 */
export function createWidthStore(spec: WidthSpec, storage: WidthStorage | undefined = defaultStorage()): WidthStore {
  let width = loadWidth(spec, storage);
  const listeners = new Set<() => void>();
  const change = (next: number | undefined): void => {
    if (next === width) return;
    width = next;
    for (const listener of listeners) listener();
  };
  return {
    get: () => width,
    set(next) {
      if (!Number.isFinite(next)) return;
      const normalized = normalize(spec, next);
      try {
        storage?.setItem(spec.key, String(normalized));
      } catch {
        // Private browsing or a full quota: the width still holds until the page reloads.
      }
      change(normalized);
    },
    reset() {
      try {
        storage?.removeItem(spec.key);
      } catch {
        // Nothing saved can be read back either.
      }
      change(undefined);
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
}
