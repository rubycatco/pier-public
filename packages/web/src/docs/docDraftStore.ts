/**
 * A per-Doc draft map persisted per `actor.id` in `localStorage`, shared by the
 * Doc edit drafts (`docEditDrafts.ts`) and the unsent new comment of each Doc
 * (`docCommentDrafts.ts`). Every write reads the stored map first so drafts of
 * other Docs written in sibling tabs survive, and `clear` removes an entry only
 * while it still equals the snapshot the caller finished with.
 */

import type { DisposeDraftStoreOptions, DraftStorage, DraftStoreOptions } from "../messages/drafts.ts";
import { SESSION_KEY, stillSignedIn } from "../session.ts";

export interface DocDraftStore<T> {
  get(docRef: string): T | undefined;
  /** Read the drafts below one key in a single pass over local storage. */
  children(docRef: string): ReadonlyMap<string, T>;
  /** Saves `draft` for `docRef`, reading the latest stored map first so drafts of other Docs in sibling tabs are preserved. */
  set(docRef: string, draft: T): void;
  /**
   * Removes the draft for `docRef` only when it still equals `expected`, so a
   * finishing save or discard never erases newer text written meanwhile or in another tab.
   */
  clear(docRef: string, expected: T): void;
  /**
   * Puts `next` in place of `expected`, `undefined` for no draft, and says whether the draft is `next` now. When it was
   * no longer `expected`, someone else wrote it meanwhile, in another tab or in another place on the page: it stays.
   */
  swap(docRef: string, expected: T | undefined, next: T | undefined): boolean;
  /** The draft is still `expected`, or this store is no longer in use and there is nothing left to protect. */
  holds(docRef: string, expected: T | undefined): boolean;
  /** Monotonic counter incremented whenever drafts in this store or a sibling tab change. */
  getRevision(): number;
  subscribe(listener: () => void): () => void;
  dispose(options?: DisposeDraftStoreOptions): void;
}

export interface DocDraftCodec<T> {
  /** Returns the draft stored under one Doc, or `undefined` for an entry to skip. */
  parse(value: unknown): T | undefined;
  serialize(draft: T): unknown;
  same(left: T, right: T): boolean;
  /** A draft that `set` refuses to store. */
  invalid?(draft: T): boolean;
}

export const defaultBrowserStorage = (): DraftStorage | undefined =>
  typeof localStorage === "undefined" ? undefined : localStorage;

export function clearPersistedDocDrafts(storageKey: string, storage: DraftStorage | undefined = defaultBrowserStorage()): void {
  if (storage === undefined) return;
  try {
    storage.removeItem(storageKey);
  } catch {
    // Storage unavailable.
  }
}

const keyOf = (docRef: string): string => docRef.trim().toUpperCase();

function parseMap<T>(raw: string | null, codec: DocDraftCodec<T>): Map<string, T> {
  const loaded = new Map<string, T>();
  if (raw === null || raw === "") return loaded;
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return loaded;
    for (const [rawKey, value] of Object.entries(parsed as Record<string, unknown>)) {
      const key = keyOf(rawKey);
      if (key === "" || typeof value !== "object" || value === null) continue;
      const draft = codec.parse(value);
      if (draft !== undefined) loaded.set(key, draft);
    }
  } catch {
    // Malformed storage payload is ignored rather than breaking startup.
  }
  return loaded;
}

function serializeMap<T>(entries: ReadonlyMap<string, T>, codec: DocDraftCodec<T>): string | undefined {
  if (entries.size === 0) return undefined;
  const record: Record<string, unknown> = {};
  for (const [key, draft] of entries) record[key] = codec.serialize(draft);
  return JSON.stringify(record);
}

