import { useCallback, useEffect, useLayoutEffect, useRef, useState, type ReactNode, type RefObject } from "react";
import { createPortal } from "react-dom";

import { DANGER_BUTTON, Icon, ICON_BUTTON_SM, NOTICE, OUTLINE_BUTTON, PRIMARY_BUTTON, QUIET_BUTTON } from "@pier/design/bits";
import { BOTTOM_SHEET, SURFACE } from "@pier/design/kit";

import { hasDocCommentText } from "../docs/docCommentDrafts.ts";
import { docSelectionOffer, placeBesideAnchor, placeBlockComment, type Box, type PopoverPlacement } from "../docs/docCommentPopup.ts";
import type { Span } from "@pier/editor/docBlocks";
import { checkQuote, type QuoteCheck } from "../docs/docPage.ts";
import type { Format } from "@pier/editor/liveWrite";
import type { DocOutline } from "../docs/toc.ts";
import type { DocPassage } from "../tasks/docTaskSource.ts";
import { DocBlockActions, type BlockControls } from "./DocBlockActions.tsx";
import { DocCommentComposer } from "./DocCommentComposer.tsx";
import { FormatButtons } from "./FormatButtons.tsx";
import { useEscapeLayer } from "./KeyboardShortcuts.tsx";
import type { DocCommentDraftState } from "./useDocCommentDraft.ts";

interface DocSelectionCommentsProps extends BlockControls {
  readonly docRef: string;
  readonly content: string;
  readonly outline: DocOutline;
  readonly state: DocCommentDraftState;
  /** Live text selected in the Doc's prose. */
  readonly selection: QuoteCheck | undefined;
  /** The words selected in the text being written: they can be formatted even where they cannot be commented on. */
  readonly writing: Span | undefined;
  onFormat(what: Format): void;
  readonly phone: boolean;
  readonly paneVisible: boolean;
  readonly articleRef: RefObject<HTMLElement | null>;
  blockOf(start: number, end: number): string | undefined;
  revealBlock(blockId: string): void;
  /** Opens the comments pane at its new comment: where a comment on the whole Doc is continued. */
  openPane(): void;
  /** Opens a New Task from the passage (DocNewTask.tsx), also one whose text occurs again: only appending is ruled out then. */
  onTask(passage: DocPassage): void;
  /** A line stands at the bottom, under the text (`DocNewsLine`): what is shown there keeps clear of it. */
  readonly raised: boolean;
}

/** Where the popup belongs: the passage as selected, else the block that holds the quote, else the foot of the text. */
interface Anchor {
  readonly range?: Range | undefined;
  readonly wholeBlock?: boolean;
  readonly blockId?: string | undefined;
}

const HIGHLIGHT = "doc-pending-quote";
const POPUP_WIDTH = "w-[min(22rem,calc(100vw-2rem))]";
const BAR = `${SURFACE} pointer-events-auto flex max-w-full items-center gap-2 py-1 pr-1 pl-2.5 text-xs`;

/**
 * Comments on a selected passage written where it is read: a button beside the selection, a popup beside the
 * passage on desktop or a sheet at the bottom on a phone, and a bar that brings back an unsent comment.
 */
