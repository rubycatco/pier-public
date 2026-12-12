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
  isEditableTarget,
  parentListHashForHash,
  SHORTCUT_SECTIONS,
  shouldNavigateUpOnKey,
  shouldOpenSearchOnKey,
  shouldToggleShortcutsOnKey,
  type CompositionTracker,
  type EscapeLayerTier,
  type EscapeStack,
} from "../keyboard.ts";
import { navigateHash, placeFromHash, SEARCH_HASH } from "../routes.ts";
import { ModalDialog } from "./kit.tsx";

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
  readonly children: ReactNode;
}

/**
 * Coordinates global `Escape` layer dismissal and the `?` keyboard shortcuts toggle
 * across the signed-in workspace.
 */
export function KeyboardShortcutsProvider({
  shortcutsOpen,
  onSetShortcutsOpen,
  children,
}: KeyboardShortcutsProviderProps) {
  const stack = useMemo(() => createEscapeStack(), []);
  const openRef = useRef(shortcutsOpen);
  openRef.current = shortcutsOpen;
  const setOpenRef = useRef(onSetShortcutsOpen);
  setOpenRef.current = onSetShortcutsOpen;

  useEffect(() => {
    const composition = createCompositionTracker();
    const onCompositionStart = (): void => composition.onCompositionStart();
    const onCompositionEnd = (): void => composition.onCompositionEnd();
    const onKeyUp = (): void => composition.onKeyUp();

    const onKeyDown = (event: KeyboardEvent): void => {
      const composingNow = composition.isComposingKey(event);
      if (event.key === "Escape") {
        const hasOpenPopup = document.querySelector(OPEN_POPUP_SELECTOR) !== null;
        if (stack.handleKeyDown(event, { composing: composingNow, hasOpenPopup })) {
          event.preventDefault();
        }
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
    return () => {
      composition.dispose();
      window.removeEventListener("compositionstart", onCompositionStart, true);
      window.removeEventListener("compositionend", onCompositionEnd, true);
      window.removeEventListener("keyup", onKeyUp, true);
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [stack]);

  return <EscapeStackContext value={stack}>{children}</EscapeStackContext>;
}

const MODIFIER_KEYS = new Set(["Shift", "⌘", "Ctrl", "Alt"]);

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
            <h3 className="font-mono text-[10.5px] font-medium tracking-[0.08em] text-ink-400 uppercase dark:text-ink-500">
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
