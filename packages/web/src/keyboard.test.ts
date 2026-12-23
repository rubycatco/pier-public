import { describe, expect, it, vi } from "vitest";
import { SHORTCUT_SECTIONS } from "./shortcutHelp.ts";

import {
  createCompositionTracker,
  createEscapeStack,
  createFocusHold,
  createGoSequence,
  enterKeyAction,
  GO_SEQUENCE_MS,
  indicatesHardwareKeyboard,
  isApplePlatform,
  isCommandPaletteKey,
  isEditableTarget,
  isImeComposing,
  parentListHashForHash,
  shouldNavigateUpOnKey,
  shouldOpenSearchOnKey,
  shouldStartNewTaskOnKey,
  shouldToggleShortcutsOnKey,
  sidebarStepForKey,
  stepSidebarRow,
} from "./keyboard.ts";

it("distinguishes physical keyboard use from touch typing, composition and synthetic keys", () => {
  const key = { key: "k", code: "KeyK", isTrusted: true };
  const field = { composing: false, editableTarget: true };
  const page = { composing: false, editableTarget: false };
  expect(indicatesHardwareKeyboard(key, field)).toBe(false);
  expect(indicatesHardwareKeyboard({ ...key, code: "" }, page)).toBe(false);
  expect(indicatesHardwareKeyboard({ ...key, isTrusted: false }, page)).toBe(false);
  expect(indicatesHardwareKeyboard(key, { ...page, composing: true })).toBe(false);
  expect(indicatesHardwareKeyboard(key, page)).toBe(true);
  expect(indicatesHardwareKeyboard({ ...key, metaKey: true }, field)).toBe(true);
  expect(indicatesHardwareKeyboard({ ...key, key: "Tab", code: "Tab" }, field)).toBe(true);
});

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

    expect(parentListHashForHash("#/c/general%3A12")).toBe("#/c/general");
    expect(parentListHashForHash("#/c/general:12")).toBe("#/c/general");
    expect(parentListHashForHash("#/dm/pick%3A12")).toBe("#/dm/pick");
    expect(parentListHashForHash("#/dm/pick:12")).toBe("#/dm/pick");
    expect(parentListHashForHash("#/t/11111111-1111-4111-8111-111111111111%3A18")).toBe(
      "#/t/11111111-1111-4111-8111-111111111111",
    );

    expect(parentListHashForHash("#/t/T-176")).toBe("#/board");
    expect(parentListHashForHash("#/t/T-176?m=5")).toBe("#/board");
    expect(parentListHashForHash("#/c/general%3A12?m=3")).toBe("#/c/general");
    expect(parentListHashForHash("#/t/T-176?m=5&details=1")).toBeUndefined();

    expect(parentListHashForHash("#/docs")).toBeUndefined();
    expect(parentListHashForHash("#/board")).toBeUndefined();
    expect(parentListHashForHash("#/board?task=T-176")).toBeUndefined();
    expect(parentListHashForHash("#/activity?task=T-176")).toBeUndefined();
    expect(parentListHashForHash("#/c/general")).toBeUndefined();
    expect(parentListHashForHash("#/c/general?task=T-176")).toBeUndefined();
    expect(parentListHashForHash("#/c/general?details=1")).toBeUndefined();
    expect(parentListHashForHash("#/t/11111111-1111-4111-8111-111111111111")).toBeUndefined();
  });

  it("lists Esc, U, ?, Enter/Shift+Enter, sidebar ⌘⇧↑/↓, Activity J/K, Board H/J/K/L, Docs, and Runs shortcuts", () => {
    const titles = SHORTCUT_SECTIONS.map((section) => section.title);
    expect(titles).toEqual([
      "Everywhere",
      "Go to",
      "Command palette",
      "Messages & Task replies",
      "Sidebar",
      "Threads & Activity",
      "Board",
      "Docs",
      "Runs",
      "Image preview",
    ]);
    const everywhereSection = SHORTCUT_SECTIONS.find((section) => section.title === "Everywhere");
    const everywhereKeys = everywhereSection?.items.flatMap((item) => item.keys.flat()) ?? [];
    expect(everywhereKeys).toEqual(expect.arrayContaining(["Esc", "U", "/", "?", "⌘", "Ctrl", "K", "C"]));
    const goKeys = SHORTCUT_SECTIONS.find((section) => section.title === "Go to")?.items.map((item) => item.keys) ?? [];
    expect(goKeys).toEqual([[["G", "T"]], [["G", "Q"]], [["G", "B"]], [["G", "D"]], [["G", "S"]], [["G", "R"]], [["G", "A"]]]);
    const sidebarSection = SHORTCUT_SECTIONS.find((section) => section.title === "Sidebar");
    expect(sidebarSection?.items.map((item) => item.keys.map((group) => group.join("+")))).toEqual([
      ["⌥+↑", "⌥+↓"],
      ["⌥+Shift+↑", "⌥+Shift+↓"],
      ["⌘+Shift+↑", "Ctrl+Shift+↑"],
      ["⌘+Shift+↓", "Ctrl+Shift+↓"],
    ]);
    const activitySection = SHORTCUT_SECTIONS.find((section) => section.title === "Threads & Activity");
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

const plain = { editableTarget: false, composing: false, hasOpenPopup: false };

describe("command palette key (T-425)", () => {
  it("is ⌘K on Apple platforms and Ctrl+K elsewhere, in text fields too, but not while composing", () => {
    expect(isCommandPaletteKey({ key: "k", metaKey: true }, { apple: true })).toBe(true);
    expect(isCommandPaletteKey({ key: "K", metaKey: true }, { apple: true })).toBe(true);
    // Ctrl+K deletes to the end of the line in a Mac text field.
    expect(isCommandPaletteKey({ key: "k", ctrlKey: true }, { apple: true })).toBe(false);
    expect(isCommandPaletteKey({ key: "k", ctrlKey: true }, { apple: false })).toBe(true);
    expect(isCommandPaletteKey({ key: "k", metaKey: true }, { apple: false })).toBe(false);
    expect(isCommandPaletteKey({ key: "k" }, { apple: true })).toBe(false);
    expect(isCommandPaletteKey({ key: "k", metaKey: true, shiftKey: true }, { apple: true })).toBe(false);
    expect(isCommandPaletteKey({ key: "k", metaKey: true, altKey: true }, { apple: true })).toBe(false);
    expect(isCommandPaletteKey({ key: "k", metaKey: true, repeat: true }, { apple: true })).toBe(false);
    expect(isCommandPaletteKey({ key: "k", metaKey: true, defaultPrevented: true }, { apple: true })).toBe(false);
    expect(isCommandPaletteKey({ key: "k", metaKey: true, keyCode: 229 }, { apple: true })).toBe(false);
    expect(isCommandPaletteKey({ key: "k", metaKey: true }, { apple: true, composing: true })).toBe(false);
  });

  it("tells Apple platforms by platform or user agent", () => {
    expect(isApplePlatform({ platform: "MacIntel" })).toBe(true);
    expect(isApplePlatform({ platform: "iPad" })).toBe(true);
    expect(isApplePlatform({ platform: "", userAgent: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)" })).toBe(true);
    expect(isApplePlatform({ platform: "Win32", userAgent: "Mozilla/5.0 (Windows NT 10.0; Win64; x64)" })).toBe(false);
    expect(isApplePlatform({ platform: "Linux x86_64" })).toBe(false);
    expect(
      isApplePlatform({ platform: "Linux x86_64", userAgent: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15" }),
    ).toBe(false);
  });
});

describe("g then a letter, and c (T-425)", () => {
  it("opens the page for the letter pressed within the window after g", () => {
    const go = createGoSequence();
    expect(go.onKey({ key: "g" }, plain, 1_000)).toBe("pending");
    expect(go.onKey({ key: "b" }, plain, 1_000 + GO_SEQUENCE_MS)).toBe("#/board");
    expect(go.onKey({ key: "g" }, plain, 5_000)).toBe("pending");
    expect(go.onKey({ key: "a" }, plain, 5_100)).toBe("#/activity");
    expect(go.onKey({ key: "g" }, plain, 6_000)).toBe("pending");
    expect(go.onKey({ key: "D" }, plain, 6_100)).toBe("#/docs");
    expect(go.onKey({ key: "g" }, plain, 7_000)).toBe("pending");
    expect(go.onKey({ key: "s" }, plain, 7_100)).toBe("#/saved");
    expect(go.onKey({ key: "g" }, plain, 8_000)).toBe("pending");
    expect(go.onKey({ key: "r" }, plain, 8_100)).toBe("#/runs");
    go.onKey({ key: "g" }, plain, 9_000);
    expect(go.onKey({ key: "t" }, plain, 9_100)).toBe("#/threads");
    go.onKey({ key: "g" }, plain, 10_000);
    expect(go.onKey({ key: "Q" }, plain, 10_100)).toBe("#/board?view=decisions");
  });

  it("lets a late, unknown or second letter do what it does alone", () => {
    const go = createGoSequence();
    expect(go.onKey({ key: "b" }, plain, 0)).toBeUndefined();
    go.onKey({ key: "g" }, plain, 1_000);
    expect(go.onKey({ key: "b" }, plain, 1_001 + GO_SEQUENCE_MS)).toBeUndefined();
    go.onKey({ key: "g" }, plain, 5_000);
    expect(go.onKey({ key: "j" }, plain, 5_100)).toBeUndefined();
    // The sequence is over: b alone does nothing.
    expect(go.onKey({ key: "b" }, plain, 5_200)).toBeUndefined();
    go.onKey({ key: "g" }, plain, 6_000);
    expect(go.onKey({ key: "g" }, plain, 6_100)).toBe("pending");
    expect(go.onKey({ key: "b" }, plain, 6_200)).toBe("#/board");
  });

  it("ignores g and its letter in text fields, popups, composition, and with modifiers", () => {
    const go = createGoSequence();
    expect(go.onKey({ key: "g" }, { ...plain, editableTarget: true }, 0)).toBeUndefined();
    expect(go.onKey({ key: "b" }, plain, 10)).toBeUndefined();
    expect(go.onKey({ key: "g" }, { ...plain, hasOpenPopup: true }, 20)).toBeUndefined();
    expect(go.onKey({ key: "g", metaKey: true }, plain, 30)).toBeUndefined();
    expect(go.onKey({ key: "g", keyCode: 229 }, plain, 40)).toBeUndefined();
    go.onKey({ key: "g" }, plain, 100);
    // The letter typed into a field that took focus meanwhile stays text.
    expect(go.onKey({ key: "b" }, { ...plain, editableTarget: true }, 200)).toBeUndefined();
    expect(go.onKey({ key: "b" }, plain, 300)).toBeUndefined();
  });

  it("starts a new Task on c only outside text fields and popups", () => {
    expect(shouldStartNewTaskOnKey({ key: "c" }, plain)).toBe(true);
    expect(shouldStartNewTaskOnKey({ key: "C" }, plain)).toBe(true);
    expect(shouldStartNewTaskOnKey({ key: "c" }, { ...plain, editableTarget: true })).toBe(false);
    expect(shouldStartNewTaskOnKey({ key: "c" }, { ...plain, hasOpenPopup: true })).toBe(false);
    expect(shouldStartNewTaskOnKey({ key: "c", metaKey: true }, plain)).toBe(false);
    expect(shouldStartNewTaskOnKey({ key: "c", ctrlKey: true }, plain)).toBe(false);
    expect(shouldStartNewTaskOnKey({ key: "c", repeat: true }, plain)).toBe(false);
    expect(shouldStartNewTaskOnKey({ key: "c", isComposing: true }, plain)).toBe(false);
    expect(shouldStartNewTaskOnKey({ key: "x" }, plain)).toBe(false);
  });
});

describe("stepping through the sidebar (T-425)", () => {
  it("reads Option/Alt with ↑ ↓, and Shift for unread rows, outside text fields only", () => {
    expect(sidebarStepForKey({ key: "ArrowDown", altKey: true }, plain)).toEqual({ direction: 1, unreadOnly: false });
    expect(sidebarStepForKey({ key: "ArrowUp", altKey: true }, plain)).toEqual({ direction: -1, unreadOnly: false });
    expect(sidebarStepForKey({ key: "ArrowDown", altKey: true, shiftKey: true }, plain)).toEqual({ direction: 1, unreadOnly: true });
    expect(sidebarStepForKey({ key: "ArrowDown", altKey: true, repeat: true }, plain)).toEqual({ direction: 1, unreadOnly: false });
    expect(sidebarStepForKey({ key: "ArrowDown" }, plain)).toBeUndefined();
    // Text fields keep Option+↑ ↓ for moving the caret and selecting by paragraph.
    expect(sidebarStepForKey({ key: "ArrowDown", altKey: true }, { ...plain, editableTarget: true })).toBeUndefined();
    expect(sidebarStepForKey({ key: "ArrowDown", altKey: true, shiftKey: true }, { ...plain, editableTarget: true })).toBeUndefined();
    expect(sidebarStepForKey({ key: "ArrowDown", altKey: true }, { ...plain, hasOpenPopup: true })).toBeUndefined();
    // ⌘⇧↑ ↓ on a focused sidebar row reorders it (T-421); it never steps.
    expect(sidebarStepForKey({ key: "ArrowDown", metaKey: true, shiftKey: true }, plain)).toBeUndefined();
    expect(sidebarStepForKey({ key: "ArrowDown", altKey: true, metaKey: true }, plain)).toBeUndefined();
    expect(sidebarStepForKey({ key: "ArrowDown", altKey: true, ctrlKey: true }, plain)).toBeUndefined();
    expect(sidebarStepForKey({ key: "ArrowDown", altKey: true, isComposing: true }, plain)).toBeUndefined();
    expect(sidebarStepForKey({ key: "ArrowDown", altKey: true, defaultPrevented: true }, plain)).toBeUndefined();
  });

  const rows = [
    { open: false, unread: false }, // Activity
    { open: false, unread: true }, // Board
    { open: true, unread: false }, // #dev
    { open: false, unread: false }, // #general
    { open: false, unread: true }, // @keel
  ];

  it("moves one row from the highlighted one and stops at either end", () => {
    expect(stepSidebarRow(rows, { direction: 1, unreadOnly: false })).toBe(3);
    expect(stepSidebarRow(rows, { direction: -1, unreadOnly: false })).toBe(1);
    const atEnd = rows.map((row, index) => ({ ...row, open: index === rows.length - 1 }));
    expect(stepSidebarRow(atEnd, { direction: 1, unreadOnly: false })).toBeUndefined();
    const atStart = rows.map((row, index) => ({ ...row, open: index === 0 }));
    expect(stepSidebarRow(atStart, { direction: -1, unreadOnly: false })).toBeUndefined();
  });

  it("skips to the next row with something unread", () => {
    expect(stepSidebarRow(rows, { direction: 1, unreadOnly: true })).toBe(4);
    expect(stepSidebarRow(rows, { direction: -1, unreadOnly: true })).toBe(1);
    const noneBelow = rows.map((row, index) => ({ ...row, unread: index < 2 && row.unread }));
    expect(stepSidebarRow(noneBelow, { direction: 1, unreadOnly: true })).toBeUndefined();
  });

  it("starts at the first row going down and the last going up when none is highlighted", () => {
    const none = rows.map((row) => ({ ...row, open: false }));
    expect(stepSidebarRow(none, { direction: 1, unreadOnly: false })).toBe(0);
    expect(stepSidebarRow(none, { direction: -1, unreadOnly: false })).toBe(4);
    expect(stepSidebarRow(none, { direction: 1, unreadOnly: true })).toBe(1);
    expect(stepSidebarRow([], { direction: 1, unreadOnly: false })).toBeUndefined();
  });

  it("holds focus on the row a step opened until the page shows another fragment", () => {
    const hold = createFocusHold();
    expect(hold.mayTakeFocus("#/c/dev")).toBe(true);
    hold.hold("#/c/dev");
    hold.observe("#/c/dev");
    expect(hold.mayTakeFocus("#/c/dev")).toBe(false);
    expect(hold.mayTakeFocus("#/search")).toBe(true);
    hold.observe("#/board");
    // Coming back to #dev by a click lets the message box take focus again.
    expect(hold.mayTakeFocus("#/c/dev")).toBe(true);
  });
});
