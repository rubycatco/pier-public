/**
 * Unsent text and send/upload state in the message boxes of one signed-in
 * session, kept in memory while the user switches between channels, threads and
 * other screens and mirrored per `actor.id` into `localStorage` so background
 * process eviction on iOS or a lost response before a retry neither drops what
 * was being written nor loses its idempotency key.
 */

import { DRAFT_STORAGE_PREFIX } from "../draftStorage.ts";
import { stillSignedIn } from "../session.ts";
import { canSubmitDraft, draftContent, hasLocalFiles, oversize, savedFiles, type DraftFile, type ReadyFile, type Upload } from "./draftFiles.ts";
import { nextAttempt, randomKey, type SendAttempt } from "./sendAttempt.ts";

export interface Draft {
  readonly text: string;
  readonly sending: boolean;
  readonly files: readonly DraftFile[];
  readonly problem: string | undefined;
  readonly attempt: SendAttempt | undefined;
  /** Human-readable target label (e.g. `#ops` or `#ops:5`) for UUID-keyed drafts shown in the offline shell. */
  readonly label?: string | undefined;
}

export const EMPTY_DRAFT: Draft = {
  text: "",
  sending: false,
  files: [],
  problem: undefined,
  attempt: undefined,
};

const isEmpty = (draft: Draft): boolean =>
  draft.text === "" && !draft.sending && draft.files.length === 0 && draft.problem === undefined && draft.attempt === undefined;

export type DraftStorage = Pick<Storage, "getItem" | "setItem" | "removeItem">;

export interface DraftStoreOptions {
  readonly actorId?: string | undefined;
  /**
   * Session key this store was opened under. If another tab signs out or switches
   * accounts (`pier.sessionKey` changes or disappears), late callbacks in this tab
   * refuse to write cleared drafts back into storage.
   */
  readonly sessionKey?: string | undefined;
  readonly storage?: DraftStorage | undefined;
}

export interface DisposeDraftStoreOptions {
  /** Pass false when leaving a page. Only explicit sign-out and account changes erase saved drafts. */
  readonly clearPersisted?: boolean | undefined;
}

export const draftStorageKey = (actorId: string): string => `${DRAFT_STORAGE_PREFIX}${actorId}`;

const defaultBrowserStorage = (): DraftStorage | undefined =>
  typeof localStorage === "undefined" ? undefined : localStorage;

interface PersistedDraftEntry {
  readonly files?: readonly ReadyFile[];
  readonly text: string;
  readonly attempt?: SendAttempt | undefined;
  readonly label?: string | undefined;
  /**
   * The draft moved to this target, its channel renamed (`adopt`): another tab that still shows the old target
   * follows it there. A page from before reads it as an empty draft and skips it.
   */
  readonly moved_to?: string | undefined;
}

interface PersistedDrafts {
  readonly drafts: Map<string, Draft>;
  readonly moved: Map<string, string>;
}

function parsePersistedEntries(raw: string | null): PersistedDrafts {
  const loaded = new Map<string, Draft>();
  const moved = new Map<string, string>();
  const result = { drafts: loaded, moved };
  if (raw === null || raw === "") return result;
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (typeof parsed !== "object" || parsed === null) return result;
    for (const [target, value] of Object.entries(parsed as Record<string, unknown>)) {
      if (target === "" || typeof value !== "object" || value === null) continue;
      const entry = value as Partial<PersistedDraftEntry>;
      if (typeof entry.moved_to === "string" && entry.moved_to !== "" && entry.moved_to !== target) {
        moved.set(target, entry.moved_to);
        continue;
      }
      const text = typeof entry.text === "string" ? entry.text : "";
      const rawAttempt = entry.attempt as Partial<SendAttempt> | undefined;
      const attempt =
        typeof rawAttempt === "object" &&
        rawAttempt !== null &&
        typeof rawAttempt.content === "string" &&
        rawAttempt.content !== "" &&
        typeof rawAttempt.idempotencyKey === "string" &&
        rawAttempt.idempotencyKey !== ""
          ? { content: rawAttempt.content, idempotencyKey: rawAttempt.idempotencyKey }
          : undefined;
      const label = typeof entry.label === "string" && entry.label !== "" && entry.label !== target ? entry.label : undefined;
      const files = savedFiles(entry.files);
      if (text === "" && files.length === 0 && attempt === undefined) continue;
      loaded.set(target, {
        text,
        sending: false,
        files,
        problem: undefined,
        attempt,
        ...(label === undefined ? {} : { label }),
      });
    }
  } catch {
    // Malformed storage entry is ignored rather than breaking startup.
  }
  return result;
}

