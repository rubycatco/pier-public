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
import { BackLink, HEADER, Icon, ICON_BUTTON } from "./bits.tsx";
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

const subscribeWidth = (listener: () => void): (() => void) => sidePaneWidthStore.subscribe(listener);
const getWidthSnapshot = (): number | undefined => sidePaneWidthStore.get();

/**
 * Right-hand panel shared by channel threads, Task workrooms, channel details,
 * and message wake-trace timelines. On wide screens (`>= lg`) it sits side by
 * side with the primary pane when unmaximized (with a draggable left edge,
 * shared `localStorage` width memory, and a 90% floating maximize toggle); on
 * narrow screens (`< lg`) it covers the main pane in full with a back button.
 */
export function SidePane({
  ariaLabel,
  title,
  subtitle,
  headerExtra,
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

  const maxWidth = maximized ? maxSidePaneWidth(containerWidth) : maxDockedSidePaneWidth(containerWidth);
  const effectiveWidth = resolveSidePaneWidth({ customWidth, maximized, containerWidth });

  const onHandlePointerDown = (event: ReactPointerEvent<HTMLDivElement>): void => {
    if (event.button !== 0) return;
    const liveContainerWidth = paneRef.current?.parentElement?.clientWidth ?? containerWidth;
    const livePaneWidth =
      paneRef.current?.getBoundingClientRect().width ??
      resolveSidePaneWidth({ customWidth, maximized, containerWidth: liveContainerWidth });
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
    const current = resolveSidePaneWidth({ customWidth, maximized, containerWidth: liveContainerWidth });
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
      aria-label={ariaLabel}
      style={customStyle}
      className={`${sidePaneSectionClass({ hidden, maximized, hasCustomWidth: customWidth !== undefined })} ${className}`}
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
      <header className={HEADER}>
        {backHref !== undefined ? (
          <BackLink href={backHref} label={backLabel} until="lg" />
        ) : (
          <button type="button" aria-label={backLabel} className={`${ICON_BUTTON} -ml-1.5 lg:hidden`} onClick={onClose}>
            <Icon name="back" />
          </button>
        )}
        <h2 className="min-w-0 truncate text-[15px] font-semibold">{title}</h2>
        {subtitle}
        <div className="ml-auto flex shrink-0 items-center gap-1">
          {headerExtra}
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
          <button type="button" className={ICON_BUTTON} aria-label={closeLabel} title={closeLabel} onClick={onClose}>
            <Icon name="close" />
          </button>
        </div>
      </header>
      {children}
    </section>
  );
}
