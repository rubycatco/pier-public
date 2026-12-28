/** What the Doc pages decide without touching the page: comment threads, quotes, and conflict choices. */

import {
  MAX_DOC_COMMENT_LENGTH,
  type DocBlockDto,
  type DocCommentAnchorDto,
  type DocCommentDto,
  type DocCommentsResponse,
  type DocConflict,
  type DocConflictResolution,
  type DocDto,
} from "@pier/shared/protocol";

import { isImeComposing, type KeyEventLike } from "../keyboard.ts";
import { plainHeadingText, type DocOutline } from "./toc.ts";

export interface Thread {
  readonly root: DocCommentDto;
  readonly replies: readonly DocCommentDto[];
}

/** True when `number` is the thread's first comment or one of its replies. */
export function holdsComment(thread: Thread, number: number): boolean {
  return thread.root.number === number || thread.replies.some((reply) => reply.number === number);
}

/** Comments as the server lists them, each thread's first comment followed by its replies, grouped. */
export function threadsOf(comments: readonly DocCommentDto[]): Thread[] {
  const threads: { root: DocCommentDto; replies: DocCommentDto[] }[] = [];
  const byRoot = new Map<number, { root: DocCommentDto; replies: DocCommentDto[] }>();
  for (const comment of comments) {
    if (comment.reply_to === null) {
      const thread = { root: comment, replies: [] };
      threads.push(thread);
      byRoot.set(comment.number, thread);
    } else {
      byRoot.get(comment.reply_to)?.replies.push(comment);
    }
  }
  return threads;
}

/** Comments that are the reader's drafts, in threads or alone. */
export const draftsOf = (comments: readonly DocCommentDto[]): DocCommentDto[] => comments.filter((comment) => comment.state === "draft");

/** The first reply from the server sets the wide layout for this visit. Resolved replies alone do not open it. */
export function hasPendingDocComments({ comments, unseen_comments }: DocCommentsResponse): boolean {
  return (unseen_comments ?? 0) > 0 || comments.some(
    (comment) => comment.state === "draft" || (comment.reply_to === null && comment.resolved === null),
  );
}

/**
 * Clears cached `unseen_comments` and `for_me` after `POST /api/docs/:ref/read` only when comments were actually shown on
 * screen and the returned `last_read_seq` covers the cache's current `comment_seq`.
 */
export function applyDocReadToComments(
  current: DocCommentsResponse | undefined,
  shownCommentSeq: number | null,
  lastReadSeq: number,
): DocCommentsResponse | undefined {
  if (
    shownCommentSeq === null ||
    current === undefined ||
    (current.unseen_comments ?? 0) === 0 ||
    typeof current.comment_seq !== "number" ||
    lastReadSeq < current.comment_seq
  ) {
    return current;
  }
  return { ...current, unseen_comments: 0, ...(current.for_me === undefined ? {} : { for_me: [] }) };
}

export type QuoteCheck =
  | { readonly ok: true; readonly quote: string; readonly start: number }
  | {
      readonly ok: false;
      readonly reason: string;
      /** A selection found where it is, whose text occurs again: no comment can quote it, a Task can (T-897). */
      readonly passage?: { readonly quote: string; readonly start: number } | undefined;
    };

/**
 * Check the exact Markdown slice again at submission in case a collaborator changed the Doc. `at` is where a
 * selection's slice starts, to keep its own place when its text occurs more than once.
 */
export function checkQuote(selected: string, content: string, at?: number): QuoteCheck {
  const quote = selected.trim();
  if (quote === "") return { ok: false, reason: "Select the text the comment is about." };
  if (quote.length > MAX_DOC_COMMENT_LENGTH) return { ok: false, reason: "The quote is too long. Select a shorter passage." };
  const first = content.indexOf(quote);
  if (first === -1) {
    return { ok: false, reason: "The quoted text has changed. Select the passage again." };
  }
  if (content.indexOf(quote, first + 1) !== -1) {
    const start = at === undefined ? undefined : at + selected.length - selected.trimStart().length;
    return {
      ok: false,
      reason: "The selection occurs more than once in the Doc. Select more of the text around it.",
      ...(start === undefined || content.slice(start, start + quote.length) !== quote ? {} : { passage: { quote, start } }),
    };
  }
  return { ok: true, quote, start: first };
}

export type ConflictChoice = "theirs" | "yours";

