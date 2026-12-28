/**
 * The drafts of one kind, each an item of its own in `localStorage`: the Doc edit drafts (`docEditDrafts.ts`), the unsent
 * comments and replies of each Doc (`docCommentDrafts.ts`) and what no Doc has yet (`newDocDrafts.ts`). Two pages that
 * write at the same moment both read what was there before, and in one item for all of them the later one undoes what the
 * other wrote. `clear` removes a draft only while it still equals the snapshot the caller finished with.
 *
 * Pages from before T-2245 keep all of one kind in one item. A draft that is there stays there until it is done with: such
 * a page may still be open with it, about to save it, and only sees there that another went on with it or dropped it.
 */

import { DOC_DRAFT_STORAGE_PREFIX, itemsIn } from "../draftStorage.ts";
import type { DisposeDraftStoreOptions, DraftStorage, DraftStoreOptions } from "../messages/drafts.ts";
import { SESSION_KEY, stillSignedIn } from "../session.ts";

export interface DocDraftStore<T> {
  get(docRef: string): T | undefined;
  /** Read the drafts below one key in a single pass over local storage. */
  children(docRef: string): ReadonlyMap<string, T>;
  /** Saves `draft` for `docRef`, whatever is there. */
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
  /** Whether the draft is in the browser, to be found again once this page is closed. */
  persisted(docRef: string): boolean;
  /**
   * The browser still has this draft as it was before, which is not so any more (`DocDraftCodec.outdated`), and can
   * neither correct nor remove it.
   */
  misleads(docRef: string): boolean;
  /** False once the page signed out or another sign-in took over: nothing is written for this one any more. */
  inUse(): boolean;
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
  /**
   * What the entry the browser still has must become when there is no room for `next`, so that it says nothing untrue
   * once this page is gone; undefined when it may stay. It must not take more room than that entry.
   */
  outdated?(kept: T, next: T): T | undefined;
}

export interface DocDraftStoreOptions extends DraftStoreOptions {
  readonly storage?: (DraftStorage & Pick<Storage, "length" | "key">) | undefined;
}

const defaultBrowserStorage = (): Storage | undefined =>
  typeof localStorage === "undefined" ? undefined : localStorage;

const keyOf = (docRef: string): string => docRef.trim().toUpperCase();

/** Where the drafts of one kind are, for one person. */
export interface DocDraftPlaces {
  /** What the names of their items go on with after the person, before what each belongs to. */
  readonly kind: string;
  /** Before the person, the item that pages from before keep them all in. */
  readonly before?: string;
}

