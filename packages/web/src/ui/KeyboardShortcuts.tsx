import type { Dialog } from "@base-ui/react/dialog";
import {
  createContext,
  Fragment,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";

import {
  createCompositionTracker,
  createEscapeStack,
  createGoSequence,
  indicatesHardwareKeyboard,
  isApplePlatform,
  isCommandPaletteKey,
  isEditableTarget,
  pageFocusHold,
  parentListHashForHash,
  SHORTCUT_SECTIONS,
  shouldNavigateUpOnKey,
  shouldOpenSearchOnKey,
  shouldStartNewTaskOnKey,
  shouldToggleShortcutsOnKey,
  sidebarStepForKey,
  stepSidebarRow,
  type CompositionTracker,
  type EscapeLayerTier,
  type EscapeStack,
  type SidebarStep,
} from "../keyboard.ts";
import { navigateHash, placeFromHash, SEARCH_HASH } from "../routes.ts";
import { GROUP_LABEL } from "./bits.tsx";
import { ModalDialog } from "./kit.tsx";

const ShowShortcuts = createContext(true);
export const useShowShortcuts = () => useContext(ShowShortcuts);

const EscapeStackContext = createContext<EscapeStack | undefined>(undefined);

const OPEN_POPUP_SELECTOR =
  '[role="dialog"][aria-modal="true"]:not([data-closed]), [role="menu"]:not([data-closed]), [role="listbox"][data-open]';
const OPEN_MODAL_SELECTOR = '[role="dialog"][aria-modal="true"]:not([data-closed])';

/**
 * Registers an active UI layer on the workspace's LIFO `Escape` stack.
 * When `active` is true, pressing `Escape` anywhere on the page (while no popup or modal
 * above it owns `Escape`) invokes `onDismiss` for strictly the topmost layer.
 */
export function useEscapeLayer(active: boolean, onDismiss: () => void, tier: EscapeLayerTier = "pane"): void {
  const stack = useContext(EscapeStackContext);
  const dismissRef = useRef(onDismiss);
  dismissRef.current = onDismiss;

  useLayoutEffect(() => {
    if (!active || stack === undefined) return;
    return stack.register(tier, () => dismissRef.current());
  }, [stack, active, tier]);
}

/** Tracks `compositionstart` / `compositionend` for a single text field, including Safari's event order. */
export function useCompositionTracker(): {
  readonly tracker: CompositionTracker;
  readonly composing: boolean;
  isComposingKey(event: KeyboardEvent): boolean;
  onCompositionStart(): void;
  onCompositionEnd(): void;
  onKeyUp(): void;
  onBlur(): void;
} {
  const [tracker] = useState(() => createCompositionTracker());
  const [composing, setComposing] = useState(false);

  useEffect(() => () => tracker.dispose(), [tracker]);

  const isComposingKey = useCallback((event: KeyboardEvent) => tracker.isComposingKey(event), [tracker]);

  const onCompositionStart = useCallback(() => {
    tracker.onCompositionStart();
    setComposing(true);
  }, [tracker]);

  const onCompositionEnd = useCallback(() => {
    tracker.onCompositionEnd();
    setComposing(false);
  }, [tracker]);

  const onKeyUp = useCallback(() => {
    tracker.onKeyUp();
  }, [tracker]);

  const onBlur = useCallback(() => {
    tracker.onBlur();
    setComposing(false);
  }, [tracker]);

  return { tracker, composing, isComposingKey, onCompositionStart, onCompositionEnd, onKeyUp, onBlur };
}

export interface KeyboardShortcutsProviderProps {
  readonly shortcutsOpen: boolean;
  onSetShortcutsOpen(next: boolean): void;
  readonly paletteOpen: boolean;
  onSetPaletteOpen(next: boolean): void;
  onNewTask(): void;
  readonly children: ReactNode;
}

/**
 * Opens the sidebar row `step` moves to, in the order the desktop sidebar shows its rows (collapsed sections and the
 * phone's list have none), and keeps focus on that row so the next step works from it. False when there is no row.
 */
function stepSidebar(step: SidebarStep): boolean {
  const rows = [...document.querySelectorAll<HTMLAnchorElement>("a[data-sidebar-row]")].filter(
    (row) => row.getClientRects().length > 0,
  );
  if (rows.length === 0) return false;
  const index = stepSidebarRow(
    rows.map((row) => ({ open: row.hasAttribute("data-sidebar-open"), unread: row.hasAttribute("data-sidebar-unread") })),
    step,
  );
  const row = index === undefined ? undefined : rows[index];
  const href = row?.getAttribute("href");
  if (row === undefined || href === null || href === undefined) return true;
  pageFocusHold.hold(href);
  navigateHash(href, "push");
  row.focus();
  return true;
}

/**
 * Coordinates global `Escape` layer dismissal, the `?` keyboard shortcuts toggle, and the other workspace-wide keys
 * (`⌘K`, `/`, `U`, `G` then a letter, `C`, `Option`+`↑` `↓`) across the signed-in workspace.
 */
export function KeyboardShortcutsProvider({
  shortcutsOpen,
  onSetShortcutsOpen,
  paletteOpen,
  onSetPaletteOpen,
  onNewTask,
  children,
}: KeyboardShortcutsProviderProps) {
  const stack = useMemo(() => createEscapeStack(), []);
  // A tablet may add a trackpad or use a keyboard alone. Keep shortcuts active even before the first key.
  const [touchOnly] = useState(() => matchMedia("(pointer: coarse) and (not (any-pointer: fine))"));
  const [touch, setTouch] = useState(touchOnly.matches);
  const [usedKeyboard, setUsedKeyboard] = useState(false);
  useEffect(() => {
    const sync = () => setTouch(touchOnly.matches);
    touchOnly.addEventListener("change", sync);
    sync();
    return () => touchOnly.removeEventListener("change", sync);
  }, [touchOnly]);
  const openRef = useRef(shortcutsOpen);
  openRef.current = shortcutsOpen;
  const setOpenRef = useRef(onSetShortcutsOpen);
  setOpenRef.current = onSetShortcutsOpen;
  const paletteOpenRef = useRef(paletteOpen);
  paletteOpenRef.current = paletteOpen;
  const setPaletteOpenRef = useRef(onSetPaletteOpen);
  setPaletteOpenRef.current = onSetPaletteOpen;
  const newTaskRef = useRef(onNewTask);
  newTaskRef.current = onNewTask;

  useEffect(() => {
    const composition = createCompositionTracker();
    const onCompositionStart = (): void => composition.onCompositionStart();
    const onCompositionEnd = (): void => composition.onCompositionEnd();
    const onKeyUp = (): void => composition.onKeyUp();

    const apple = isApplePlatform(navigator);
    const goSequence = createGoSequence();
    const onNavigated = (): void => pageFocusHold.observe(location.hash);

    const onKeyDown = (event: KeyboardEvent): void => {
      const composingNow = composition.isComposingKey(event);
      const keyTarget = event.target instanceof Element ? event.target : document.activeElement;
      const inField = isEditableTarget(keyTarget);
      if (touchOnly.matches && indicatesHardwareKeyboard(event, { composing: composingNow, editableTarget: inField })) {
        setUsedKeyboard(true);
      }
      // The one global key that also works in text fields. Another dialog on screen keeps it, to keep one modal at a time.
      if (isCommandPaletteKey(event, { apple, composing: composingNow })) {
        if (paletteOpenRef.current) {
          event.preventDefault();
          setPaletteOpenRef.current(false);
        } else if (document.querySelector(OPEN_MODAL_SELECTOR) === null) {
          event.preventDefault();
          setPaletteOpenRef.current(true);
        }
        return;
      }

      if (event.key === "Escape") {
        const hasOpenPopup = document.querySelector(OPEN_POPUP_SELECTOR) !== null;
        if (stack.handleKeyDown(event, { composing: composingNow, hasOpenPopup })) {
          event.preventDefault();
        }
        return;
      }

      const keyOptions = {
        editableTarget: inField,
        composing: composingNow,
        hasOpenPopup: !inField && document.querySelector(OPEN_POPUP_SELECTOR) !== null,
      };

      const step = sidebarStepForKey(event, keyOptions);
      if (step !== undefined) {
        if (stepSidebar(step)) event.preventDefault();
        return;
      }

      const go = goSequence.onKey(event, keyOptions, event.timeStamp);
      if (go === "pending") return;
      if (go !== undefined) {
        event.preventDefault();
        navigateHash(go, "push");
        return;
      }

      if (shouldStartNewTaskOnKey(event, keyOptions)) {
        event.preventDefault();
        newTaskRef.current();
        return;
      }

      if (event.key === "?") {
        const target = event.target instanceof Element ? event.target : document.activeElement;
        const editableTarget = isEditableTarget(target instanceof HTMLElement ? target : target);
        const hasAnyModal = document.querySelector(OPEN_MODAL_SELECTOR) !== null;
        const hasBlockingModal = !openRef.current && hasAnyModal;
        if (shouldToggleShortcutsOnKey(event, { editableTarget, composing: composingNow, hasBlockingModal })) {
          event.preventDefault();
          setOpenRef.current(!openRef.current);
        }
        return;
      }

      if (event.key === "/") {
        const target = event.target instanceof Element ? event.target : document.activeElement;
        const editableTarget = isEditableTarget(target instanceof HTMLElement ? target : target);
        const hasOpenPopup = document.querySelector(OPEN_POPUP_SELECTOR) !== null;
        if (shouldOpenSearchOnKey(event, { editableTarget, composing: composingNow, hasOpenPopup })) {
          event.preventDefault();
          // On the search page already, the field takes focus and keeps what it holds.
          if (placeFromHash(location.hash)?.kind === "search") document.querySelector<HTMLInputElement>("[data-search-input]")?.focus();
          else navigateHash(SEARCH_HASH, "push");
        }
        return;
      }

      if (event.key === "u" || event.key === "U") {
        const target = event.target instanceof Element ? event.target : document.activeElement;
        const editableTarget = isEditableTarget(target instanceof HTMLElement ? target : target);
        const hasOpenPopup = document.querySelector(OPEN_POPUP_SELECTOR) !== null;
        if (shouldNavigateUpOnKey(event, { editableTarget, composing: composingNow, hasOpenPopup })) {
          const parentHash = parentListHashForHash(location.hash);
          if (parentHash !== undefined) {
            event.preventDefault();
            navigateHash(parentHash, "push");
          }
        }
      }
    };

    window.addEventListener("compositionstart", onCompositionStart, true);
    window.addEventListener("compositionend", onCompositionEnd, true);
    window.addEventListener("keyup", onKeyUp, true);
    window.addEventListener("keydown", onKeyDown);
    window.addEventListener("popstate", onNavigated);
    window.addEventListener("hashchange", onNavigated);
    return () => {
      window.removeEventListener("popstate", onNavigated);
      window.removeEventListener("hashchange", onNavigated);
      composition.dispose();
      window.removeEventListener("compositionstart", onCompositionStart, true);
      window.removeEventListener("compositionend", onCompositionEnd, true);
      window.removeEventListener("keyup", onKeyUp, true);
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [stack, touchOnly]);

  return (
    <EscapeStackContext value={stack}>
      <ShowShortcuts value={!touch || usedKeyboard}>{children}</ShowShortcuts>
    </EscapeStackContext>
  );
}

const MODIFIER_KEYS = new Set(["Shift", "⌘", "Ctrl", "Alt", "⌥"]);

const KEYCAP =
  "inline-flex min-w-5 items-center justify-center rounded border border-ink-300/90 bg-ink-50 px-1.5 py-0.5 font-mono text-[11px] leading-4 font-medium text-ink-800 shadow-[0_1px_0_0_oklch(21.6%_0.017_255/0.12)] dark:border-ink-600 dark:bg-ink-900 dark:text-ink-100 dark:shadow-[0_1px_0_0_rgb(0_0_0/0.45)]";

export function Keycap({ children }: { readonly children: ReactNode }) {
  return <kbd className={KEYCAP}>{children}</kbd>;
}

/** Modal reference listing Pier's keyboard shortcuts, opened with `?` or from the sidebar account menu. */
export function ShortcutsDialog({
  open,
  onClose,
  finalFocus,
}: {
  readonly open: boolean;
  onClose(): void;
  readonly finalFocus?: Dialog.Popup.Props["finalFocus"];
}) {
  return (
    <ModalDialog
      open={open}
      onClose={onClose}
      finalFocus={finalFocus}
      title="Keyboard shortcuts"
      subtitle="Press ? anywhere outside a text field to open this list, or Esc to close the topmost layer."
    >
      <div className="divide-y divide-ink-100 dark:divide-ink-700/60">
        {SHORTCUT_SECTIONS.map((section) => (
          <section key={section.title} className="px-4 py-2.5">
            <h3 className={GROUP_LABEL}>
              {section.title}
            </h3>
            <dl className="mt-1.5 space-y-2 text-sm">
              {section.items.map((item) => {
                const keySignature = item.keys.map((group) => group.join("+")).join("/");
                return (
                  <div
                    key={`${section.title}:${keySignature}`}
                    className="flex flex-col gap-1 sm:flex-row sm:items-baseline sm:justify-between sm:gap-4"
                  >
                    <dt className="flex shrink-0 flex-wrap items-center gap-1">
                      {item.keys.map((group, groupIndex) => {
                        const isChord = group.length > 1 && MODIFIER_KEYS.has(group[0] ?? "");
                        return (
                          <Fragment key={group.join("+")}>
                            {groupIndex > 0 && (
                              <span className="px-0.5 text-xs text-ink-400 dark:text-ink-500">or</span>
                            )}
                            <span className="inline-flex flex-wrap items-center gap-0.5">
                              {group.map((key, keyIndex) => (
                                <Fragment key={key}>
                                  {keyIndex > 0 && isChord && (
                                    <span className="text-[11px] text-ink-400 dark:text-ink-500">+</span>
                                  )}
                                  <Keycap>{key}</Keycap>
                                </Fragment>
                              ))}
                            </span>
                          </Fragment>
                        );
                      })}
                    </dt>
                    <dd className="min-w-0 flex-1 text-xs leading-relaxed break-words text-ink-700 sm:text-right dark:text-ink-300">
                      {item.description}
                    </dd>
                  </div>
                );
              })}
            </dl>
          </section>
        ))}
      </div>
    </ModalDialog>
  );
}