/** What to send again with the same text, given a choice for each conflict, in order. */
export function resolutionsFor(conflicts: readonly DocConflict[], choices: readonly (ConflictChoice | undefined)[]): DocConflictResolution[] {
  return conflicts.flatMap((conflict, index) => {
    const take = choices[index];
    return take === undefined ? [] : [{ theirs: conflict.theirs, yours: conflict.yours, base_block: conflict.base_block, take }];
  });
}

const sameConflict = (a: Omit<DocConflictResolution, "take">, z: Omit<DocConflictResolution, "take">): boolean =>
  a.theirs === z.theirs && a.yours === z.yours && a.base_block === z.base_block;

/** The choice made for each of these conflicts. One that reads otherwise by now has none. */
export function choicesFor(conflicts: readonly DocConflict[], made: readonly DocConflictResolution[]): (ConflictChoice | undefined)[] {
  return conflicts.map((conflict) => made.find((choice) => sameConflict(choice, conflict))?.take);
}

/** Choices made earlier, with those just made added; a later choice for the same conflict wins. */
export function withChoices(earlier: readonly DocConflictResolution[], added: readonly DocConflictResolution[]): DocConflictResolution[] {
  return [...earlier.filter((old) => !added.some((now) => sameConflict(old, now))), ...added];
}

export const DOC_COMMENTS_COLLAPSED_STORAGE_KEY = "pier.docCommentsCollapsed";

export type DocCommentsPaneStorage = Pick<Storage, "getItem" | "setItem" | "removeItem">;

function defaultDocCommentsStorage(): DocCommentsPaneStorage | undefined {
  try {
    return globalThis.localStorage;
  } catch {
    return undefined;
  }
}

function parseStoredCollapsed(raw: string | null): boolean {
  return raw === "1" || raw === "true";
}

/** Reads whether the right-hand Doc comments sidebar is collapsed in `localStorage` (`false` by default). */
export function loadDocCommentsCollapsed(
  storage: DocCommentsPaneStorage | undefined = defaultDocCommentsStorage(),
): boolean {
  if (storage === undefined) return false;
  try {
    return parseStoredCollapsed(storage.getItem(DOC_COMMENTS_COLLAPSED_STORAGE_KEY));
  } catch {
    return false;
  }
}

/**
 * Persists whether the right-hand Doc comments sidebar is collapsed, removing the key when expanded.
 * Returns `true` when storage accepted the write, or `false` when unavailable or quota-exhausted.
 */
export function saveDocCommentsCollapsed(
  collapsed: boolean,
  storage: DocCommentsPaneStorage | undefined = defaultDocCommentsStorage(),
): boolean {
  if (storage === undefined) return false;
  try {
    if (collapsed) {
      storage.setItem(DOC_COMMENTS_COLLAPSED_STORAGE_KEY, "1");
    } else {
      storage.removeItem(DOC_COMMENTS_COLLAPSED_STORAGE_KEY);
    }
    return true;
  } catch {
    // Private browsing or quota exhaustion still keeps the in-memory state for the current session.
    return false;
  }
}

export interface DocCommentsPaneStore {
  isCollapsed(): boolean;
  setCollapsed(collapsed: boolean): void;
  reloadFromStorage(): void;
  subscribe(listener: () => void): () => void;
}