export function createDocDraftStore<T>(
  { kind, before }: DocDraftPlaces,
  codec: DocDraftCodec<T>,
  options: DocDraftStoreOptions = {},
): DocDraftStore<T> {
  const actorId = options.actorId !== undefined && options.actorId !== "" ? options.actorId : undefined;
  const sessionKey = options.sessionKey !== undefined && options.sessionKey !== "" ? options.sessionKey : undefined;
  const storage = actorId === undefined ? undefined : (options.storage ?? defaultBrowserStorage());
  const itemPrefix = `${DOC_DRAFT_STORAGE_PREFIX}${actorId ?? ""}:${kind}`;
  const allBefore = before === undefined ? undefined : `${before}${actorId ?? ""}`;

  const memoryOnly = new Map<string, T>();
  // Keeps entries written or deleted (`value` undefined) in this tab when `storage` mutations fail under quota or privacy
  // restrictions, with what `storage` has in their place.
  const unpersisted = new Map<string, { readonly value: T | undefined; readonly over: T | undefined }>();
  const listeners = new Set<() => void>();
  let revision = 0;
  let disposed = false;

  const notify = (): void => {
    revision += 1;
    for (const listener of listeners) listener();
  };

  const onWindowStorage = (event: StorageEvent): void => {
    if (disposed) return;
    if (event.key === null || event.key === SESSION_KEY || event.key === allBefore || event.key.startsWith(itemPrefix)) notify();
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

  const itemOf = (key: string): string => `${itemPrefix}${key}`;

  const equal = (left: T | undefined, right: T | undefined): boolean =>
    left === undefined || right === undefined ? left === right : codec.same(left, right);

  /** The drafts in one item, by what they belong to. What cannot be read is ignored rather than breaking startup. */
  const draftsIn = (disk: DraftStorage, name: string): Map<string, T> => {
    const drafts = new Map<string, T>();
    const raw = disk.getItem(name);
    if (raw === null) return drafts;
    try {
      const parsed = JSON.parse(raw) as unknown;
      if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return drafts;
      for (const [rawKey, value] of Object.entries(parsed as Record<string, unknown>)) {
        const key = keyOf(rawKey);
        if (key === "" || typeof value !== "object" || value === null) continue;
        const draft = codec.parse(value);
        if (draft !== undefined) drafts.set(key, draft);
      }
    } catch {
      // Malformed.
    }
    return drafts;
  };

  /** Puts `next` in the item, beside what else is there. */
  const writeIn = (disk: DraftStorage, name: string, key: string, next: T | undefined): void => {
    const drafts = draftsIn(disk, name);
    if (next === undefined) drafts.delete(key);
    else drafts.set(key, next);
    if (drafts.size === 0) disk.removeItem(name);
    else disk.setItem(name, JSON.stringify(Object.fromEntries([...drafts].map(([each, draft]) => [each, codec.serialize(draft)]))));
  };

  /** The draft of `key`, and the item that has it or is to have it. */
  const find = (disk: DraftStorage, key: string): { readonly name: string; readonly draft: T | undefined } => {
    const own = { name: itemOf(key), draft: draftsIn(disk, itemOf(key)).get(key) };
    if (own.draft !== undefined || allBefore === undefined) return own;
    const draft = draftsIn(disk, allBefore).get(key);
    return draft === undefined ? own : { name: allBefore, draft };
  };

  const read = (key: string): T | undefined => {
    if (storage === undefined) return memoryOnly.get(key);
    const mine = unpersisted.get(key);
    let stored: T | undefined;
    try {
      stored = find(storage, key).draft;
    } catch {
      return mine?.value;
    }
    if (mine === undefined) return stored;
    if (equal(stored, mine.over)) return mine.value;
    // Another tab wrote it since, and could: that is the draft now.
    unpersisted.delete(key);
    return stored;
  };

  const put = (disk: DraftStorage, key: string, next: T | undefined): void => {
    writeIn(disk, find(disk, key).name, key, next);
    unpersisted.delete(key);
  };

  const write = (key: string, next: T | undefined): void => {
    if (storage === undefined) {
      if (next === undefined) memoryOnly.delete(key);
      else memoryOnly.set(key, next);
      return;
    }
    try {
      put(storage, key, next);
    } catch {
      if (next !== undefined) correct(storage, key, next);
      let over: T | undefined;
      try {
        over = find(storage, key).draft;
      } catch {
        // Storage unavailable.
      }
      unpersisted.set(key, { value: next, over });
      return;
    }
    for (const each of unpersisted.keys()) {
      const value = read(each);
      if (!unpersisted.has(each)) continue;
      try {
        put(storage, each, value);
      } catch {
        // There is still no room for it.
      }
    }
  };

  const correct = (disk: DraftStorage, key: string, next: T): void => {
    try {
      const { name, draft } = find(disk, key);
      const instead = draft === undefined ? undefined : codec.outdated?.(draft, next);
      if (instead === undefined) return;
      try {
        writeIn(disk, name, key, instead);
      } catch {
        // Better none than one that is not so.
        writeIn(disk, name, key, undefined);
      }
    } catch {
      // Storage unavailable.
    }
  };

  /** Every key with a draft. */
  const keys = (): ReadonlySet<string> => {
    const found = new Set([...memoryOnly.keys(), ...unpersisted.keys()]);
    if (storage === undefined) return found;
    try {
      if (allBefore !== undefined) for (const key of draftsIn(storage, allBefore).keys()) found.add(key);
      for (const name of itemsIn(storage)) if (name.startsWith(itemPrefix)) found.add(name.slice(itemPrefix.length));
    } catch {
      // Storage unavailable.
    }
    return found;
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

  return {
    get(docRef) {
      const key = usableKey(docRef);
      return key === undefined ? undefined : read(key);
    },
    children(docRef) {
      const key = usableKey(docRef);
      const result = new Map<string, T>();
      if (key !== undefined) {
        const prefix = `${key}:`;
        for (const name of keys()) {
          const draft = name.startsWith(prefix) ? read(name) : undefined;
          if (draft !== undefined) result.set(name.slice(prefix.length), draft);
        }
      }
      return result;
    },
    set(docRef, draft) {
      if (codec.invalid?.(draft) === true) return;
      const key = usableKey(docRef);
      if (key === undefined || equal(read(key), draft)) return;
      write(key, draft);
      notify();
    },
    clear(docRef, expected) {
      const key = usableKey(docRef);
      if (key === undefined || !equal(read(key), expected)) return;
      write(key, undefined);
      notify();
    },
    swap(docRef, expected, next) {
      const key = usableKey(docRef);
      if (key === undefined) return true;
      const current = read(key);
      if (equal(current, next)) return true;
      if (!equal(current, expected) || (next !== undefined && codec.invalid?.(next) === true)) return false;
      write(key, next);
      notify();
      return true;
    },
    holds(docRef, expected) {
      const key = usableKey(docRef);
      return key === undefined || equal(read(key), expected);
    },
    persisted(docRef) {
      const key = usableKey(docRef);
      if (key === undefined || storage === undefined) return false;
      if (unpersisted.has(key)) read(key);
      return !unpersisted.has(key);
    },
    misleads(docRef) {
      const key = usableKey(docRef);
      if (key === undefined || !unpersisted.has(key)) return false;
      read(key);
      const { value, over } = unpersisted.get(key) ?? {};
      return value !== undefined && over !== undefined && codec.outdated?.(over, value) !== undefined;
    },
    inUse: () => !disposed && sessionStillMatches(),
    getRevision: () => revision,
    subscribe(listener) {
      if (disposed) return () => {};
      const wasEmpty = listeners.size === 0;
      listeners.add(listener);
      if (wasEmpty && storage !== undefined && typeof window !== "undefined") {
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
      if (clearPersisted && storage !== undefined) {
        try {
          for (const name of itemsIn(storage)) if (name === allBefore || name.startsWith(itemPrefix)) storage.removeItem(name);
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
