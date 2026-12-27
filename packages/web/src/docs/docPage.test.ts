import { describe, expect, it } from "vitest";

import type { DocCommentDto } from "@pier/shared/protocol";

import { placeFromHash } from "../routes.ts";
import {
  applyDocReadToComments,
  checkQuote,
  createDocCommentsPaneStore,
  describeDocCommentsToggle,
  DOC_COMMENTS_COLLAPSED_STORAGE_KEY,
  docContributors,
  formatDocContributorsLabel,
  formatDocPrintColophon,
  formatDocPrintDate,
  hasPendingDocComments,
  hasUnsavedDocDraft,
  headingUnlikeName,
  holdsComment,
  isCommentSubmitChord,
  loadDocCommentsCollapsed,
  resolutionsFor,
  saveDocCommentsCollapsed,
  shouldShowMastheadTitle,
  threadsOf,
  withChoices,
  type DocCommentsPaneStorage,
} from "./docPage.ts";
import { extractDocOutline } from "./toc.ts";

const comment = (number: number, replyTo: number | null): DocCommentDto => ({
  number,
  author: "luo",
  reply_to: replyTo,
  state: "published",
  anchor: null,
  body: `c${number}`,
  version: 1,
  resolved: null,
  created_at: "2026-12-05T00:00:00Z",
});

