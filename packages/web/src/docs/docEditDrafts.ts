/**
 * Session-scoped unsaved Doc body drafts per Doc reference, paired with the
 * `baseVersion` the editor started from so resuming after others publish newer
 * versions runs through the existing three-way merge and conflict choices rather
 * than overwriting their blocks. Persisted per `actor.id` in `localStorage` and
 * cleared alongside message and Task drafts on sign-out, session expiry, or
 * account switches.
 */

import type { DisposeDraftStoreOptions, DraftStorage, DraftStoreOptions } from "../messages/drafts.ts";
import { SESSION_KEY } from "../session.ts";

export interface DocEditDraft {
  readonly baseVersion: number;
  readonly content: string;
}

interface PersistedDocEditDraft {
  readonly base_version: number;
  readonly content: string;
}

export const DOC_EDIT_DRAFT_STORAGE_PREFIX = "pier.docEditDrafts.";
export const docEditDraftStorageKey = (actorId: string): string => `${DOC_EDIT_DRAFT_STORAGE_PREFIX}${actorId}`;

const defaultBrowserStorage = (): DraftStorage | undefined =>
  typeof localStorage === "undefined" ? undefined : localStorage;

export function clearPersistedDocEditDrafts(
  actorId: string,
  storage: DraftStorage | undefined = defaultBrowserStorage(),
): void {
  if (storage === undefined || actorId === "") return;
  try {
    storage.removeItem(docEditDraftStorageKey(actorId));
  } catch {
    // Storage unavailable.
  }
}

export const sameDocEditDraft = (left: DocEditDraft, right: DocEditDraft): boolean =>
  left.baseVersion === right.baseVersion && left.content === right.content;

const keyOf = (docRef: string): string => docRef.trim().toUpperCase();

const isValidVersion = (value: unknown): value is number =>
  typeof value === "number" && Number.isInteger(value) && value >= 1;

function parsePersistedDocEditDrafts(raw: string | null): Map<string, DocEditDraft> {
  const loaded = new Map<string, DocEditDraft>();
  if (raw === null || raw === "") return loaded;
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return loaded;
    for (const [rawKey, value] of Object.entries(parsed as Record<string, unknown>)) {
      const key = keyOf(rawKey);
      if (key === "" || typeof value !== "object" || value === null) continue;
      const entry = value as Partial<PersistedDocEditDraft>;
      if (!isValidVersion(entry.base_version) || typeof entry.content !== "string") continue;
      loaded.set(key, { baseVersion: entry.base_version, content: entry.content });
    }
  } catch {
    // Malformed storage payload is ignored rather than breaking startup.
  }
  return loaded;
}

function serializeDocEditDrafts(entries: ReadonlyMap<string, DocEditDraft>): string | undefined {
  if (entries.size === 0) return undefined;
  const record: Record<string, PersistedDocEditDraft> = {};
  for (const [key, draft] of entries) {
    record[key] = { base_version: draft.baseVersion, content: draft.content };
  }
  return JSON.stringify(record);
}

export interface DocEditDraftStore {
  get(docRef: string): DocEditDraft | undefined;
  /**
   * Saves `draft` for `docRef`, reading the latest stored map first so edits to
   * other Docs in sibling tabs are preserved.
   */
  set(docRef: string, draft: DocEditDraft): void;
  /**
   * Removes the draft for `docRef` only when its stored `{ baseVersion, content }`
   * still matches `expected`, so a finishing save or discard never erases newer
   * text written after leaving or in another tab.
   */
  clear(docRef: string, expected: DocEditDraft): void;
  /** Monotonic counter incremented whenever drafts in this store or a sibling tab change. */
  getRevision(): number;
  subscribe(listener: () => void): () => void;
  dispose(options?: DisposeDraftStoreOptions): void;
}