export function createDocDraftStore<T>(
  storagePrefix: string,
  codec: DocDraftCodec<T>,
  options: DraftStoreOptions = {},
): DocDraftStore<T> {
  const actorId = options.actorId !== undefined && options.actorId !== "" ? options.actorId : undefined;
  const sessionKey = options.sessionKey !== undefined && options.sessionKey !== "" ? options.sessionKey : undefined;
  const storage = actorId === undefined ? undefined : (options.storage ?? defaultBrowserStorage());
  const storageKey = actorId === undefined ? undefined : `${storagePrefix}${actorId}`;

  const memoryOnly = new Map<string, T>();
  // Keeps entries written or deleted (`null` tombstone) in this tab when `storage` mutations fail under quota or privacy restrictions.
  const unpersisted = new Map<string, T | null>();
  const listeners = new Set<() => void>();
  let revision = 0;
  let disposed = false;

  const notify = (): void => {
    revision += 1;
    for (const listener of listeners) listener();
  };

  const onWindowStorage = (event: StorageEvent): void => {
    if (disposed) return;
    if (event.key === null || event.key === storageKey || event.key === SESSION_KEY) notify();
  };

  const detachStorageListener = (): void => {
    if (typeof window !== "undefined") window.removeEventListener("storage", onWindowStorage);
  };

  const sessionStillMatches = (): boolean => {
    if (sessionKey === undefined || storage === undefined) return true;
    return stillSignedIn(sessionKey, actorId, storage);
  };

  const detachAfterExternalSignOut = (): void => {
    disposed = true;
    memoryOnly.clear();
    unpersisted.clear();
  };

  const readCurrentMap = (): Map<string, T> => {
    if (storage === undefined || storageKey === undefined) return memoryOnly;
    let map: Map<string, T>;
    try {
      map = parseMap(storage.getItem(storageKey), codec);
    } catch {
      map = new Map();
    }
    for (const [key, override] of unpersisted) {
      if (override === null) map.delete(key);
      else map.set(key, override);
    }
    return map;
  };

  const writeCurrentMap = (map: Map<string, T>, changedKey: string, nextValue: T | undefined): void => {
    if (storage === undefined || storageKey === undefined) return;
    const serialized = serializeMap(map, codec);
    try {
      if (serialized === undefined) storage.removeItem(storageKey);
      else storage.setItem(storageKey, serialized);
      unpersisted.clear();
    } catch {
      unpersisted.set(changedKey, nextValue ?? null);
    }
  };

  /** The key to act on, or `undefined` when this store no longer belongs to the signed-in session. */
  const usableKey = (docRef: string): string | undefined => {
    if (disposed) return undefined;
    if (!sessionStillMatches()) {
      detachAfterExternalSignOut();
      return undefined;
    }
    const key = keyOf(docRef);
    return key === "" ? undefined : key;
  };

  const equal = (left: T | undefined, right: T | undefined): boolean =>
    left === undefined || right === undefined ? left === right : codec.same(left, right);

  return {
    get(docRef) {
      const key = usableKey(docRef);
      return key === undefined ? undefined : readCurrentMap().get(key);
    },
    children(docRef) {
      const key = usableKey(docRef);
      const result = new Map<string, T>();
      if (key !== undefined) {
        const prefix = `${key}:`;
        for (const [name, draft] of readCurrentMap()) {
          if (name.startsWith(prefix)) result.set(name.slice(prefix.length), draft);
        }
      }
      return result;
    },
    set(docRef, draft) {
      if (codec.invalid?.(draft) === true) return;
      const key = usableKey(docRef);
      if (key === undefined) return;
      const map = readCurrentMap();
      const current = map.get(key);
      if (current !== undefined && codec.same(current, draft)) return;
      map.set(key, draft);
      writeCurrentMap(map, key, draft);
      notify();
    },
    clear(docRef, expected) {
      const key = usableKey(docRef);
      if (key === undefined) return;
      const map = readCurrentMap();
      const current = map.get(key);
      if (current === undefined || !codec.same(current, expected)) return;
      map.delete(key);
      writeCurrentMap(map, key, undefined);
      notify();
    },
    swap(docRef, expected, next) {
      const key = usableKey(docRef);
      if (key === undefined) return true;
      const map = readCurrentMap();
      const current = map.get(key);
      if (equal(current, next)) return true;
      if (!equal(current, expected) || (next !== undefined && codec.invalid?.(next) === true)) return false;
      if (next === undefined) map.delete(key);
      else map.set(key, next);
      writeCurrentMap(map, key, next);
      notify();
      return true;
    },
    holds(docRef, expected) {
      const key = usableKey(docRef);
      return key === undefined || equal(readCurrentMap().get(key), expected);
    },
    getRevision: () => revision,
    subscribe(listener) {
      if (disposed) return () => {};
      const wasEmpty = listeners.size === 0;
      listeners.add(listener);
      if (wasEmpty && storageKey !== undefined && typeof window !== "undefined") {
        window.addEventListener("storage", onWindowStorage);
      }
      return () => {
        listeners.delete(listener);
        if (listeners.size === 0) detachStorageListener();
      };
    },
    dispose({ clearPersisted = true }: DisposeDraftStoreOptions = {}) {
      if (disposed) return;
      disposed = true;
      memoryOnly.clear();
      unpersisted.clear();
      if (clearPersisted && storageKey !== undefined) clearPersistedDocDrafts(storageKey, storage);
      notify();
      listeners.clear();
      detachStorageListener();
    },
  };
}