/** Shared store persisting the right-hand Doc comments sidebar's collapsed state across Docs, reloads, and tabs. */
export function createDocCommentsPaneStore(
  storage: DocCommentsPaneStorage | undefined = defaultDocCommentsStorage(),
): DocCommentsPaneStore {
  let fallbackCollapsed = loadDocCommentsCollapsed(storage);
  let memoryOverride: boolean | undefined;
  const listeners = new Set<() => void>();

  const readFromStorage = (): boolean | undefined => {
    if (storage === undefined) return undefined;
    try {
      const current = parseStoredCollapsed(storage.getItem(DOC_COMMENTS_COLLAPSED_STORAGE_KEY));
      fallbackCollapsed = current;
      return current;
    } catch {
      return undefined;
    }
  };

  const readCurrent = (): boolean => {
    if (memoryOverride !== undefined) return memoryOverride;
    return readFromStorage() ?? fallbackCollapsed;
  };

  const writeCurrent = (next: boolean): void => {
    const persisted = saveDocCommentsCollapsed(next, storage);
    fallbackCollapsed = next;
    memoryOverride = persisted ? undefined : next;
  };

  const notify = (): void => {
    for (const listener of listeners) listener();
  };

  const syncFromStorage = (): void => {
    if (readFromStorage() !== undefined) {
      memoryOverride = undefined;
    }
    notify();
  };

  const onWindowStorage = (event: StorageEvent): void => {
    if (event.key === null || event.key === DOC_COMMENTS_COLLAPSED_STORAGE_KEY) {
      syncFromStorage();
    }
  };

  return {
    isCollapsed: () => readCurrent(),
    setCollapsed(next) {
      const previous = readCurrent();
      writeCurrent(next);
      if (next === previous) return;
      notify();
    },
    reloadFromStorage() {
      syncFromStorage();
    },
    subscribe(listener) {
      const wasEmpty = listeners.size === 0;
      listeners.add(listener);
      if (wasEmpty && typeof window !== "undefined") {
        window.addEventListener("storage", onWindowStorage);
      }
      return () => {
        listeners.delete(listener);
        if (listeners.size === 0 && typeof window !== "undefined") {
          window.removeEventListener("storage", onWindowStorage);
        }
      };
    },
  };
}

export const docCommentsPaneStore = createDocCommentsPaneStore();

export type DocCommentsBadgeTone = "signal" | "amber" | "neutral";

export interface DocCommentsToggleBadge {
  readonly text: string;
  readonly tone: DocCommentsBadgeTone;
  /** Screen-reader suffix placed after `text` (such as `" open"` so `"Comments 3 open"` is announced without invalid ARIA on a generic `<span>`). */
  readonly srSuffix: string;
}

export interface DocCommentsToggleDescription {
  readonly title: string;
  readonly badge: DocCommentsToggleBadge | undefined;
}

/**
 * Tooltip and badge for the Doc header's `Comments` sidebar toggle:
 * - Open threads show their count (highlighted in coral while collapsed so unresolved feedback is never missed).
 * - When all published threads are resolved, unpublished personal drafts show an amber count while collapsed.
 * - An unseen direct review notification (`hasUnseenActivity`) on a Doc whose threads were already resolved still surfaces `"new"` while collapsed.
 */
export function describeDocCommentsToggle({
  collapsed,
  openCount,
  draftCount,
  hasUnseenActivity = false,
}: {
  readonly collapsed: boolean;
  readonly openCount: number;
  readonly draftCount: number;
  readonly hasUnseenActivity?: boolean | undefined;
}): DocCommentsToggleDescription {
  const open = Number.isFinite(openCount) ? Math.max(0, Math.trunc(openCount)) : 0;
  const drafts = Number.isFinite(draftCount) ? Math.max(0, Math.trunc(draftCount)) : 0;
  const action = collapsed ? "Show comments" : "Hide comments";

  if (open > 0) {
    const draftPart = drafts > 0 ? `, ${drafts} ${drafts === 1 ? "draft" : "drafts"}` : "";
    const unreadPart = collapsed && hasUnseenActivity ? ", unread" : "";
    const detail = `${open} open${draftPart}${unreadPart}`;
    return {
      title: `${action} (${detail})`,
      badge: {
        text: String(open),
        tone: unreadPart === "" ? "neutral" : "signal",
        srSuffix: ` open${draftPart}${unreadPart}`,
      },
    };
  }

  if (drafts > 0) {
    const noun = drafts === 1 ? "draft" : "drafts";
    return {
      title: `${action} (${drafts} ${noun})`,
      badge: {
        text: String(drafts),
        tone: collapsed ? "amber" : "neutral",
        srSuffix: ` ${noun}`,
      },
    };
  }

  if (collapsed && hasUnseenActivity) {
    return {
      title: "Show comments (unread)",
      badge: {
        text: "new",
        tone: "signal",
        srSuffix: "",
      },
    };
  }

  return { title: action, badge: undefined };
}

/**
 * Deduplicates handles who contributed to a Doc: `createdBy` comes first, followed by
 * unique block authors from `blocks` ordered by descending block count (tie-breaking by
 * first appearance in the Doc).
 */