export function DocSelectionComments({
  docRef,
  content,
  outline,
  state,
  selection,
  writing,
  onFormat,
  phone,
  paneVisible,
  articleRef,
  blockOf,
  revealBlock,
  openPane,
  onTask,
  raised,
  ...controls
}: DocSelectionCommentsProps) {
  const [open, setOpen] = useState<Anchor>();
  const [dismissed, setDismissed] = useState<QuoteCheck>();
  const [confirmDiscard, setConfirmDiscard] = useState(false);
  // While a drag is still selecting, a button beside the selection would sit under the pointer.
  const [dragging, setDragging] = useState(false);
  const popupRef = useRef<HTMLDivElement>(null);
  const chipRef = useRef<HTMLDivElement>(null);
  const fieldRef = useRef<HTMLTextAreaElement>(null);
  const kept = state.draft;

  const close = useCallback(() => {
    setOpen(undefined);
    // An empty popup leaves nothing behind; text stays until it is posted or discarded.
    if (kept !== undefined && !hasDocCommentText(kept)) state.discard(kept);
  }, [kept, state]);
  const closeRef = useRef(close);
  closeRef.current = close;

  useEscapeLayer(open !== undefined, close, "overlay");

  useEffect(() => {
    if (open === undefined) return;
    const onPointerDown = (event: PointerEvent): void => {
      if (event.target instanceof Node && popupRef.current?.contains(event.target)) return;
      closeRef.current();
    };
    document.addEventListener("pointerdown", onPointerDown, true);
    return () => document.removeEventListener("pointerdown", onPointerDown, true);
  }, [open]);

  useLayoutEffect(() => {
    if (open !== undefined) fieldRef.current?.focus({ preventScroll: true });
  }, [open]);

  // Keep the quoted passage marked while the field has the focus and the selection is gone.
  useEffect(() => {
    const range = open?.range;
    if (range === undefined || typeof CSS === "undefined" || !("highlights" in CSS) || typeof Highlight === "undefined") return;
    CSS.highlights.set(HIGHLIGHT, new Highlight(range));
    return () => {
      CSS.highlights.delete(HIGHLIGHT);
    };
  }, [open]);

  useEffect(() => {
    const down = (event: PointerEvent): void => {
      if (event.button === 0 && event.target instanceof Node && articleRef.current?.contains(event.target)) setDragging(true);
    };
    const up = (): void => setDragging(false);
    document.addEventListener("pointerdown", down, true);
    document.addEventListener("pointerup", up, true);
    document.addEventListener("pointercancel", up, true);
    return () => {
      document.removeEventListener("pointerdown", down, true);
      document.removeEventListener("pointerup", up, true);
      document.removeEventListener("pointercancel", up, true);
    };
  }, [articleRef]);

  useEffect(() => {
    if (!confirmDiscard) return;
    const timer = setTimeout(() => setConfirmDiscard(false), 4_000);
    return () => clearTimeout(timer);
  }, [confirmDiscard]);

  const bounds = useCallback((): Box | undefined => {
    const article = articleRef.current;
    if (article === null) return undefined;
    const box = article.getBoundingClientRect();
    return { top: Math.max(box.top, 0), left: box.left, bottom: Math.min(box.bottom, window.innerHeight), right: box.right };
  }, [articleRef]);

  const popupAnchor = useCallback((): Box | undefined => {
    if (open?.range !== undefined && open.range.startContainer.isConnected) {
      const box = open.range.getBoundingClientRect();
      if (box.width > 0 || box.height > 0) return box;
    }
    if (open?.blockId === undefined) return undefined;
    return articleRef.current?.querySelector(`[data-doc-block="${open.blockId}"]`)?.getBoundingClientRect();
  }, [articleRef, open]);

  const selectionAnchor = useCallback((): Box | undefined => {
    const live = window.getSelection();
    if (live === null || live.rangeCount === 0 || live.isCollapsed) return undefined;
    return live.getRangeAt(0).getBoundingClientRect();
  }, []);

  const offer = selection === undefined || open !== undefined ? undefined : docSelectionOffer(selection, kept);
  const shownOffer = offer?.kind === "invalid" && dismissed === selection ? undefined : offer;
  const popupPlacement = useBeside(!phone && open !== undefined, popupRef, popupAnchor, bounds, open, open?.wholeBlock ? controls.prose : undefined);
  const chipShown = !phone && !dragging && open === undefined && (shownOffer !== undefined || writing !== undefined);
  const chipPlacement = useBeside(chipShown, chipRef, selectionAnchor, bounds, writing ?? selection);

  const startOn = (quote: string, start: number, blockRange?: Range): void => {
    const live = window.getSelection();
    const range = live !== null && live.rangeCount > 0 ? live.getRangeAt(0).cloneRange() : undefined;
    state.update({ quote });
    setConfirmDiscard(false);
    setOpen({ range: blockRange ?? range, wholeBlock: !!blockRange, blockId: blockOf(start, start + quote.length) });
    live?.removeAllRanges();
  };

  const resume = (): void => {
    if (kept === undefined) return;
    if (kept.quote === undefined) {
      openPane();
      return;
    }
    const blockId = state.quote?.ok === true ? blockOf(state.quote.start, state.quote.start + state.quote.quote.length) : undefined;
    if (blockId !== undefined) revealBlock(blockId);
    setConfirmDiscard(false);
    setOpen({ blockId });
  };

  const quoteLabel = (quote: string | undefined): string => {
    if (quote === undefined) return "the whole Doc";
    const check = checkQuote(quote, content);
    return `“${check.ok ? outline.text.excerpt(check.start, check.quote) : quote}”`;
  };

  const taskButton = (passage: DocPassage | undefined): ReactNode =>
    passage !== undefined && (
      <button
        type="button"
        onMouseDown={(event) => event.preventDefault()}
        onClick={() => onTask({ ...passage, code: selectionInCode() })}
        className={`${OUTLINE_BUTTON} shrink-0`}
      >
        Task
      </button>
    );

  const offerContent = (): ReactNode => {
    if (writing !== undefined && !phone && (shownOffer === undefined || shownOffer.kind === "invalid")) return <div className={BAR}><FormatButtons onFormat={onFormat} /></div>;
    if (shownOffer === undefined || selection === undefined) return null;
    if (shownOffer.kind === "invalid") {
      return (
        <div className={`${NOTICE} pointer-events-auto flex max-w-md items-center gap-1.5 px-2.5 py-1.5 text-xs shadow-sheet-sm`}>
          <span className="min-w-0 flex-1 break-words">{shownOffer.reason}</span>
          {taskButton(selection.ok ? undefined : selection.passage)}
          <button
            type="button"
            aria-label="Dismiss selection notice"
            onMouseDown={(event) => event.preventDefault()}
            onClick={() => setDismissed(selection)}
            className={`${ICON_BUTTON_SM} -my-0.5 -mr-1`}
          >
            <Icon name="close" className="size-3.5" />
          </button>
        </div>
      );
    }
    const start = selection.ok ? selection.start : 0;
    return (
      <div className={BAR}>
        {!phone && controls.canEditBlock && <FormatButtons onFormat={onFormat} />}
        {shownOffer.kind === "move" ? (
          <span data-doc-unsent-from className="max-w-52 truncate text-ink-600 sm:max-w-72 dark:text-ink-300">
            Unsent comment on {quoteLabel(shownOffer.from)}
          </span>
        ) : (
          phone && (
            <span className="max-w-52 truncate text-ink-600 dark:text-ink-300">“{outline.text.excerpt(start, shownOffer.quote)}”</span>
          )
        )}
        <button
          type="button"
          onMouseDown={(event) => event.preventDefault()}
          onClick={() => startOn(shownOffer.quote, start)}
          className={PRIMARY_BUTTON}
        >
          {shownOffer.kind === "move" ? "Move comment here" : "Comment"}
        </button>
        {taskButton(selection.ok ? { quote: selection.quote, start: selection.start } : undefined)}
      </div>
    );
  };

  // The bar for an unsent comment, when it is not on screen in the popup or the pane.
  const keptBar = open === undefined && offer === undefined && !paneVisible && hasDocCommentText(kept) ? (
    <div role="status" data-doc-unsent-comment className={BAR}>
      <span className="max-w-44 truncate text-ink-600 sm:max-w-72 dark:text-ink-300">Unsent comment on {quoteLabel(kept.quote)}</span>
      <button type="button" className={OUTLINE_BUTTON} onClick={resume}>
        Continue
      </button>
      <button
        type="button"
        className={confirmDiscard ? DANGER_BUTTON : QUIET_BUTTON}
        onClick={() => {
          if (!confirmDiscard) setConfirmDiscard(true);
          else {
            setConfirmDiscard(false);
            state.discard(kept);
          }
        }}
      >
        {confirmDiscard ? "Discard text?" : "Discard"}
      </button>
    </div>
  ) : null;

  const bottom = phone && shownOffer !== undefined ? offerContent() : keptBar;

  const popup = open !== undefined && (
    <div
      ref={popupRef}
      role="dialog"
      aria-label="Comment on the passage"
      data-doc-comment-popup={phone ? "sheet" : "beside"}
      className={
        phone
          ? `${BOTTOM_SHEET} pointer-events-auto flex max-h-full w-full flex-col px-3 pt-3 pb-[max(0.75rem,var(--safe-bottom))]`
          : `${SURFACE} fixed z-40 flex max-h-[calc(100dvh-1rem)] flex-col ${POPUP_WIDTH} p-2.5`
      }
      style={phone ? undefined : placed(popupPlacement)}
    >
      <DocCommentComposer
        docRef={docRef}
        outline={outline}
        state={state}
        variant="popup"
        fieldRef={fieldRef}
        onPosted={() => setOpen(undefined)}
        header={
          <div className="flex items-center gap-2 text-xs">
            <span className="font-medium text-ink-700 dark:text-ink-200">
              {kept?.quote === undefined ? "Comment on the whole Doc" : "Comment on the passage"}
            </span>
            <button type="button" aria-label="Close" title="Close (Esc)" onClick={close} className={`${ICON_BUTTON_SM} -my-0.5 -mr-1 ml-auto`}>
              <Icon name="close" className="size-3.5" />
            </button>
          </div>
        }
      />
    </div>
  );

  return (
    <>
      <DocBlockActions
        {...controls}
        content={content}
        docRef={docRef}
        phone={phone}
        paused={open !== undefined || selection !== undefined}
        kept={kept}
        onComment={startOn}
        onTask={onTask}
      />
      {bottom !== null && (
        <div
          role="region"
          aria-label="Selection actions"
          className={`pointer-events-none sticky z-20 flex justify-center px-3 pb-2 md:absolute md:inset-x-0 md:pb-0 ${raised ? "bottom-11" : "bottom-3"}`}
        >
          {bottom}
        </div>
      )}
      {chipShown &&
        createPortal(
          <div ref={chipRef} role="region" aria-label="Selection actions" className="pointer-events-none fixed z-40 flex" style={placed(chipPlacement)}>
            {offerContent()}
          </div>,
          document.body,
        )}
      {popup !== false &&
        createPortal(
          phone ? (
            // Above the keyboard: `--app-height` is what the keyboard leaves of the screen.
            <div className="pointer-events-none fixed inset-x-0 top-[var(--app-offset-top,0px)] z-40 flex h-[var(--app-height,100dvh)] flex-col justify-end">
              {popup}
            </div>
          ) : (
            popup
          ),
          document.body,
        )}
    </>
  );
}

