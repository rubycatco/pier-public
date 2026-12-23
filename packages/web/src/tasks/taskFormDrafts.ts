/**
 * Session-scoped stores for Task action forms (approval, decline, answer and
 * closing notes, isolated per Task reference and persisted per `actor.id`
 * until sign-out) and for the board's active filters and scroll positions
 * across card switches and full-page round-trips.
 */

import type { TaskStatus } from "@pier/shared/protocol";

import { TASK_FORM_DRAFT_STORAGE_PREFIX } from "../draftStorage.ts";
import type { DisposeDraftStoreOptions, DraftStorage, DraftStoreOptions } from "../messages/drafts.ts";
import type { CreationDraft } from "./newTask.ts";
import { readQuestionDrafts, type QuestionDraft } from "./questionCard.ts";
import { stillSignedIn } from "../session.ts";
import {
  DEFAULT_BOARD_FILTERS,
  type AssigneeFilterValue,
  type BoardFocus,
  type HomeFilterValue,
} from "./board.ts";

/** `discuss`: the owner answers a request for approval in words, to talk it over first; it approves nothing (T-695). */
export type TaskReplyChoice = "answer" | "approve" | "decline" | "discuss";

export interface TaskFormDraft {
  readonly decision?: { readonly choice: TaskReplyChoice; readonly request: string | null } | undefined;
  readonly noteRequest?: string | null | undefined;
  /** Only free-text answers, including those collapsed with Escape, may be offered on a later question. */
  readonly answerNote?: boolean | undefined;
  readonly note: string;
  readonly closing?: TaskStatus | undefined;
  readonly conclusion: string;
  /** What is chosen so far on a card of several questions (T-473), for the request it was chosen on, and which one is open. */
  readonly picks?: { readonly request: string | null; readonly drafts: readonly QuestionDraft[]; readonly at?: number } | undefined;
}

export const EMPTY_TASK_FORM_DRAFT: TaskFormDraft = {
  decision: undefined,
  noteRequest: undefined,
  note: "",
  closing: undefined,
  conclusion: "",
};

const isEmptyDraft = (draft: TaskFormDraft): boolean =>
  draft.decision === undefined &&
  draft.note === "" &&
  draft.closing === undefined &&
  draft.conclusion === "" &&
  draft.picks === undefined;

export const taskFormDraftStorageKey = (actorId: string): string => `${TASK_FORM_DRAFT_STORAGE_PREFIX}${actorId}`;

const defaultBrowserStorage = (): DraftStorage | undefined =>
  typeof localStorage === "undefined" ? undefined : localStorage;

const isReplyChoice = (value: unknown): value is TaskReplyChoice =>
  value === "answer" || value === "approve" || value === "decline" || value === "discuss";

const isTaskStatus = (value: unknown): value is TaskStatus =>
  value === "backlog" ||
  value === "todo" ||
  value === "in_progress" ||
  value === "waiting" ||
  value === "done" ||
  value === "canceled";

const isIndex = (value: unknown): value is number => Number.isInteger(value) && (value as number) >= 0;

function parsePersistedTaskDrafts(raw: string | null): Map<string, TaskFormDraft> {
  const loaded = new Map<string, TaskFormDraft>();
  if (raw === null || raw === "") return loaded;
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (typeof parsed !== "object" || parsed === null) return loaded;
    for (const [rawKey, value] of Object.entries(parsed as Record<string, unknown>)) {
      const key = rawKey.toUpperCase();
      if (key === "" || typeof value !== "object" || value === null) continue;
      const entry = value as Partial<TaskFormDraft>;
      const rawDecision = entry.decision as { choice?: unknown; request?: unknown } | undefined;
      const decision =
        typeof rawDecision === "object" &&
        rawDecision !== null &&
        isReplyChoice(rawDecision.choice) &&
        (typeof rawDecision.request === "string" || rawDecision.request === null)
          ? { choice: rawDecision.choice, request: rawDecision.request }
          : undefined;
      const noteRequest =
        typeof entry.noteRequest === "string" || entry.noteRequest === null ? entry.noteRequest : undefined;
      const note = typeof entry.note === "string" ? entry.note : "";
      const closing = isTaskStatus(entry.closing) ? entry.closing : undefined;
      const conclusion = typeof entry.conclusion === "string" ? entry.conclusion : "";
      const rawPicks = entry.picks as { request?: unknown; drafts?: unknown; at?: unknown } | undefined;
      const pickedDrafts = typeof rawPicks === "object" && rawPicks !== null ? readQuestionDrafts(rawPicks.drafts) : undefined;
      const picks =
        pickedDrafts !== undefined && (typeof rawPicks?.request === "string" || rawPicks?.request === null)
          ? { request: rawPicks.request, drafts: pickedDrafts, ...(isIndex(rawPicks.at) ? { at: rawPicks.at } : {}) }
          : undefined;
      const answerNote = entry.answerNote === true || decision?.choice === "answer";
      const draft: TaskFormDraft = { decision, noteRequest, note, answerNote, closing, conclusion, ...(picks === undefined ? {} : { picks }) };
      if (!isEmptyDraft(draft)) loaded.set(key, draft);
    }
  } catch {
    // Ignore malformed payload.
  }
  return loaded;
}