export function docContributors(createdBy: string, blocks: readonly DocBlockDto[]): readonly string[] {
  const counts = new Map<string, number>();
  const firstOrder = new Map<string, number>();
  for (const block of blocks) {
    const handle = block.author.trim();
    if (handle === "" || handle === createdBy) continue;
    counts.set(handle, (counts.get(handle) ?? 0) + 1);
    if (!firstOrder.has(handle)) firstOrder.set(handle, firstOrder.size);
  }
  const others = [...counts.keys()].toSorted((left, right) => {
    const countDiff = (counts.get(right) ?? 0) - (counts.get(left) ?? 0);
    if (countDiff !== 0) return countDiff;
    return (firstOrder.get(left) ?? 0) - (firstOrder.get(right) ?? 0);
  });
  return createdBy.trim() === "" ? others : [createdBy, ...others];
}

export interface DocContributorsLabel {
  readonly text: string;
  readonly title: string;
}

/** Formats contributor handles into a compact Masthead byline plus a full hover tooltip. */
export function formatDocContributorsLabel(handles: readonly string[]): DocContributorsLabel {
  if (handles.length === 0) return { text: "", title: "" };
  const tagged = handles.map((handle) => `@${handle}`);
  const title = tagged.join(", ");
  if (tagged.length === 1) return { text: tagged[0]!, title };
  if (tagged.length === 2) return { text: `${tagged[0]}, ${tagged[1]}`, title };
  return { text: `${tagged[0]} +${tagged.length - 1}`, title };
}

/**
 * True when the Document Masthead should display `docTitle` as a standalone heading.
 * Suppressed when the Markdown body itself opens with a leading `# H1` so the reader never
 * sees two large `H1` titles stacked back-to-back.
 */
export function shouldShowMastheadTitle(content: string, outline: DocOutline): boolean {
  const first = outline.headings[0];
  if (first !== undefined && first.depth === 1 && content.slice(0, first.startOffset).trim() === "") {
    return false;
  }
  return true;
}

/**
 * The `# H1` that opens `content`, as plain text, when it is not the Doc's name (T-1759). Formatting is no
 * difference: a Doc named `pier doc` may open with that in backticks. An empty heading says nothing to compare.
 */
export function headingUnlikeName(name: string, content: string, outline: DocOutline): string | undefined {
  const first = outline.headings[0];
  if (first === undefined || shouldShowMastheadTitle(content, outline)) return undefined;
  if (/^[#=\s]*$/.test(content.slice(first.startOffset, first.endOffset))) return undefined;
  return first.text === name.replace(/\s+/g, " ").trim() || first.text === plainHeadingText(name) ? undefined : first.text;
}

/** Where a comment's passage stands in a text that may have changed since: where it was, or the one place that says the same. */
export function anchorIn(content: string, { quote, start, end }: DocCommentAnchorDto): { readonly start: number; readonly end: number } | undefined {
  if (start === null) return undefined;
  if (content.slice(start, end) === quote) return { start, end };
  const at = content.indexOf(quote);
  return at === -1 || content.includes(quote, at + 1) ? undefined : { start: at, end: at + quote.length };
}

/**
 * True when `event` is a `⌘+Enter` / `Ctrl+Enter` comment submission chord outside IME composition.
 */
export function isCommentSubmitChord(event: KeyEventLike, composing = false): boolean {
  if (event.defaultPrevented === true) return false;
  if (isImeComposing(event, composing)) return false;
  if (event.key !== "Enter") return false;
  if (event.shiftKey === true || event.altKey === true) return false;
  return event.metaKey === true || event.ctrlKey === true;
}

/** Extracts an unambiguous `YYYY-MM-DD` date string for RFC-memo print colophons. */
export function formatDocPrintDate(isoTimestamp: string): string {
  const trimmed = isoTimestamp.trim();
  if (/^\d{4}-\d{2}-\d{2}/.test(trimmed)) return trimmed.slice(0, 10);
  const parsed = new Date(trimmed);
  return Number.isNaN(parsed.getTime()) ? "" : parsed.toISOString().slice(0, 10);
}

/** Formats the quiet RFC-memo print colophon line (`D-n · v<version> · <status> · YYYY-MM-DD`). */
export function formatDocPrintColophon(
  doc: Pick<DocDto, "ref" | "version" | "status" | "updated_at">,
): string {
  const date = formatDocPrintDate(doc.updated_at);
  return date === ""
    ? `${doc.ref} · v${doc.version} · ${doc.status}`
    : `${doc.ref} · v${doc.version} · ${doc.status} · ${date}`;
}
