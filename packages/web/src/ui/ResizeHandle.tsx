import { useEffect, useRef, useState, type PointerEvent as ReactPointerEvent, type Ref } from "react";

import { draggedWidth, steppedWidth, type Grows } from "../paneResize.ts";

export interface ResizeHandleProps {
  readonly ref?: Ref<HTMLDivElement>;
  readonly label: string;
  /** Which way the resized pane grows as the handle moves. */
  readonly grows: Grows;
  /** The resized pane's width as drawn now. */
  readonly value: number;
  readonly min: number;
  readonly max: number;
  /** How far one arrow key moves the handle, in CSS pixels. */
  readonly step: number;
  /** The width a drag or key press starts from, read from the page at that moment; `value` when absent. */
  measure?(): number;
  /** Once per drag, at its first move, and once per key press, before the width changes. */
  onStart?(): void;
  /** The width the reader asks for; the owner clamps it to the room there is and keeps it. */
  onResize(width: number): void;
  /** Double-click or Enter: back to the default width. */
  onReset(): void;
  /** Where the handle sits. The owner positions it; it is 12px wide with its line in the middle. */
  readonly className: string;
}

interface Drag {
  readonly pointerId: number;
  readonly startX: number;
  readonly startWidth: number;
  moved: boolean;
}

/**
 * The line between two panes that a drag, the arrow keys, a double-click or Enter resize, shared by the side panel
 * and the Board's decision columns so that both feel the same.
 */
export function ResizeHandle({ ref, label, grows, value, min, max, step, measure, onStart, onResize, onReset, className }: ResizeHandleProps) {
  const drag = useRef<Drag | undefined>(undefined);
  const [dragging, setDragging] = useState(false);

  useEffect(() => {
    if (!dragging) return;
    const { cursor, userSelect } = document.body.style;
    document.body.style.cursor = "col-resize";
    document.body.style.userSelect = "none";
    return () => {
      document.body.style.cursor = cursor;
      document.body.style.userSelect = userSelect;
    };
  }, [dragging]);

  // Once a drag has moved the handle away, WebKit looks for something to drag where the press began: a link the pane
  // uncovered there would start a drag of its own, and the resize would stop halfway (T-1049).
  useEffect(() => {
    const keepResizing = (event: DragEvent): void => {
      if (drag.current !== undefined) event.preventDefault();
    };
    window.addEventListener("dragstart", keepResizing, true);
    return () => window.removeEventListener("dragstart", keepResizing, true);
  }, []);

  const stop = (): void => {
    drag.current = undefined;
    setDragging(false);
  };
  const end = (event: ReactPointerEvent<HTMLDivElement>): void => {
    if (drag.current?.pointerId !== event.pointerId) return;
    if (event.currentTarget.hasPointerCapture(event.pointerId)) event.currentTarget.releasePointerCapture(event.pointerId);
    stop();
  };
  const current = (): number => Math.round(measure?.() ?? value);

  return (
    <div
      ref={ref}
      role="separator"
      tabIndex={0}
      aria-label={label}
      aria-orientation="vertical"
      aria-valuemin={min}
      aria-valuemax={max}
      aria-valuenow={value}
      aria-valuetext={`${value} pixels`}
      title="Drag or use the arrow keys to resize. Double-click or press Enter to reset."
      onPointerDown={(event) => {
        if (event.button !== 0 || !event.isPrimary) return;
        // Else WebKit starts selecting the text the pointer passes over while the handle has it captured. That also keeps the
        // press from focusing the handle: focus it here, or Enter after a drag would go to the field focused before, such
        // as an approval's note, and send it.
        event.preventDefault();
        event.currentTarget.focus({ preventScroll: true });
        drag.current = { pointerId: event.pointerId, startX: event.clientX, startWidth: current(), moved: false };
        event.currentTarget.setPointerCapture(event.pointerId);
      }}
      onPointerMove={(event) => {
        const start = drag.current;
        if (start?.pointerId !== event.pointerId) return;
        if (!start.moved) {
          if (event.clientX === start.startX) return;
          start.moved = true;
          setDragging(true);
          onStart?.();
        }
        onResize(draggedWidth(start.startWidth, start.startX, event.clientX, grows));
      }}
      onPointerUp={end}
      onPointerCancel={end}
      onLostPointerCapture={(event) => {
        if (drag.current?.pointerId === event.pointerId) stop();
      }}
      onDoubleClick={() => {
        stop();
        onReset();
      }}
      onKeyDown={(event) => {
        if (event.metaKey || event.ctrlKey || event.altKey || drag.current !== undefined) return;
        if (event.key === "Enter") {
          onReset();
        } else {
          const next = steppedWidth(current(), event.key, grows, step);
          if (next === undefined) return;
          onStart?.();
          onResize(next);
        }
        // The Board and lists move between items with these keys.
        event.preventDefault();
        event.stopPropagation();
      }}
      className={`group/resize z-10 w-3 cursor-col-resize touch-none select-none focus-visible:outline-none ${className}`}
    >
      <span
        aria-hidden="true"
        className={`pointer-events-none absolute inset-y-0 left-[5px] w-0.5 transition-colors ${
          dragging
            ? "bg-ink-900 dark:bg-ink-100"
            : "bg-transparent group-hover/resize:bg-ink-600 group-focus-visible/resize:bg-ink-900 dark:group-hover/resize:bg-ink-300 dark:group-focus-visible/resize:bg-ink-100"
        }`}
      />
    </div>
  );
}