const inPre = (node: Node | null | undefined): boolean => (node instanceof Element ? node : node?.parentElement)?.closest("pre") != null;

/** Whether the live selection starts or ends in a code block as drawn. */
function selectionInCode(): boolean {
  const live = window.getSelection();
  return live !== null && (inPre(live.anchorNode) || inPre(live.focusNode));
}

/** Transparent until measured, so it never flashes at the corner of the screen, yet its field can take the focus. */
const placed = (placement: PopoverPlacement | undefined) =>
  placement === undefined ? { top: 0, left: 0, opacity: 0 } : { top: placement.top, left: placement.left };

/** Keeps `ref` beside `anchor()` inside `bounds()` while the page scrolls, resizes, or the box itself grows. */
function useBeside(
  enabled: boolean,
  ref: RefObject<HTMLElement | null>,
  anchor: () => Box | undefined,
  bounds: () => Box | undefined,
  key: unknown,
  prose?: RefObject<HTMLElement | null>,
): PopoverPlacement | undefined {
  const [placement, setPlacement] = useState<PopoverPlacement>();

  const update = useCallback(() => {
    const element = ref.current;
    const area = bounds();
    if (element === null || area === undefined) return;
    const width = element.offsetWidth;
    const height = element.offsetHeight;
    // No passage to stand beside: the foot of the text, as the bars sit.
    const middle = (area.left + area.right - width) / 2;
    const beside = anchor() ?? { top: area.bottom, bottom: area.bottom, left: middle, right: middle + width };
    const text = prose?.current;
    const reader = text?.closest(".doc-reader");
    const next = text && reader
      ? placeBlockComment(beside, area, width, height, text.getBoundingClientRect().right, reader.getBoundingClientRect().right)
      : placeBesideAnchor(beside, area, width, height);
    setPlacement((now) => (now !== undefined && now.top === next.top && now.left === next.left && now.side === next.side ? now : next));
  }, [anchor, bounds, ref, prose]);

  useLayoutEffect(() => {
    if (!enabled) {
      setPlacement(undefined);
      return;
    }
    update();
  }, [enabled, update, key]);

  useEffect(() => {
    if (!enabled) return;
    let frame = 0;
    const schedule = (): void => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(update);
    };
    document.addEventListener("scroll", schedule, { capture: true, passive: true });
    window.addEventListener("resize", schedule);
    const observer = typeof ResizeObserver === "undefined" ? undefined : new ResizeObserver(schedule);
    if (ref.current !== null) observer?.observe(ref.current);
    if (prose?.current) observer?.observe(prose.current);
    return () => {
      cancelAnimationFrame(frame);
      document.removeEventListener("scroll", schedule, { capture: true });
      window.removeEventListener("resize", schedule);
      observer?.disconnect();
    };
  }, [enabled, ref, update, prose]);

  return placement;
}