describe("the Doc pages", () => {
  it("are found at #/docs and #/d/D-12, in either case, and nowhere else", () => {
    expect([placeFromHash("#/docs"), placeFromHash("#/d/d-12"), placeFromHash("#/d/D-0"), placeFromHash("#/d/T-3")]).toEqual([
      { kind: "docs" },
      { kind: "doc", ref: "D-12" },
      undefined,
      undefined,
    ]);
  });

  it("put each reply under its thread, threads in the server's order", () => {
    const threads = threadsOf([comment(3, null), comment(5, 3), comment(4, null), comment(7, 3)]);
    expect(threads.map((thread) => [thread.root.number, thread.replies.map((reply) => reply.number)])).toEqual([
      [3, [5, 7]],
      [4, []],
    ]);
  });

  it("finds the thread a notified comment is in, by its first comment or a reply", () => {
    const [first, second] = threadsOf([comment(3, null), comment(5, 3), comment(4, null)]);
    expect([3, 5, 4, 9].map((number) => [holdsComment(first!, number), holdsComment(second!, number)])).toEqual([
      [true, false], [true, false], [false, true], [false, false],
    ]);
  });

  it("opens a wide review for an open thread, unseen activity or a draft, including a draft reply", () => {
    const root = comment(1, null);
    const reply = comment(2, 1);
    const resolved = { ...root, resolved: { by: "luo", at: root.created_at } };
    expect(hasPendingDocComments({ comments: [] })).toBe(false);
    expect(hasPendingDocComments({ comments: [root] })).toBe(true);
    expect(hasPendingDocComments({ comments: [resolved, reply] })).toBe(false);
    expect(hasPendingDocComments({ comments: [resolved, reply], unseen_comments: 1 })).toBe(true);
    expect(hasPendingDocComments({ comments: [{ ...root, state: "draft" }] })).toBe(true);
    expect(hasPendingDocComments({ comments: [resolved, { ...reply, state: "draft" }] })).toBe(true);
  });

  it("clears cached unseen_comments after POST /read only when comments were shown and last_read_seq covers comment_seq", () => {
    const unseen = { comments: [comment(1, null)], comment_seq: 5, unseen_comments: 2 };
    // Comments collapsed (shownCommentSeq === null): never clear unseen_comments even if lastReadSeq >= comment_seq.
    expect(applyDocReadToComments(unseen, null, 5)).toBe(unseen);
    expect(applyDocReadToComments(unseen, null, 99)).toBe(unseen);
    // Newer comment arrived in cache (comment_seq 8) before old POST returned (last_read_seq 5): keep unseen count!
    const newer = { comments: [comment(1, null), comment(2, null)], comment_seq: 8, unseen_comments: 1 };
    expect(applyDocReadToComments(newer, 5, 5)).toBe(newer);
    // Missing comment_seq or already zero or empty cache: no-op.
    const noSeq = { comments: [comment(1, null)], unseen_comments: 1 };
    expect(applyDocReadToComments(noSeq, 5, 5)).toBe(noSeq);
    const alreadySeen = { comments: [comment(1, null)], comment_seq: 5, unseen_comments: 0 };
    expect(applyDocReadToComments(alreadySeen, 5, 5)).toBe(alreadySeen);
    expect(applyDocReadToComments(undefined, 5, 5)).toBeUndefined();
    // Comments shown and server cursor covers cached comment_seq: clear unseen_comments to 0.
    expect(applyDocReadToComments(unseen, 5, 5)).toEqual({ ...unseen, unseen_comments: 0 });
    expect(applyDocReadToComments(unseen, 5, 7)).toEqual({ ...unseen, unseen_comments: 0 });
    // Which of them were for the reader goes with them: opened again, the Doc has nothing new (T-2172).
    expect(applyDocReadToComments({ ...unseen, for_me: [1] }, 5, 5)).toEqual({ ...unseen, unseen_comments: 0, for_me: [] });
  });

  it("take a selection as a quote only when it occurs once in the text as written", () => {
    const content = "Ship **on** Monday.\n\nShip later.\n";
    expect(checkQuote("  Monday. ", content)).toEqual({ ok: true, quote: "Monday.", start: content.indexOf("Monday.") });
    expect(checkQuote("Ship on Monday", content).ok).toBe(false);
    expect(checkQuote("Ship", content).ok).toBe(false);
    expect(checkQuote(" ", content).ok).toBe(false);
    // A selection that repeats keeps its own place, for a Task to quote it (T-897).
    const later = content.lastIndexOf("Ship");
    expect(checkQuote(" Ship", content, later - 1)).toMatchObject({ ok: false, passage: { quote: "Ship", start: later } });
    expect(checkQuote("Ship", content)).not.toHaveProperty("passage");
  });

  it("send back a choice only for the conflicts given one, naming each by its text and the server's count", () => {
    const conflicts = [
      { base: "a", theirs: "b", their_authors: ["keel"], yours: "c", base_block: 0 },
      { base: "d", theirs: "e", their_authors: ["keel"], yours: "f", base_block: 1 },
    ];
    expect(resolutionsFor(conflicts, [undefined, "yours"])).toEqual([{ theirs: "e", yours: "f", base_block: 1, take: "yours" }]);
  });

  it("keep earlier choices when later ones are added, a new choice for the same conflict replacing the old", () => {
    const first = { theirs: "new", yours: "mine", base_block: 0, take: "theirs" } as const;
    const second = { theirs: "new", yours: "mine", base_block: 1, take: "yours" } as const;
    expect(withChoices([first, second], [{ ...second, take: "theirs" }])).toEqual([first, { ...second, take: "theirs" }]);
    expect(withChoices([first], [second])).toEqual([first, second]);
  });

  it("persists and synchronizes whether the right-hand Comments pane is collapsed, defaulting to open", () => {
    const map = new Map<string, string>();
    const storage: DocCommentsPaneStorage = {
      getItem: (key) => map.get(key) ?? null,
      setItem: (key, value) => {
        map.set(key, value);
      },
      removeItem: (key) => {
        map.delete(key);
      },
    };

    expect(loadDocCommentsCollapsed(storage)).toBe(false);
    saveDocCommentsCollapsed(true, storage);
    expect(map.get(DOC_COMMENTS_COLLAPSED_STORAGE_KEY)).toBe("1");
    expect(loadDocCommentsCollapsed(storage)).toBe(true);

    const store = createDocCommentsPaneStore(storage);
    expect(store.isCollapsed()).toBe(true);
    let notifications = 0;
    const unsubscribe = store.subscribe(() => {
      notifications += 1;
    });

    store.setCollapsed(true);
    expect(notifications).toBe(0);

    store.setCollapsed(false);
    expect([store.isCollapsed(), notifications, map.has(DOC_COMMENTS_COLLAPSED_STORAGE_KEY)]).toEqual([false, 1, false]);

    // External tab updating storage while no DocPage is mounted is seen immediately on the first read.
    unsubscribe();
    map.set(DOC_COMMENTS_COLLAPSED_STORAGE_KEY, "1");
    expect(store.isCollapsed()).toBe(true);

    const resubscribe = store.subscribe(() => {
      notifications += 1;
    });
    map.delete(DOC_COMMENTS_COLLAPSED_STORAGE_KEY);
    store.reloadFromStorage();
    expect([store.isCollapsed(), notifications]).toEqual([false, 2]);
    resubscribe();

    const broken: DocCommentsPaneStorage = {
      getItem: () => {
        throw new Error("blocked");
      },
      setItem: () => {
        throw new Error("blocked");
      },
      removeItem: () => {
        throw new Error("blocked");
      },
    };
    const fallbackStore = createDocCommentsPaneStore(broken);
    expect(fallbackStore.isCollapsed()).toBe(false);
    fallbackStore.setCollapsed(true);
    expect(fallbackStore.isCollapsed()).toBe(true);

    // Quota-full storage (`getItem` still reads stale value, `setItem` throws): keep the new choice in memory.
    const quotaFull: DocCommentsPaneStorage = {
      getItem: () => null,
      setItem: () => {
        throw new Error("QuotaExceededError");
      },
      removeItem: () => {
        throw new Error("QuotaExceededError");
      },
    };
    const quotaStore = createDocCommentsPaneStore(quotaFull);
    let quotaEvents = 0;
    const unsubQuota = quotaStore.subscribe(() => {
      quotaEvents += 1;
    });
    expect(quotaStore.isCollapsed()).toBe(false);
    quotaStore.setCollapsed(true);
    expect([quotaStore.isCollapsed(), quotaEvents]).toEqual([true, 1]);
    quotaStore.setCollapsed(false);
    expect([quotaStore.isCollapsed(), quotaEvents]).toEqual([false, 2]);
    quotaStore.setCollapsed(true);
    expect([quotaStore.isCollapsed(), quotaEvents]).toEqual([true, 3]);
    unsubQuota();
  });

  it("describes the Comments toggle with signal or amber attention badges when collapsed", () => {
    expect(describeDocCommentsToggle({ collapsed: false, openCount: 0, draftCount: 0 })).toEqual({
      title: "Hide comments",
      badge: undefined,
    });
    expect(describeDocCommentsToggle({ collapsed: true, openCount: 0, draftCount: 0 })).toEqual({
      title: "Show comments",
      badge: undefined,
    });
    expect(describeDocCommentsToggle({ collapsed: false, openCount: 3, draftCount: 0 })).toEqual({
      title: "Hide comments (3 open)",
      badge: { text: "3", tone: "neutral", srSuffix: " open" },
    });
    // Blue only when something there is unread, not for the reader's own open comment (T-1693:47).
    expect(describeDocCommentsToggle({ collapsed: true, openCount: 1, draftCount: 0 }).badge).toEqual({
      text: "1", tone: "neutral", srSuffix: " open",
    });
    expect(describeDocCommentsToggle({ collapsed: true, openCount: 3, draftCount: 1, hasUnseenActivity: true })).toEqual({
      title: "Show comments (3 open, 1 draft, unread)",
      badge: { text: "3", tone: "signal", srSuffix: " open, 1 draft, unread" },
    });
    expect(describeDocCommentsToggle({ collapsed: true, openCount: 0, draftCount: 2 })).toEqual({
      title: "Show comments (2 drafts)",
      badge: { text: "2", tone: "amber", srSuffix: " drafts" },
    });
    expect(describeDocCommentsToggle({ collapsed: true, openCount: 0, draftCount: 0, hasUnseenActivity: true })).toEqual({
      title: "Show comments (unread)",
      badge: { text: "new", tone: "signal", srSuffix: "" },
    });
  });

  it("aggregates creator and block contributors, suppresses duplicate Masthead H1s, and detects unsaved drafts and Cmd/Ctrl+Enter", () => {
    const handles = docContributors("marlow", [
      { start: 0, end: 10, author: "marlow", version: 1 },
      { start: 10, end: 20, author: "max", version: 2 },
      { start: 20, end: 30, author: "tibo", version: 3 },
      { start: 30, end: 40, author: "tibo", version: 3 },
      { start: 40, end: 50, author: "pick", version: 4 },
    ]);
    expect(handles).toEqual(["marlow", "tibo", "max", "pick"]);
    expect(formatDocContributorsLabel(["marlow"])).toEqual({ text: "@marlow", title: "@marlow" });
    expect(formatDocContributorsLabel(["marlow", "tibo"])).toEqual({
      text: "@marlow, @tibo",
      title: "@marlow, @tibo",
    });
    expect(formatDocContributorsLabel(handles)).toEqual({
      text: "@marlow +3",
      title: "@marlow, @tibo, @max, @pick",
    });

    const withLeadingH1 = "# Architecture Spec\n\n> Summary\n\n## Section\n";
    expect(shouldShowMastheadTitle(withLeadingH1, extractDocOutline(withLeadingH1))).toBe(false);
    const withoutLeadingH1 = "## Context\n\nStarts directly with an H2.\n";
    expect(shouldShowMastheadTitle(withoutLeadingH1, extractDocOutline(withoutLeadingH1))).toBe(true);
    const proseBeforeH1 = "Intro note.\n\n# Later Heading\n";
    expect(shouldShowMastheadTitle(proseBeforeH1, extractDocOutline(proseBeforeH1))).toBe(true);

    expect(hasUnsavedDocDraft(undefined, 2, "body")).toBe(false);
    expect(hasUnsavedDocDraft({ baseVersion: 2, content: "body" }, 2, "body")).toBe(false);
    expect(hasUnsavedDocDraft({ baseVersion: 2, content: "edited" }, 2, "body")).toBe(true);
    expect(hasUnsavedDocDraft({ baseVersion: 1, content: "body" }, 2, "body")).toBe(true);

    expect(isCommentSubmitChord({ key: "Enter", metaKey: true })).toBe(true);
    expect(isCommentSubmitChord({ key: "Enter", ctrlKey: true })).toBe(true);
    expect(isCommentSubmitChord({ key: "Enter" })).toBe(false);
    expect(isCommentSubmitChord({ key: "Enter", metaKey: true, shiftKey: true })).toBe(false);
    expect(isCommentSubmitChord({ key: "Enter", metaKey: true, isComposing: true })).toBe(false);

    expect(formatDocPrintDate("2026-12-09T16:55:00.000Z")).toBe("2026-12-09");
    expect(formatDocPrintDate("not-a-date")).toBe("");
    expect(
      formatDocPrintColophon({
        ref: "D-12",
        version: 4,
        status: "settled",
        updated_at: "2026-12-09T16:55:00.000Z",
      }),
    ).toBe("D-12 · v4 · settled · 2026-12-09");
  });
});