export function createDocEditDraftStore(options: DraftStoreOptions = {}): DocEditDraftStore {
  const actorId = options.actorId !== undefined && options.actorId !== "" ? options.actorId : undefined;
  const sessionKey = options.sessionKey !== undefined && options.sessionKey !== "" ? options.sessionKey : undefined;
  const storage = actorId === undefined ? undefined : (options.storage ?? defaultBrowserStorage());
  const storageKey = actorId === undefined ? undefined : docEditDraftStorageKey(actorId);

  const memoryOnly = new Map<string, DocEditDraft>();
  // Keeps entries written or deleted (`null` tombstone) in this tab when `storage` mutations fail under quota or privacy restrictions.
  const unpersisted = new Map<string, DocEditDraft | null>();
  const listeners = new Set<() => void>();
  let revision = 0;
  let disposed = false;

  const notify = (): void => {
    revision += 1;
    for (const listener of listeners) listener();
  };

  const onWindowStorage = (event: StorageEvent): void => {
    if (disposed) return;
    if (event.key === null || event.key === storageKey || event.key === SESSION_KEY) {
      notify();
    }
  };

  const detachStorageListener = (): void => {
    if (typeof window !== "undefined") {
      window.removeEventListener("storage", onWindowStorage);
    }
  };

  const sessionStillMatches = (): boolean => {
    if (sessionKey === undefined || storage === undefined) return true;
    try {
      return storage.getItem(SESSION_KEY) === sessionKey;
    } catch {
      return false;
    }
  };

  const detachAfterExternalSignOut = (): void => {
    disposed = true;
    memoryOnly.clear();
    unpersisted.clear();
  };

  const readCurrentMap = (): Map<string, DocEditDraft> => {
    if (storage === undefined || storageKey === undefined) return memoryOnly;
    let map: Map<string, DocEditDraft>;
    try {
      map = parsePersistedDocEditDrafts(storage.getItem(storageKey));
    } catch {
      map = new Map();
    }
    for (const [key, override] of unpersisted) {
      if (override === null) {
        map.delete(key);
      } else {
        map.set(key, override);
      }
    }
    return map;
  };

  const writeCurrentMap = (map: Map<string, DocEditDraft>, changedKey: string, nextValue: DocEditDraft | undefined): void => {
    if (storage === undefined || storageKey === undefined) return;
    const serialized = serializeDocEditDrafts(map);
    try {
      if (serialized === undefined) {
        storage.removeItem(storageKey);
      } else {
        storage.setItem(storageKey, serialized);
      }
      unpersisted.clear();
    } catch {
      unpersisted.set(changedKey, nextValue ?? null);
    }
  };

  return {
    get(docRef) {
      if (disposed) return undefined;
      if (!sessionStillMatches()) {
        detachAfterExternalSignOut();
        return undefined;
      }
      const key = keyOf(docRef);
      if (key === "") return undefined;
      return readCurrentMap().get(key);
    },
    set(docRef, draft) {
      if (disposed || !isValidVersion(draft.baseVersion)) return;
      if (!sessionStillMatches()) {
        detachAfterExternalSignOut();
        return;
      }
      const key = keyOf(docRef);
      if (key === "") return;
      const map = readCurrentMap();
      const current = map.get(key);
      const entry: DocEditDraft = { baseVersion: draft.baseVersion, content: draft.content };
      if (current !== undefined && sameDocEditDraft(current, entry)) return;
      map.set(key, entry);
      writeCurrentMap(map, key, entry);
      notify();
    },
    clear(docRef, expected) {
      if (disposed) return;
      if (!sessionStillMatches()) {
        detachAfterExternalSignOut();
        return;
      }
      const key = keyOf(docRef);
      if (key === "") return;
      const map = readCurrentMap();
      const current = map.get(key);
      if (current === undefined || !sameDocEditDraft(current, expected)) return;
      map.delete(key);
      writeCurrentMap(map, key, undefined);
      notify();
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
        if (listeners.size === 0) {
          detachStorageListener();
        }
      };
    },
    dispose({ clearPersisted = true }: DisposeDraftStoreOptions = {}) {
      if (disposed) return;
      disposed = true;
      memoryOnly.clear();
      unpersisted.clear();
      if (clearPersisted && storage !== undefined && storageKey !== undefined) {
        try {
          storage.removeItem(storageKey);
        } catch {
          // Storage unavailable.
        }
      }
      notify();
      listeners.clear();
      detachStorageListener();
    },
  };
}
