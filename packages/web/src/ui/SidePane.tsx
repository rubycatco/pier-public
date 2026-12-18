import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
  type CSSProperties,
  type KeyboardEvent as ReactKeyboardEvent,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
} from "react";

import type { EscapeLayerTier } from "../keyboard.ts";
import {
  draggedSidePaneWidth,
  maxDockedSidePaneWidth,
  maxSidePaneWidth,
  MIN_SIDE_PANE_WIDTH,
  resolveSidePaneWidth,
  sidePaneMainClass,
  sidePaneSectionClass,
  sidePaneWidthStore,
  steppedSidePaneWidth,
} from "../sidePane.ts";
import { BackLink, HEADER, Icon, ICON_BUTTON, PAGE_TITLE } from "./bits.tsx";
import { MoreMenu, type MenuAction } from "./kit.tsx";
import { isPlainLeftClick } from "../routes.ts";
import { InsidePane, usePane } from "./PaneContext.ts";
import { useEscapeLayer } from "./KeyboardShortcuts.tsx";

export { sidePaneMainClass };

interface ActiveDrag {
  readonly pointerId: number;
  readonly startX: number;
  readonly startWidth: number;
  readonly containerWidth: number;
  moved: boolean;
  exitedMaximize: boolean;
}

export interface SidePaneProps {
  readonly ariaLabel: string;
  readonly title: string;
  /** Shown after the title in the header, such as a link to the parent channel or a message number. */
  readonly subtitle?: ReactNode;
  /** Shown on the right before the maximize and close buttons. */
  readonly headerExtra?: ReactNode;
  /**
   * What a phone's header has no room for, in a "More" menu before the close button. A pane passes it only on a
   * phone (`useCompactViewport`), and shows the same things in `subtitle` or `headerExtra` on wider screens (T-853).
   */
  readonly more?: readonly MenuAction[] | undefined;
  /** For narrow screens when closing the pane navigates to a fragment URL (such as a thread returning to its channel). */
  readonly backHref?: string | undefined;
  readonly backLabel: string;
  readonly maximized: boolean;
  readonly maximizeLabel: string;
  readonly restoreLabel: string;
  readonly closeLabel: string;
  /** Kept mounted while another floating pane (such as a message debug trace) temporarily takes its place. */
  readonly hidden?: boolean;
  /** Layer tier in the workspace Escape stack (`"overlay"` for trace panes stacked above another sidebar). */
  readonly escapeTier?: EscapeLayerTier;
  onToggleMaximize(): void;
  onClose(): void;
  readonly children: ReactNode;
  readonly className?: string;
}

/** On a phone, the 28px header buttons answer a 44px square of touch around them; `max-sm:gap-4` keeps the squares apart. */
const PHONE_TAP = "relative max-sm:after:absolute max-sm:after:-inset-2";

const subscribeWidth = (listener: () => void): (() => void) => sidePaneWidthStore.subscribe(listener);
const getWidthSnapshot = (): number | undefined => sidePaneWidthStore.get();

