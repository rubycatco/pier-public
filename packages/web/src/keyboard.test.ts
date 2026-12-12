import { describe, expect, it, vi } from "vitest";

import {
  createCompositionTracker,
  createEscapeStack,
  enterKeyAction,
  isEditableTarget,
  isImeComposing,
  parentListHashForHash,
  SHORTCUT_SECTIONS,
  shouldNavigateUpOnKey,
  shouldOpenSearchOnKey,
  shouldToggleShortcutsOnKey,
} from "./keyboard.ts";

describe("IME composition detection", () => {
  it("treats isComposing, tracked composition, keyCode 229, and Process as active composition", () => {
    expect(isImeComposing({ key: "Enter" })).toBe(false);
    expect(isImeComposing({ key: "Enter", isComposing: true })).toBe(true);
    expect(isImeComposing({ key: "Enter" }, true)).toBe(true);
    expect(isImeComposing({ key: "Enter", keyCode: 229 })).toBe(true);
    expect(isImeComposing({ key: "Escape", keyCode: 229 })).toBe(true);
    expect(isImeComposing({ key: "Process", keyCode: 13 })).toBe(true);
  });

  it("handles both W3C keydown-before-compositionend and Safari compositionend-before-keydown sequences", () => {
    vi.useFakeTimers();
    try {
      const tracker = createCompositionTracker();

      // W3C / Chromium order: keydown(Enter, composing) -> compositionend -> immediate Enter submits.
      tracker.onCompositionStart();
      expect(tracker.isActive()).toBe(true);
      expect(tracker.isComposingKey({ key: "Enter", isComposing: true, keyCode: 229 })).toBe(true);
      tracker.onCompositionEnd();
      expect(tracker.isActive()).toBe(false);
      // Even 0ms later in the same tick, the next non-composing Enter is not swallowed.
      expect(tracker.isComposingKey({ key: "Enter", isComposing: false, keyCode: 13 })).toBe(false);

      // Safari / WebKit bug 165004 order: compositionend fires right before confirming Enter keydown (keyCode 13).
      tracker.onCompositionStart();
      expect(tracker.isComposingKey({ key: "n", keyCode: 229 })).toBe(true);
      expect(tracker.isComposingKey({ key: "i", keyCode: 229 })).toBe(true);
      tracker.onCompositionEnd();
      // Trailing confirming Enter right after compositionend is recognized as part of composition.
      expect(tracker.isComposingKey({ key: "Enter", isComposing: false, keyCode: 13 })).toBe(true);
      // Pressing Enter again submits cleanly.
      expect(tracker.isComposingKey({ key: "Enter", isComposing: false, keyCode: 13 })).toBe(false);

      // Mouse candidate selection with no trailing keydown clears after the short window.
      tracker.onCompositionStart();
      tracker.onCompositionEnd();
      vi.advanceTimersByTime(20);
      expect(tracker.isComposingKey({ key: "Enter", isComposing: false, keyCode: 13 })).toBe(false);

      tracker.dispose();
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("Enter submission and newline rules", () => {
  it("submits on desktop Enter and Cmd/Ctrl+Enter while keeping Shift+Enter and Alt+Enter for newlines", () => {
    expect(enterKeyAction({ key: "Enter", keyCode: 13 }, { coarsePointer: false, canSubmit: true })).toBe("submit");
    expect(enterKeyAction({ key: "Enter", metaKey: true }, { coarsePointer: false, canSubmit: true })).toBe("submit");
    expect(enterKeyAction({ key: "Enter", ctrlKey: true }, { coarsePointer: false, canSubmit: true })).toBe("submit");
    expect(enterKeyAction({ key: "Enter", shiftKey: true }, { coarsePointer: false, canSubmit: true })).toBe(
      "passthrough",
    );
    expect(enterKeyAction({ key: "Enter", altKey: true }, { coarsePointer: false, canSubmit: true })).toBe(
      "passthrough",
    );
    expect(enterKeyAction({ key: "a" }, { coarsePointer: false, canSubmit: true })).toBe("passthrough");
  });

  it("lets Return insert a newline on touch screens while allowing external keyboard Cmd/Ctrl+Enter", () => {
    expect(enterKeyAction({ key: "Enter" }, { coarsePointer: true, canSubmit: true })).toBe("passthrough");
    expect(enterKeyAction({ key: "Enter", metaKey: true }, { coarsePointer: true, canSubmit: true })).toBe("submit");
    expect(enterKeyAction({ key: "Enter", ctrlKey: true }, { coarsePointer: true, canSubmit: true })).toBe("submit");
    expect(
      enterKeyAction({ key: "Enter", metaKey: true, shiftKey: true }, { coarsePointer: true, canSubmit: true }),
    ).toBe("passthrough");
  });

  it("never submits while IME is composing or when keyCode is 229", () => {
    expect(
      enterKeyAction({ key: "Enter", isComposing: true }, { coarsePointer: false, canSubmit: true }),
    ).toBe("passthrough");
    expect(
      enterKeyAction({ key: "Enter", keyCode: 229 }, { coarsePointer: false, canSubmit: true }),
    ).toBe("passthrough");
    expect(
      enterKeyAction({ key: "Enter" }, { coarsePointer: false, canSubmit: true, composing: true }),
    ).toBe("passthrough");
  });

  it("suppresses auto-repeated Enter (holding Enter to open an approval box) and gated submissions", () => {
    expect(enterKeyAction({ key: "Enter", repeat: true }, { coarsePointer: false, canSubmit: true })).toBe("suppress");
    expect(
      enterKeyAction({ key: "Enter", metaKey: true, repeat: true }, { coarsePointer: true, canSubmit: true }),
    ).toBe("suppress");
    // Blank Answer or busy submission in flight: prevents stray newline without submitting.
    expect(enterKeyAction({ key: "Enter" }, { coarsePointer: false, canSubmit: false })).toBe("suppress");
    // Already-prevented events (such as @ mention candidate pick) pass through untouched.
    expect(
      enterKeyAction({ key: "Enter", defaultPrevented: true }, { coarsePointer: false, canSubmit: true }),
    ).toBe("passthrough");
  });
});

describe("Escape layer stack", () => {
  it("dismisses one layer per Escape press, prioritizing overlays/subforms above base sidebars even when mounted together", () => {
    const stack = createEscapeStack();
    const closed: string[] = [];

    // Simulate React mounting a child subform ("answer") in the same commit before its parent SidePane ("task-pane").
    let unregisterAnswer: (() => void) | undefined;
    let unregisterPane: (() => void) | undefined;
    unregisterAnswer = stack.register("overlay", () => {
      closed.push("answer");
      unregisterAnswer?.();
    });
    unregisterPane = stack.register("pane", () => {
      closed.push("task-pane");
      unregisterPane?.();
    });

    expect(stack.size()).toBe(2);

    // 1st Escape collapses only the Answer subform.
    expect(stack.handleKeyDown({ key: "Escape" })).toBe(true);
    expect(closed).toEqual(["answer"]);
    expect(stack.size()).toBe(1);

    // 2nd Escape closes the Task sidebar.
    expect(stack.handleKeyDown({ key: "Escape" })).toBe(true);
    expect(closed).toEqual(["answer", "task-pane"]);
    expect(stack.size()).toBe(0);

    // 3rd Escape with nothing open is unhandled.
    expect(stack.handleKeyDown({ key: "Escape" })).toBe(false);
  });

  it("uses LIFO order among multiple active overlays in the same tier", () => {
    const stack = createEscapeStack();
    const closed: string[] = [];

    const unPane = stack.register("pane", () => closed.push("pane"));
    let unAsk: (() => void) | undefined;
    unAsk = stack.register("overlay", () => {
      closed.push("ask");
      unAsk?.();
    });
    let unDecision: (() => void) | undefined;
    unDecision = stack.register("overlay", () => {
      closed.push("decision");
      unDecision?.();
    });

    expect(stack.handleKeyDown({ key: "Escape" })).toBe(true);
    expect(closed).toEqual(["decision"]);

    expect(stack.handleKeyDown({ key: "Escape" })).toBe(true);
    expect(closed).toEqual(["decision", "ask"]);

    expect(stack.handleKeyDown({ key: "Escape" })).toBe(true);
    expect(closed).toEqual(["decision", "ask", "pane"]);
    unPane();
  });

  it("ignores Escape during IME composition, auto-repeat, modifier chords, or while a popup/dialog owns Escape", () => {
    const stack = createEscapeStack();
    const onDismiss = vi.fn();
    stack.register("pane", onDismiss);

    expect(stack.handleKeyDown({ key: "Escape", isComposing: true })).toBe(false);
    expect(stack.handleKeyDown({ key: "Escape", keyCode: 229 })).toBe(false);
    expect(stack.handleKeyDown({ key: "Escape" }, { composing: true })).toBe(false);
    expect(stack.handleKeyDown({ key: "Escape", repeat: true })).toBe(false);
    expect(stack.handleKeyDown({ key: "Escape", defaultPrevented: true })).toBe(false);
    expect(stack.handleKeyDown({ key: "Escape", shiftKey: true })).toBe(false);
    expect(stack.handleKeyDown({ key: "Escape", metaKey: true })).toBe(false);
    expect(stack.handleKeyDown({ key: "Escape", ctrlKey: true })).toBe(false);
    expect(stack.handleKeyDown({ key: "Escape", altKey: true })).toBe(false);
    expect(stack.handleKeyDown({ key: "Escape" }, { hasOpenPopup: true })).toBe(false);
    expect(onDismiss).not.toHaveBeenCalled();

    expect(stack.handleKeyDown({ key: "Escape" })).toBe(true);
    expect(onDismiss).toHaveBeenCalledOnce();
  });
});

describe("Keyboard shortcuts (?) trigger and reference table", () => {
  it("detects inputs, textareas, selects, contenteditable regions, and combobox/menu controls as editable", () => {
    expect(isEditableTarget(null)).toBe(false);
    expect(isEditableTarget({ tagName: "BUTTON", closest: () => null })).toBe(false);
    expect(isEditableTarget({ tagName: "A", closest: () => null })).toBe(false);
    expect(isEditableTarget({ tagName: "INPUT" })).toBe(true);
    expect(isEditableTarget({ tagName: "textarea" })).toBe(true);
    expect(isEditableTarget({ tagName: "SELECT" })).toBe(true);
    expect(isEditableTarget({ tagName: "DIV", isContentEditable: true })).toBe(true);
    expect(
      isEditableTarget({
        tagName: "DIV",
        getAttribute: (name) => (name === "contenteditable" ? "true" : null),
      }),
    ).toBe(true);
    expect(
      isEditableTarget({
        tagName: "BUTTON",
        closest: (selector) => (selector.includes('[role="combobox"]') ? {} : null),
      }),
    ).toBe(true);
    expect(
      isEditableTarget({
        tagName: "DIV",
        closest: (selector) => (selector.includes('[role="menu"]:not([data-closed])') ? null : {}),
      }),
    ).toBe(false);
  });

  it("toggles shortcuts on ? only outside editable fields, IME composition, modifiers, and other modals", () => {
    expect(shouldToggleShortcutsOnKey({ key: "?", shiftKey: true }, { editableTarget: false })).toBe(true);
    expect(shouldToggleShortcutsOnKey({ key: "?" }, { editableTarget: false })).toBe(true);
    expect(shouldToggleShortcutsOnKey({ key: "?", shiftKey: true }, { editableTarget: true })).toBe(false);
    expect(shouldToggleShortcutsOnKey({ key: "?", isComposing: true }, { editableTarget: false })).toBe(false);
    expect(shouldToggleShortcutsOnKey({ key: "?", keyCode: 229 }, { editableTarget: false })).toBe(false);
    expect(shouldToggleShortcutsOnKey({ key: "?" }, { editableTarget: false, composing: true })).toBe(false);
    expect(shouldToggleShortcutsOnKey({ key: "?", metaKey: true }, { editableTarget: false })).toBe(false);
    expect(shouldToggleShortcutsOnKey({ key: "?", ctrlKey: true }, { editableTarget: false })).toBe(false);
    expect(shouldToggleShortcutsOnKey({ key: "?", altKey: true }, { editableTarget: false })).toBe(false);
    expect(shouldToggleShortcutsOnKey({ key: "?", repeat: true }, { editableTarget: false })).toBe(false);
    expect(shouldToggleShortcutsOnKey({ key: "?" }, { editableTarget: false, hasBlockingModal: true })).toBe(false);
  });

  it("triggers global u/U navigation only outside editable fields, IME composition, modifiers, auto-repeat, and open popups", () => {
    expect(shouldNavigateUpOnKey({ key: "u" }, { editableTarget: false })).toBe(true);
    expect(shouldNavigateUpOnKey({ key: "U", shiftKey: true }, { editableTarget: false })).toBe(true);
    expect(shouldNavigateUpOnKey({ key: "u" }, { editableTarget: true })).toBe(false);
    expect(shouldNavigateUpOnKey({ key: "u", isComposing: true }, { editableTarget: false })).toBe(false);
    expect(shouldNavigateUpOnKey({ key: "u", keyCode: 229 }, { editableTarget: false })).toBe(false);
    expect(shouldNavigateUpOnKey({ key: "u" }, { editableTarget: false, composing: true })).toBe(false);
    expect(shouldNavigateUpOnKey({ key: "u", metaKey: true }, { editableTarget: false })).toBe(false);
    expect(shouldNavigateUpOnKey({ key: "u", ctrlKey: true }, { editableTarget: false })).toBe(false);
    expect(shouldNavigateUpOnKey({ key: "u", altKey: true }, { editableTarget: false })).toBe(false);
    expect(shouldNavigateUpOnKey({ key: "u", repeat: true }, { editableTarget: false })).toBe(false);
    expect(shouldNavigateUpOnKey({ key: "u", defaultPrevented: true }, { editableTarget: false })).toBe(false);
    expect(shouldNavigateUpOnKey({ key: "u" }, { editableTarget: false, hasOpenPopup: true })).toBe(false);
    expect(shouldNavigateUpOnKey({ key: "j" }, { editableTarget: false })).toBe(false);
  });

  it("opens search on / outside text fields, popups and composition, without modifiers", () => {
    expect(shouldOpenSearchOnKey({ key: "/" }, { editableTarget: false })).toBe(true);
    expect(shouldOpenSearchOnKey({ key: "/" }, { editableTarget: true })).toBe(false);
    expect(shouldOpenSearchOnKey({ key: "/" }, { editableTarget: false, hasOpenPopup: true })).toBe(false);
    expect(shouldOpenSearchOnKey({ key: "/" }, { editableTarget: false, composing: true })).toBe(false);
    expect(shouldOpenSearchOnKey({ key: "/", keyCode: 229 }, { editableTarget: false })).toBe(false);
    expect(shouldOpenSearchOnKey({ key: "/", metaKey: true }, { editableTarget: false })).toBe(false);
    expect(shouldOpenSearchOnKey({ key: "/", ctrlKey: true }, { editableTarget: false })).toBe(false);
    expect(shouldOpenSearchOnKey({ key: "/", repeat: true }, { editableTarget: false })).toBe(false);
    expect(shouldOpenSearchOnKey({ key: "/", defaultPrevented: true }, { editableTarget: false })).toBe(false);
    expect(shouldOpenSearchOnKey({ key: "?" }, { editableTarget: false })).toBe(false);
  });

  it("maps Docs, threads, and full-page Tasks to their parent list or channel for global u navigation", () => {
    expect(parentListHashForHash("#/d/D-12")).toBe("#/docs");
    expect(parentListHashForHash("#/d/d-12?section=overview")).toBe("#/docs");
    expect(parentListHashForHash("#/docs/D-12")).toBe("#/docs");

    expect(parentListHashForHash("#/c/general%3A12")).toBe("#/c/general");
    expect(parentListHashForHash("#/c/general:12")).toBe("#/c/general");
    expect(parentListHashForHash("#/dm/pick%3A12")).toBe("#/dm/pick");
    expect(parentListHashForHash("#/dm/pick:12")).toBe("#/dm/pick");
    expect(parentListHashForHash("#/c/pier-dogfooding/221")).toBe("#/c/pier-dogfooding");
    expect(parentListHashForHash("#/t/11111111-1111-4111-8111-111111111111%3A18")).toBe(
      "#/t/11111111-1111-4111-8111-111111111111",
    );

    expect(parentListHashForHash("#/t/T-176")).toBe("#/board");
    expect(parentListHashForHash("#/tasks/T-176")).toBe("#/board");

    expect(parentListHashForHash("#/docs")).toBeUndefined();
    expect(parentListHashForHash("#/board")).toBeUndefined();
    expect(parentListHashForHash("#/board?task=T-176")).toBeUndefined();
    expect(parentListHashForHash("#/activity?task=T-176")).toBeUndefined();
    expect(parentListHashForHash("#/c/general")).toBeUndefined();
    expect(parentListHashForHash("#/c/general?task=T-176")).toBeUndefined();
    expect(parentListHashForHash("#/c/general?details=1")).toBeUndefined();
    expect(parentListHashForHash("#/t/11111111-1111-4111-8111-111111111111")).toBeUndefined();
  });

  it("lists Esc, U, ?, Enter/Shift+Enter, Activity J/K, Board H/J/K/L, Docs, and Runs shortcuts", () => {
    const titles = SHORTCUT_SECTIONS.map((section) => section.title);
    expect(titles).toEqual([
      "Everywhere",
      "Messages & Task replies",
      "Activity",
      "Board",
      "Docs",
      "Runs",
      "Image preview",
    ]);
    const everywhereSection = SHORTCUT_SECTIONS.find((section) => section.title === "Everywhere");
    const everywhereKeys = everywhereSection?.items.flatMap((item) => item.keys.flat()) ?? [];
    expect(everywhereKeys).toEqual(expect.arrayContaining(["Esc", "U", "/", "?"]));
    const activitySection = SHORTCUT_SECTIONS.find((section) => section.title === "Activity");
    const activityKeys = activitySection?.items.flatMap((item) => item.keys.flat()) ?? [];
    expect(activityKeys).toEqual(expect.arrayContaining(["↑", "↓", "J", "K", "Enter"]));
    const boardSection = SHORTCUT_SECTIONS.find((section) => section.title === "Board");
    const boardKeys = boardSection?.items.flatMap((item) => item.keys.flat()) ?? [];
    expect(boardKeys).toEqual(expect.arrayContaining(["↑", "↓", "←", "→", "H", "J", "K", "L", "Enter"]));
    const docsSection = SHORTCUT_SECTIONS.find((section) => section.title === "Docs");
    const docsKeys = docsSection?.items.flatMap((item) => item.keys.flat()) ?? [];
    expect(docsKeys).toEqual(expect.arrayContaining(["↑", "↓", "J", "K", "Enter", "⌘", "Ctrl"]));
    const runsSection = SHORTCUT_SECTIONS.find((section) => section.title === "Runs");
    const runsKeys = runsSection?.items.flatMap((item) => item.keys.flat()) ?? [];
    expect(runsKeys).toEqual(expect.arrayContaining(["↑", "↓", "J", "K", "Enter"]));
  });
});