const unlike = (name: string, content: string) => headingUnlikeName(name, content, extractDocOutline(content));

describe("headingUnlikeName", () => {
  it("finds the heading a text opens with when it is not the Doc's name", () => {
    expect(unlike("旧的名字", "\n\n# All servers on `HTTP`\n\nText.\n")).toBe("All servers on HTTP");
    expect(unlike("Plan", "Plan B\n======\n\nText.\n")).toBe("Plan B");
    expect(unlike("Plan", "# Plan b\nText right under it.\n\n# Plan\n")).toBe("Plan b");
  });

  it("finds none where they say the same or the text opens with something else", () => {
    expect(unlike("Plan", "# Plan\n\nText.\n")).toBeUndefined();
    expect(unlike("Use  `pier doc`", "# Use `pier doc`\n")).toBeUndefined();
    expect(unlike("Use pier doc", "# Use `pier doc` #\r\n\r\nText.\r\n")).toBeUndefined();
    expect(unlike("a *b* c", "# a \\*b\\* c\n")).toBeUndefined();
    // The link's address comes later in the text.
    expect(unlike("Plan", "# [Plan][plan]\n\n[plan]: /somewhere\n")).toBeUndefined();
    for (const content of ["", "#\n\nText.\n", "#\nText.\n", "# #\nText.\n", "## Context\n", "Intro.\n\n# Later\n", "    # code\n", "```\n# code\n```\n"]) {
      expect(unlike("Plan", content)).toBeUndefined();
    }
  });
});