function serializePersistedEntries(
  held: ReadonlyMap<string, Draft>,
  moved: ReadonlyMap<string, string>,
  movedTo: (target: string) => string,
): string | undefined {
  const entries: Record<string, PersistedDraftEntry> = {};
  let count = 0;
  // Only while the draft it moved to is there: once that is sent or cleared, there is nothing to follow.
  for (const [from, to] of moved) {
    if (held.has(from) || !held.has(movedTo(from))) continue;
    entries[from] = { text: "", moved_to: to };
    count += 1;
  }
  for (const [target, draft] of held) {
    const matchingAttempt =
      draft.attempt !== undefined && (draft.sending || draft.attempt.content === draftContent(draft).trim())
        ? draft.attempt
        : undefined;
    const files = draft.files.filter((item) => item.state === "ready");
    if (draft.text === "" && files.length === 0 && matchingAttempt === undefined) continue;
    entries[target] = {
      text: draft.text,
      ...(files.length === 0 ? {} : { files }),
      ...(matchingAttempt === undefined ? {} : { attempt: matchingAttempt }),
      ...(draft.label === undefined || draft.label === target ? {} : { label: draft.label }),
    };
    count += 1;
  }
  return count === 0 ? undefined : JSON.stringify(entries);
}

export interface DraftStore {
  get(target: string): Draft;
  /** Targets that currently hold unsent draft text. */
  targets(): readonly string[];
  /** Looks up the stored draft key matching `target` directly or by its human-readable label (for offline lookup). */
  findByLabel(label: string): string | undefined;
  /** Human-readable display label for a draft key (falling back to the key itself). */
  labelOf(target: string): string;
  write(target: string, text: string, label?: string): void;
  discard(target: string): void;
  /** Reserve a position immediately, even when another file will finish first. */
  attach(target: string, file: File, upload: Upload, label?: string, retryId?: string): Promise<void>;
  removeFile(target: string, id: string): void;
  /** Starts sending the trimmed draft if non-empty and nothing is sending or uploading; returns the attempt. */
  beginSend(target: string, newKey: () => string): SendAttempt | undefined;
  /** Records that `attempt` was stored: clears the draft unless newer text was written meanwhile. */
  finishSend(target: string, attempt: SendAttempt): void;
  /** Records that `attempt` failed: keeps the text and `attempt` so a retry reuses its idempotency key. */
  failSend(target: string, attempt: SendAttempt, problem: string): void;
  subscribe(target: string, listener: () => void): () => void;
  /** Notified whenever the list of non-empty draft targets changes. */
  subscribeAll(listener: () => void): () => void;
  /**
   * The conversation `from` addressed is now addressed as `to`, because its channel was renamed. Its draft moves
   * there, with a send under way and its idempotency key, and what still comes back for `from` lands on `to`.
   * Returns false, moving nothing, when both hold a draft: neither is written over.
   */
  adopt(from: string, to: string): boolean;
  /**
   * Moves an unsent draft from a legacy/offline name key (`from`, such as `#ops` or `#ops:5`) into the
   * channel's immutable UUID key (`into`) without creating a permanent redirect, so future writes under
   * `#ops` never leak into this channel. Preserves any failed send's idempotency attempt when `into` is
   * empty, or appends after existing text in `into` without overwriting it.
   */
  claimDraft(from: string, into: string, label?: string): boolean;
  /** Synchronizes in-memory drafts with external `storage` changes from another tab of the same actor. */
  reloadFromStorage(): void;
  /** Ends this session's store: clears in-memory state (and persisted storage unless `clearPersisted: false`) and ignores late completions. */
  dispose(options?: DisposeDraftStoreOptions): void;
}