function serializeTaskDrafts(held: ReadonlyMap<string, TaskFormDraft>): string | undefined {
  const entries: Record<string, TaskFormDraft> = {};
  let count = 0;
  for (const [key, draft] of held) {
    if (isEmptyDraft(draft)) continue;
    entries[key] = draft;
    count += 1;
  }
  return count === 0 ? undefined : JSON.stringify(entries);
}

export interface TaskFormDraftStore {
  /** New Task drafts can include private excerpts. Never copy them to browser storage. */
  readonly creating: Map<string, CreationDraft>;
  get(taskRef: string): TaskFormDraft;
  /** Opens or collapses (`choice = undefined`) the reply box for `request`, keeping any unsent note written for `request`. */
  chooseDecision(taskRef: string, choice: TaskReplyChoice | undefined, request: string | null): void;
  writeNote(taskRef: string, note: string, request: string | null): void;
  /** Keeps what is chosen on a card of several questions for `request`; none forgets it. */
  writePicks(taskRef: string, drafts: readonly QuestionDraft[] | undefined, request: string | null, at?: number): void;
  /** Forgets the reply box, its note and what was chosen on a card of questions: once answered, or given up. */
  clearDecision(taskRef: string, request?: string | null): void;
  /** Opens or collapses (`status = undefined`) a closing move, keeping any unsent conclusion. */
  chooseClosing(taskRef: string, status: TaskStatus | undefined): void;
  writeConclusion(taskRef: string, conclusion: string): void;
  clearClosing(taskRef: string): void;
  subscribe(taskRef: string, listener: () => void): () => void;
  reloadFromStorage(): void;
  dispose(options?: DisposeDraftStoreOptions): void;
}

const keyOf = (taskRef: string): string => taskRef.toUpperCase();

export function createTaskFormDraftStore(options: DraftStoreOptions = {}): TaskFormDraftStore {
  const actorId = options.actorId !== undefined && options.actorId !== "" ? options.actorId : undefined;
  const sessionKey = options.sessionKey !== undefined && options.sessionKey !== "" ? options.sessionKey : undefined;
  const storage = actorId === undefined ? undefined : (options.storage ?? defaultBrowserStorage());
  const storageKey = actorId === undefined ? undefined : taskFormDraftStorageKey(actorId);

  const readStoredMap = (): Map<string, TaskFormDraft> => {
    if (storage === undefined || storageKey === undefined) return new Map();
    try {
      return parsePersistedTaskDrafts(storage.getItem(storageKey));
    } catch {
      return new Map();
    }
  };

  const held = readStoredMap();
  const creating = new Map<string, CreationDraft>();
  const listeners = new Map<string, Set<() => void>>();
  let disposed = false;

  const notify = (key: string): void => {
    const set = listeners.get(key);
    if (set !== undefined) for (const listener of set) listener();
  };

  const sessionStillMatches = (): boolean => {
    if (sessionKey === undefined || storage === undefined) return true;
    return stillSignedIn(sessionKey, actorId, storage);
  };

  const detachAfterExternalSignOut = (): void => {
    disposed = true;
    creating.clear();
    const keys = [...held.keys()];
    held.clear();
    for (const key of keys) notify(key);
  };

  const persist = (): void => {
    if (storage === undefined || storageKey === undefined) return;
    if (!sessionStillMatches()) {
      detachAfterExternalSignOut();
      return;
    }
    const serialized = serializeTaskDrafts(held);
    try {
      if (serialized === undefined) {
        storage.removeItem(storageKey);
      } else {
        storage.setItem(storageKey, serialized);
      }
    } catch {
      // Storage unavailable.
    }
  };

  const put = (key: string, next: TaskFormDraft): void => {
    if (!sessionStillMatches()) {
      detachAfterExternalSignOut();
      return;
    }
    if (isEmptyDraft(next)) {
      if (held.delete(key)) {
        persist();
        notify(key);
      }
    } else {
      held.set(key, next);
      persist();
      notify(key);
    }
  };

  return {
    creating,
    get: (taskRef) => held.get(keyOf(taskRef)) ?? EMPTY_TASK_FORM_DRAFT,
    chooseDecision(taskRef, choice, request) {
      if (disposed) return;
      const key = keyOf(taskRef);
      const current = held.get(key) ?? EMPTY_TASK_FORM_DRAFT;
      const recover = choice === "answer" && current.answerNote === true;
      const keepNote = current.note !== "" && (current.noteRequest === request || recover);
      put(key, {
        ...current,
        decision: choice === undefined ? undefined : { choice, request },
        note: keepNote ? current.note : "",
        noteRequest: keepNote || choice !== undefined ? request : undefined,
        answerNote: keepNote && current.answerNote,
        picks: current.picks?.request === request ? current.picks : undefined,
      });
    },
    writeNote(taskRef, note, request) {
      if (disposed) return;
      const key = keyOf(taskRef);
      const current = held.get(key) ?? EMPTY_TASK_FORM_DRAFT;
      const answerNote = current.decision?.choice === "answer" && current.decision.request === request;
      put(key, { ...current, note, answerNote, noteRequest: note === "" && current.decision === undefined ? undefined : request });
    },
    writePicks(taskRef, drafts, request, at) {
      if (disposed) return;
      const key = keyOf(taskRef);
      const current = held.get(key) ?? EMPTY_TASK_FORM_DRAFT;
      put(key, { ...current, picks: drafts === undefined ? undefined : { request, drafts, ...(at === undefined ? {} : { at }) } });
    },
    clearDecision(taskRef, request) {
      if (disposed) return;
      const key = keyOf(taskRef);
      const current = held.get(key);
      if (current === undefined) return;
      // A late success must not discard the reply to a newer question on the same Task.
      const clearNote = request === undefined || current.noteRequest === request;
      put(key, {
        ...current,
        decision: request === undefined || current.decision?.request === request ? undefined : current.decision,
        noteRequest: clearNote ? undefined : current.noteRequest,
        note: clearNote ? "" : current.note,
        answerNote: clearNote ? undefined : current.answerNote,
        picks: request === undefined || current.picks?.request === request ? undefined : current.picks,
      });
    },
    chooseClosing(taskRef, status) {
      if (disposed) return;
      const key = keyOf(taskRef);
      const current = held.get(key) ?? EMPTY_TASK_FORM_DRAFT;
      put(key, { ...current, closing: status });
    },
    writeConclusion(taskRef, conclusion) {
      if (disposed) return;
      const key = keyOf(taskRef);
      const current = held.get(key) ?? EMPTY_TASK_FORM_DRAFT;
      put(key, { ...current, conclusion });
    },
    clearClosing(taskRef) {
      if (disposed) return;
      const key = keyOf(taskRef);
      const current = held.get(key);
      if (current === undefined) return;
      put(key, { ...current, closing: undefined, conclusion: "" });
    },
    subscribe(taskRef, listener) {
      const key = keyOf(taskRef);
      let set = listeners.get(key);
      if (set === undefined) {
        set = new Set();
        listeners.set(key, set);
      }
      set.add(listener);
      return () => {
        set.delete(listener);
        if (set.size === 0) listeners.delete(key);
      };
    },
    reloadFromStorage() {
      if (disposed || storage === undefined || storageKey === undefined) return;
      if (!sessionStillMatches()) {
        detachAfterExternalSignOut();
        return;
      }
      const fresh = readStoredMap();
      const affected = new Set<string>([...held.keys(), ...fresh.keys()]);
      held.clear();
      for (const [key, value] of fresh) held.set(key, value);
      for (const key of affected) notify(key);
    },
    dispose({ clearPersisted = true }: DisposeDraftStoreOptions = {}) {
      disposed = true;
      creating.clear();
      const keys = [...held.keys()];
      held.clear();
      if (clearPersisted && storage !== undefined && storageKey !== undefined) {
        try {
          storage.removeItem(storageKey);
        } catch {
          // Storage unavailable.
        }
      }
      for (const key of keys) notify(key);
    },
  };
}