/** The desktop layout lasts until the panel closes. Only the width is saved across visits. */
export function SidePane({
  ariaLabel,
  title,
  subtitle,
  headerExtra,
  more,
  backHref,
  backLabel,
  maximized,
  maximizeLabel,
  restoreLabel,
  closeLabel,
  hidden = false,
  escapeTier = "pane",
  onToggleMaximize,
  onClose,
  children,
  className = "",
}: SidePaneProps) {
  const { docked, setDocked } = usePane();
  const customWidth = useSyncExternalStore(subscribeWidth, getWidthSnapshot);
  const paneRef = useRef<HTMLElement>(null);
  const dragRef = useRef<ActiveDrag | undefined>(undefined);
  const [dragging, setDragging] = useState(false);
  const [containerWidth, setContainerWidth] = useState(0);

  useEscapeLayer(!hidden, onClose, escapeTier);

  const measureContainer = useCallback(() => {
    const parent = paneRef.current?.parentElement;
    if (parent !== null && parent !== undefined) {
      setContainerWidth(parent.clientWidth);
    }
  }, []);

  useLayoutEffect(() => {
    if (!hidden) measureContainer();
  }, [hidden, measureContainer]);

  useEffect(() => {
    if (hidden) return;
    const parent = paneRef.current?.parentElement;
    if (parent === null || parent === undefined || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(() => setContainerWidth(parent.clientWidth));
    observer.observe(parent);
    return () => observer.disconnect();
  }, [hidden]);

  useEffect(() => {
    if (!dragging) return;
    const previousCursor = document.body.style.cursor;
    const previousUserSelect = document.body.style.userSelect;
    document.body.style.cursor = "col-resize";
    document.body.style.userSelect = "none";
    return () => {
      document.body.style.cursor = previousCursor;
      document.body.style.userSelect = previousUserSelect;
    };
  }, [dragging]);

  // Once a drag has moved the handle away, WebKit looks for something to drag where the press began: a link of the page
  // the pane uncovered there would start a drag of its own, and the resize would stop halfway (T-1049).
  useEffect(() => {
    const keepResizing = (event: DragEvent): void => {
      if (dragRef.current !== undefined) event.preventDefault();
    };
    window.addEventListener("dragstart", keepResizing, true);
    return () => window.removeEventListener("dragstart", keepResizing, true);
  }, []);

  const maxWidth = maximized ? maxSidePaneWidth(containerWidth) : maxDockedSidePaneWidth(containerWidth);
  const effectiveWidth = resolveSidePaneWidth({ docked, customWidth, maximized, containerWidth });

  const onHandlePointerDown = (event: ReactPointerEvent<HTMLDivElement>): void => {
    if (event.button !== 0) return;
    const liveContainerWidth = paneRef.current?.parentElement?.clientWidth ?? containerWidth;
    const livePaneWidth =
      paneRef.current?.getBoundingClientRect().width ??
      resolveSidePaneWidth({ docked, customWidth, maximized, containerWidth: liveContainerWidth });
    dragRef.current = {
      pointerId: event.pointerId,
      startX: event.clientX,
      startWidth: Math.round(livePaneWidth),
      containerWidth: liveContainerWidth,
      moved: false,
      exitedMaximize: false,
    };
    event.currentTarget.setPointerCapture(event.pointerId);
  };

  const onHandlePointerMove = (event: ReactPointerEvent<HTMLDivElement>): void => {
    const drag = dragRef.current;
    if (drag === undefined || drag.pointerId !== event.pointerId) return;
    if (!drag.moved && event.clientX === drag.startX) return;
    if (!drag.moved) {
      drag.moved = true;
      setDragging(true);
    }
    const next = draggedSidePaneWidth(drag.startWidth, drag.startX, event.clientX, drag.containerWidth);
    sidePaneWidthStore.set(next);
    if (maximized && !drag.exitedMaximize) {
      drag.exitedMaximize = true;
      onToggleMaximize();
    }
  };

  const endDrag = (event: ReactPointerEvent<HTMLDivElement>): void => {
    const drag = dragRef.current;
    if (drag === undefined || drag.pointerId !== event.pointerId) return;
    if (event.currentTarget.hasPointerCapture(event.pointerId)) {
      event.currentTarget.releasePointerCapture(event.pointerId);
    }
    dragRef.current = undefined;
    setDragging(false);
  };

  const onHandleDoubleClick = (): void => {
    dragRef.current = undefined;
    setDragging(false);
    sidePaneWidthStore.reset();
    if (maximized) onToggleMaximize();
  };

  const onHandleKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>): void => {
    if (event.metaKey || event.ctrlKey || event.altKey) return;
    const liveContainerWidth = paneRef.current?.parentElement?.clientWidth ?? containerWidth;
    const current = resolveSidePaneWidth({ docked, customWidth, maximized, containerWidth: liveContainerWidth });
    const next = steppedSidePaneWidth(current, event.key, liveContainerWidth);
    if (next === undefined) return;
    event.preventDefault();
    event.stopPropagation();
    sidePaneWidthStore.set(next);
    if (maximized) onToggleMaximize();
  };

  const customStyle: CSSProperties | undefined =
    !maximized && customWidth !== undefined
      ? ({ "--side-pane-width": `${effectiveWidth}px` } as CSSProperties)
      : undefined;

  return (
    <section
      ref={paneRef}
      tabIndex={-1}
      data-side-pane={maximized ? "maximized" : docked ? "docked" : "floating"}
      aria-label={ariaLabel}
      style={customStyle}
      className={`${sidePaneSectionClass({ docked, hidden, maximized, hasCustomWidth: customWidth !== undefined })} ${className}`}
    >
      <div
        role="separator"
        tabIndex={0}
        aria-label="Resize side panel"
        aria-orientation="vertical"
        aria-valuemin={MIN_SIDE_PANE_WIDTH}
        aria-valuemax={maxWidth}
        aria-valuenow={effectiveWidth}
        title="Drag to resize; double-click to reset width"
        onPointerDown={onHandlePointerDown}
        onPointerMove={onHandlePointerMove}
        onPointerUp={endDrag}
        onPointerCancel={endDrag}
        onDoubleClick={onHandleDoubleClick}
        onKeyDown={onHandleKeyDown}
        className="group/resize absolute inset-y-0 -left-1.5 z-10 w-3 cursor-col-resize touch-none select-none focus-visible:outline-none max-lg:hidden"
      >
        <span
          aria-hidden="true"
          className={`pointer-events-none absolute inset-y-0 left-[5px] w-0.5 transition-colors ${
            dragging
              ? "bg-signal-500"
              : "bg-transparent group-hover/resize:bg-signal-500/80 group-focus-visible/resize:bg-signal-500"
          }`}
        />
      </div>
      <header className={`${HEADER} max-sm:flex-nowrap`}>
        {backHref !== undefined ? (
          <BackLink href={backHref} label={backLabel} until="lg" className={PHONE_TAP} onClick={(event) => {
            if (!isPlainLeftClick(event)) return;
            event.preventDefault();
            onClose();
          }} />
        ) : (
          <button type="button" aria-label={backLabel} className={`${ICON_BUTTON} ${PHONE_TAP} -ml-1.5 lg:hidden`} onClick={onClose}>
            <Icon name="back" />
          </button>
        )}
        <h2 className={`min-w-0 truncate ${PAGE_TITLE}`}>{title}</h2>
        {subtitle}
        <div className="ml-auto flex shrink-0 items-center gap-1 max-sm:gap-4">
          {headerExtra}
          {more !== undefined && <MoreMenu label={`More for ${title}`} actions={more} align="end" triggerClassName={PHONE_TAP} />}
          {!maximized && (
            <button
              type="button"
              className={`${ICON_BUTTON} max-lg:hidden aria-pressed:bg-ink-100 dark:aria-pressed:bg-ink-700`}
              aria-label={docked ? "Float over page" : "Show side by side"}
              title={docked ? "Float over page" : "Show side by side"}
              aria-pressed={docked}
              onClick={() => setDocked((was) => !was)}
            >
              <Icon name="sidebar" />
            </button>
          )}
          <button
            type="button"
            className={`${ICON_BUTTON} max-lg:hidden`}
            aria-label={maximized ? restoreLabel : maximizeLabel}
            aria-pressed={maximized}
            title={maximized ? restoreLabel : maximizeLabel}
            onClick={onToggleMaximize}
          >
            <Icon name={maximized ? "collapse" : "expand"} />
          </button>
          <button type="button" className={`${ICON_BUTTON} ${PHONE_TAP}`} aria-label={closeLabel} title={closeLabel} onClick={onClose}>
            <Icon name="close" />
          </button>
        </div>
      </header>
      <InsidePane value={true}>{children}</InsidePane>
    </section>
  );
}