export function createDraftStore(options: DraftStoreOptions = {}): DraftStore {
  const actorId = options.actorId !== undefined && options.actorId !== "" ? options.actorId : undefined;
  const sessionKey = options.sessionKey !== undefined && options.sessionKey !== "" ? options.sessionKey : undefined;
  const storage = actorId === undefined ? undefined : (options.storage ?? defaultBrowserStorage());
  const storageKey = actorId === undefined ? undefined : draftStorageKey(actorId);

  const readStored = (): PersistedDrafts => {
    if (storage === undefined || storageKey === undefined) return { drafts: new Map(), moved: new Map() };
    try {
      return parsePersistedEntries(storage.getItem(storageKey));
    } catch {
      return { drafts: new Map(), moved: new Map() };
    }
  };

  const stored = readStored();
  const held = stored.drafts;
  /**
   * Targets whose drafts moved to another (`adopt`), here or in another tab: what is asked of the old target, and
   * late completions of a send or an upload there, go to the new one.
   */
  const moved = stored.moved;
  const to = (target: string): string => {
    // Renamed again and again, each move followed in turn; a loop (renamed back) ends where it began.
    let at = target;
    for (const seen = new Set<string>([at]); moved.has(at); ) {
      const next = moved.get(at) ?? at;
      if (seen.has(next)) break;
      seen.add(next);
      at = next;
    }
    return at;
  };
  const listeners = new Map<string, Set<() => void>>();
  const globalListeners = new Set<() => void>();
  let cachedTargets: readonly string[] = [...held.entries()].filter(([, d]) => d.text !== "" || d.files.length > 0).map(([t]) => t);
  let disposed = false;

  const updateCachedTargets = (): boolean => {
    const next = [...held.entries()].filter(([, d]) => d.text !== "" || d.files.length > 0).map(([t]) => t);
    if (next.length === cachedTargets.length && next.every((value, idx) => value === cachedTargets[idx])) {
      return false;
    }
    cachedTargets = next;
    return true;
  };

  const notify = (target: string): void => {
    // Also whoever still shows a target whose draft moved here: what they see changed too.
    for (const [shown, set] of listeners) {
      if (shown === target || to(shown) === target) for (const listener of set) listener();
    }
    if (updateCachedTargets()) {
      for (const listener of globalListeners) listener();
    }
  };

  const sessionStillMatches = (): boolean => {
    if (sessionKey === undefined || storage === undefined) return true;
    return stillSignedIn(sessionKey, actorId, storage);
  };

  const cancelUploads = () => {
    for (const draft of held.values()) {
      for (const item of draft.files) if (item.state === "uploading") item.controller.abort();
    }
  };

  const detachAfterExternalSignOut = (): void => {
    disposed = true;
    cancelUploads();
    const targets = [...held.keys()];
    held.clear();
    for (const target of targets) notify(target);
  };

  const persist = (): void => {
    if (storage === undefined || storageKey === undefined) return;
    if (!sessionStillMatches()) {
      detachAfterExternalSignOut();
      return;
    }
    const serialized = serializePersistedEntries(held, moved, to);
    try {
      if (serialized === undefined) {
        storage.removeItem(storageKey);
      } else {
        storage.setItem(storageKey, serialized);
      }
    } catch {
      // Quota or privacy error: keep working in memory.
    }
  };

  const put = (target: string, next: Draft): void => {
    if (!sessionStillMatches()) {
      detachAfterExternalSignOut();
      return;
    }
    if (isEmpty(next)) {
      if (held.delete(target)) {
        persist();
        notify(target);
      }
    } else {
      held.set(target, next);
      persist();
      notify(target);
    }
  };

  return {
    get: (target) => held.get(to(target)) ?? EMPTY_DRAFT,
    targets: () => cachedTargets,
    findByLabel(label) {
      const direct = to(label);
      if (held.has(direct)) return direct;
      for (const [key, draft] of held) {
        if (draft.label === label) return key;
      }
      return undefined;
    },
    labelOf: (target) => held.get(to(target))?.label ?? target,
    write(asked, text, label) {
      const target = to(asked);
      if (disposed) return;
      const current = held.get(target) ?? EMPTY_DRAFT;
      const effectiveLabel = label !== undefined && label !== target ? label : current.label;
      put(target, {
        ...current,
        text,
        problem: undefined,
        ...(text === "" && current.files.length === 0 && !current.sending ? { attempt: undefined } : {}),
        ...(effectiveLabel === undefined ? {} : { label: effectiveLabel }),
      });
    },
    discard(asked) {
      if (disposed) return;
      const target = to(asked);
      const draft = held.get(target);
      if (draft === undefined || draft.sending) return;
      for (const item of draft.files) if (item.state === "uploading") item.controller.abort();
      put(target, EMPTY_DRAFT);
    },
    removeFile(asked, id) {
      if (disposed) return;
      const target = to(asked);
      const draft = held.get(target);
      if (draft === undefined || draft.sending) return;
      const item = draft.files.find((entry) => entry.id === id);
      if (item === undefined) return;
      if (item.state === "uploading") item.controller.abort();
      const files = draft.files.filter((entry) => entry !== item);
      put(target, { ...draft, files, problem: undefined, attempt: item.state === "ready" ? undefined : draft.attempt });
    },
    async attach(asked, file, upload, label, retryId) {
      if (disposed) return;
      const target = to(asked);
      const current = held.get(target) ?? EMPTY_DRAFT;
      if (current.sending) return;
      const retry = current.files.find((item) => item.id === retryId);
      if (retryId !== undefined && (retry?.state !== "failed" || retry.file !== file)) return;
      const id = retryId ?? randomKey();
      const info = { id, name: file.name || "file", size: file.size };
      const controller = new AbortController();
      const error = oversize(info);
      const entry: DraftFile = error === undefined
        ? { ...info, state: "uploading", file, controller, percent: 0 }
        : { ...info, state: "failed", file, error };
      const files = retry === undefined ? [...current.files, entry] : current.files.map((item) => item === retry ? entry : item);
      put(target, { ...current, files, problem: undefined, label: label ?? current.label });
      if (error !== undefined || disposed) return;

      // Progress is local to this tab. Only successful uploads have a link we can restore after a reload.
      const update = (next: DraftFile) => {
        if (disposed || controller.signal.aborted) return;
        const key = to(asked);
        const draft = held.get(key);
        if (draft === undefined) return;
        const active = draft.files.find((item) => item.id === id);
        if (active?.state !== "uploading" || active.controller !== controller) return;
        const updated = { ...draft, files: draft.files.map((item) => item === active ? next : item) };
        if (next.state === "uploading") {
          if (active.percent === next.percent) return;
          held.set(key, updated);
          notify(key);
        } else put(key, updated);
      };
      try {
        const result = await upload(file, {
          signal: controller.signal,
          onProgress: (percent) => update({ ...info, state: "uploading", file, controller, percent }),
        });
        update({ id, state: "ready", name: result.filename, size: result.size_bytes, path: result.path, markdown: result.markdown });
      } catch (failure) {
        update({ ...info, state: "failed", file, error: failure instanceof Error ? failure.message : String(failure) });
      }
    },
    beginSend(asked, newKey) {
      const target = to(asked);
      if (disposed) return undefined;
      if (!sessionStillMatches()) {
        detachAfterExternalSignOut();
        return undefined;
      }
      const current = held.get(target) ?? EMPTY_DRAFT;
      if (current.sending || !canSubmitDraft(current)) return undefined;
      const content = draftContent(current).trim();
      const attempt = nextAttempt(current.attempt, content, newKey);
      // Persisted synchronously before the HTTP request leaves so a dropped response or killed app preserves the key.
      put(target, { ...current, sending: true, problem: undefined, attempt });
      return attempt;
    },
    finishSend(asked, attempt) {
      const target = to(asked);
      if (disposed) return;
      const current = held.get(target);
      if (current === undefined || current.attempt !== attempt) return;
      if (draftContent(current).trim() !== attempt.content) {
        put(target, { ...current, sending: false, files: [], attempt: undefined });
      } else {
        put(target, EMPTY_DRAFT);
      }
    },
    failSend(asked, attempt, problem) {
      const target = to(asked);
      if (disposed) return;
      const current = held.get(target);
      if (current === undefined || current.attempt !== attempt) return;
      put(target, { ...current, sending: false, problem });
    },
    subscribe(target, listener) {
      let set = listeners.get(target);
      if (set === undefined) {
        set = new Set();
        listeners.set(target, set);
      }
      set.add(listener);
      return () => {
        set.delete(listener);
        if (set.size === 0) listeners.delete(target);
      };
    },
    adopt(from, into) {
      if (disposed || from === into) return true;
      const source = held.get(from);
      if (source !== undefined && held.has(into)) return false;
      // Whatever moved away from `into` before (its channel is renamed back) no longer holds, draft or none.
      moved.delete(into);
      moved.set(from, into);
      if (source !== undefined) {
        held.delete(from);
        held.set(into, source);
      }
      persist();
      notify(from);
      notify(into);
      return true;
    },
    claimDraft(askedFrom, askedInto, label) {
      if (disposed) return false;
      const from = to(askedFrom);
      const into = to(askedInto);
      if (from === into) return false;
      if (!sessionStillMatches()) {
        detachAfterExternalSignOut();
        return false;
      }
      const source = held.get(from);
      if (source === undefined || !canSubmitDraft(source) || source.sending) return false;
      const existing = held.get(into);
      if (existing?.sending === true || (existing !== undefined && hasLocalFiles(existing))) return false;
      const effectiveLabel = label !== undefined && label !== into ? label : existing?.label;
      if (existing === undefined || isEmpty(existing)) {
        held.set(into, {
          text: source.text,
          sending: false,
          files: source.files,
          problem: undefined,
          attempt: source.attempt,
          ...(effectiveLabel === undefined ? {} : { label: effectiveLabel }),
        });
      } else {
        const separator = existing.text === "" || existing.text.endsWith("\n") ? "" : "\n";
        held.set(into, {
          ...existing,
          files: [...existing.files, ...source.files],
          text: `${existing.text}${separator}${source.text}`,
          problem: undefined,
          attempt: undefined,
          ...(effectiveLabel === undefined ? {} : { label: effectiveLabel }),
        });
      }
      held.delete(from);
      const staleMoves = [...moved.keys()].filter((movedFrom) => to(movedFrom) === from);
      for (const movedFrom of staleMoves) moved.delete(movedFrom);
      persist();
      notify(from);
      for (const movedFrom of staleMoves) notify(movedFrom);
      notify(into);
      return true;
    },
    subscribeAll(listener) {
      globalListeners.add(listener);
      return () => {
        globalListeners.delete(listener);
      };
    },
    reloadFromStorage() {
      if (disposed || storage === undefined || storageKey === undefined) return;
      if (!sessionStillMatches()) {
        detachAfterExternalSignOut();
        return;
      }
      const { drafts: fresh, moved: movedThere } = readStored();
      const affected = new Set<string>([...held.keys(), ...fresh.keys(), ...movedThere.keys()]);
      // Another tab moved a draft this tab is still sending or uploading to: the copy there is this one, as stored
      // before the move. The live draft goes there in its place, its send attempt with it, so that when the send
      // ends it clears the draft where it now is rather than leave the copy to be shown, and sent, again.
      for (const [from, into] of movedThere) {
        const local = held.get(from);
        if (local === undefined || (!local.sending && !hasLocalFiles(local))) continue;
        const copy = fresh.get(into);
        const same =
          copy === undefined ||
          (copy.attempt !== undefined && copy.attempt.idempotencyKey === local.attempt?.idempotencyKey) ||
          draftContent(copy) === draftContent(local);
        if (!same || (held.get(into)?.sending ?? false)) continue;
        held.delete(from);
        held.set(into, local);
        moved.delete(into);
        moved.set(from, into);
        affected.delete(into);
        notify(into);
      }
      for (const target of affected) {
        const local = held.get(target);
        if (local?.sending || (local !== undefined && hasLocalFiles(local))) continue;
        // Another tab moved it, its channel renamed: what this tab shows under the old target follows. A target that
        // holds a draft there is where drafts are now: a move away from it this tab still remembers (the channel was
        // renamed back since) no longer holds, or the two moves would hide the draft between them.
        const away = movedThere.get(target);
        const incoming = fresh.get(target);
        if (away !== undefined) moved.set(target, away);
        else if (incoming !== undefined) moved.delete(target);
        if (incoming === undefined) {
          held.delete(target);
        } else {
          held.set(target, incoming);
        }
        const set = listeners.get(target);
        if (set !== undefined) for (const listener of set) listener();
      }
      if (updateCachedTargets()) {
        for (const listener of globalListeners) listener();
      }
    },
    dispose({ clearPersisted = true }: DisposeDraftStoreOptions = {}) {
      disposed = true;
      cancelUploads();
      const targets = [...held.keys()];
      held.clear();
      if (clearPersisted && storage !== undefined && storageKey !== undefined) {
        try {
          storage.removeItem(storageKey);
        } catch {
          // Storage unavailable.
        }
      }
      for (const target of targets) notify(target);
    },
  };
}