/** Resolved active decision choice and note for the Task's current waiting `request`. */
export function activeDecisionFor(
  draft: TaskFormDraft,
  request: string | null,
  allowed: boolean,
): { readonly choice: TaskReplyChoice | undefined; readonly note: string } {
  if (!allowed) return { choice: undefined, note: "" };
  return {
    choice: draft.decision?.request === request ? draft.decision.choice : undefined,
    note: draft.noteRequest === request ? draft.note : "",
  };
}

export interface BoardViewState {
  /** Decisions is in the address, so Back restores the previous list. */
  readonly focus: Exclude<BoardFocus, "waiting_on_me">;
  readonly assignee: AssigneeFilterValue;
  readonly home: HomeFilterValue;
}

export const INITIAL_BOARD_VIEW: BoardViewState = {
  focus: "all",
  assignee: DEFAULT_BOARD_FILTERS.assignee,
  home: DEFAULT_BOARD_FILTERS.home,
};

/**
 * Board filter state when jumping from the global "not live yet" count:
 * focuses on `not_in_build` and clears `assignee` and `home` so the Board lists every
 * visible done Task contributing to that count.
 */
export const BOARD_VIEW_FOR_NOT_IN_BUILD: BoardViewState = {
  focus: "not_in_build",
  assignee: "all",
  home: "all",
};

export interface BoardViewStore {
  get(): BoardViewState;
  update(patch: Partial<BoardViewState>): void;
  subscribe(listener: () => void): () => void;
  dispose(): void;
}

export function createBoardViewStore(): BoardViewStore {
  let state: BoardViewState = INITIAL_BOARD_VIEW;
  const listeners = new Set<() => void>();
  let disposed = false;

  const notify = (): void => {
    for (const listener of listeners) listener();
  };

  return {
    get: () => state,
    update(patch) {
      if (disposed) return;
      const next: BoardViewState = { ...state, ...patch };
      if (next.focus === state.focus && next.assignee === state.assignee && next.home === state.home) return;
      state = next;
      notify();
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    dispose() {
      disposed = true;
      state = INITIAL_BOARD_VIEW;
      notify();
    },
  };
}
