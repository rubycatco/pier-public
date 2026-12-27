/**
 * Session-scoped stores for Task action forms (approval, decline and answer
 * notes, isolated per request, and closing notes per Task reference, persisted
 * per `actor.id` until sign-out) and for the board's active filters and scroll
 * positions across card switches and full-page round-trips.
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
  /** Only free-text answers, including those collapsed with Escape, may go to the question that replaces theirs. */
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
    splitByRequest(loaded);
  } catch {
    // Ignore malformed payload.
  }
  return loaded;
}

/**
 * A Task that asks several things has a reply for each (T-1155), under `T-42:<request>`. Before, it had one, kept under
 * `T-42` with the name of the request it was for: that goes to its request, and what closes the Task stays.
 */
function splitByRequest(drafts: Map<string, TaskFormDraft>): void {
  for (const [ref, draft] of drafts) {
    if (ref.includes(":")) continue;
    const { decision, note, answerNote, picks, noteRequest = decision?.request } = draft;
    for (const request of new Set([decision?.request, noteRequest, picks?.request])) {
      if (request === undefined || drafts.has(keyOf(ref, request))) continue;
      const noted = noteRequest === request;
      const reply: TaskFormDraft = {
        ...EMPTY_TASK_FORM_DRAFT,
        ...(decision?.request === request ? { decision } : {}),
        ...(noted ? { note, noteRequest: request, answerNote } : {}),
        ...(picks?.request === request ? { picks } : {}),
      };
      if (!isEmptyDraft(reply)) drafts.set(keyOf(ref, request), reply);
    }
    const own: TaskFormDraft = { ...EMPTY_TASK_FORM_DRAFT, closing: draft.closing, conclusion: draft.conclusion };
    if (isEmptyDraft(own)) drafts.delete(ref);
    else drafts.set(ref, own);
  }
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
  /** The reply to `request`, one of the things the Task asks; without one, what closes the Task. */
  get(taskRef: string, request?: string | null): TaskFormDraft;
  /** Opens or collapses (`choice = undefined`) the reply box for `request`, keeping any unsent note written for it. */
  chooseDecision(taskRef: string, choice: TaskReplyChoice | undefined, request: string | null): void;
  writeNote(taskRef: string, note: string, request: string | null): void;
  /**
   * Gives an open, empty answer to `request` the words begun for one it took the place of, the latest first. Only for
   * the same question put anew, never one that was answered: `replaced` says so for certain (`replacedRequests`).
   */
  takeOver(taskRef: string, request: string | null, replaced: readonly string[]): void;
  /** Keeps what is chosen on a card of several questions for `request`; none forgets it. */
  writePicks(taskRef: string, drafts: readonly QuestionDraft[] | undefined, request: string | null, at?: number): void;
  /** The reader chose, elsewhere, to answer `request`: its card comes open, also one with nothing written or chosen yet. Not stored. */
  askToOpen(taskRef: string, request: string | null): void;
  /** Whether that was asked, told once, to the card that comes. */
  takeOpening(taskRef: string, request: string | null): boolean;
  /** Forgets the reply box for `request`, its note and what was chosen on its card of questions: once answered, or given up. */
  clearDecision(taskRef: string, request: string | null): void;
  /** Opens or collapses (`status = undefined`) a closing move, keeping any unsent conclusion. */
  chooseClosing(taskRef: string, status: TaskStatus | undefined): void;
  writeConclusion(taskRef: string, conclusion: string): void;
  clearClosing(taskRef: string): void;
  /** Told of every draft of the Task: what closes it, and the reply to each thing it asks. */
  subscribe(taskRef: string, listener: () => void): () => void;
  reloadFromStorage(): void;
  dispose(options?: DisposeDraftStoreOptions): void;
}

const keyOf = (taskRef: string, request?: string | null): string =>
  (request === undefined ? taskRef : `${taskRef}:${request ?? ""}`).toUpperCase();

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
  let opening: string | undefined;
  let disposed = false;

  const notify = (key: string): void => {
    const set = listeners.get(key.split(":", 1)[0]!);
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
    get: (taskRef, request) => held.get(keyOf(taskRef, request)) ?? EMPTY_TASK_FORM_DRAFT,
    chooseDecision(taskRef, choice, request) {
      if (disposed) return;
      const key = keyOf(taskRef, request);
      const current = held.get(key) ?? EMPTY_TASK_FORM_DRAFT;
      put(key, {
        ...current,
        decision: choice === undefined ? undefined : { choice, request },
        noteRequest: current.note !== "" || choice !== undefined ? request : undefined,
        answerNote: current.note !== "" && current.answerNote,
      });
    },
    writeNote(taskRef, note, request) {
      if (disposed) return;
      const key = keyOf(taskRef, request);
      const current = held.get(key) ?? EMPTY_TASK_FORM_DRAFT;
      const answerNote = current.decision?.choice === "answer";
      put(key, { ...current, note, answerNote, noteRequest: note === "" && current.decision === undefined ? undefined : request });
    },
    takeOver(taskRef, request, replaced) {
      if (disposed) return;
      const key = keyOf(taskRef, request);
      const current = held.get(key);
      if (current?.decision?.choice !== "answer" || current.note !== "") return;
      const from = replaced.map((each) => keyOf(taskRef, each)).find((each) => held.get(each)?.answerNote === true && held.get(each)?.note !== "");
      if (from === undefined) return;
      const { note } = held.get(from)!;
      put(key, { ...current, note, answerNote: true, noteRequest: request });
      put(from, EMPTY_TASK_FORM_DRAFT);
    },
    writePicks(taskRef, drafts, request, at) {
      if (disposed) return;
      const key = keyOf(taskRef, request);
      const current = held.get(key) ?? EMPTY_TASK_FORM_DRAFT;
      put(key, { ...current, picks: drafts === undefined ? undefined : { request, drafts, ...(at === undefined ? {} : { at }) } });
    },
    askToOpen(taskRef, request) {
      if (disposed) return;
      opening = keyOf(taskRef, request);
    },
    takeOpening(taskRef, request) {
      if (opening !== keyOf(taskRef, request)) return false;
      opening = undefined;
      return true;
    },
    clearDecision(taskRef, request) {
      if (disposed) return;
      put(keyOf(taskRef, request), EMPTY_TASK_FORM_DRAFT);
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
