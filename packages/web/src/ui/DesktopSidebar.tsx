import { useLayoutEffect, useRef, useState, type ReactNode, type RefObject } from "react";

import { loadSidebarWidth, MIN_SIDEBAR_WIDTH, saveSidebarWidth, sidebarSize } from "../sidebarWidth.ts";
import { Icon } from "./bits.tsx";
import { useEscapeLayer } from "./KeyboardShortcuts.tsx";

interface Drag {
  readonly pointerId: number;
  readonly startX: number;
  readonly startWidth: number;
}

const draggedWidth = (start: Drag, x: number) => start.startWidth + x - start.startX;

/** Only this frame re-renders during a drag. The list, its scroll position and the workspace stay mounted. */
export function DesktopSidebar({ navRef, children }: {
  readonly navRef: RefObject<HTMLElement | null>;
  readonly children: ReactNode;
}) {
  const [workspace, setWorkspace] = useState(() => document.documentElement.clientWidth);
  const [preferred, setPreferred] = useState(loadSidebarWidth);
  const [preview, setPreview] = useState<number>();
  const drag = useRef<Drag | null>(null);
  const { width, max } = sidebarSize(workspace, preview ?? preferred);

  useLayoutEffect(() => {
    const parent = navRef.current?.parentElement;
    if (!parent) return;
    const measure = () => setWorkspace(parent.clientWidth);
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(parent);
    return () => observer.disconnect();
  }, [navRef]);

  const cancel = () => {
    drag.current = null;
    setPreview(undefined);
  };
  useEscapeLayer(preview !== undefined, cancel, "overlay");

  const commit = (next: number | undefined) => {
    setPreferred(next);
    saveSidebarWidth(next);
  };

  return (
    <nav
      ref={navRef}
      aria-label="Conversations"
      style={{ width }}
      className="on-sky desktop-sky relative flex shrink-0 bg-sidebar pt-[var(--safe-top)] pb-[var(--safe-bottom)] after:pointer-events-none after:absolute after:inset-y-0 after:right-0 after:w-px after:bg-ink-900/10 dark:after:bg-white/10"
    >
      {children}
      <div
        role="separator"
        aria-orientation="vertical"
        aria-label="Resize sidebar"
        aria-valuemin={MIN_SIDEBAR_WIDTH}
        aria-valuemax={max}
        aria-valuenow={width}
        aria-valuetext={`${width} pixels`}
        title="Drag or use the arrow keys to resize. Double-click or press Enter to reset."
        tabIndex={0}
        className="group/resize absolute inset-y-0 -right-0.5 z-20 w-2.5 cursor-col-resize touch-none select-none focus-visible:outline-none"
        // A native drag in WebKit would take the remaining pointer events away from the separator.
        onDragStart={(event) => event.preventDefault()}
        onPointerDown={(event) => {
          if (event.button !== 0 || !event.isPrimary || drag.current) return;
          event.currentTarget.setPointerCapture(event.pointerId);
          drag.current = { pointerId: event.pointerId, startX: event.clientX, startWidth: width };
          setPreview(width);
        }}
        onPointerMove={(event) => {
          const start = drag.current;
          if (start?.pointerId !== event.pointerId) return;
          setPreview(draggedWidth(start, event.clientX));
        }}
        onPointerUp={(event) => {
          const start = drag.current;
          if (start?.pointerId !== event.pointerId) return;
          const next = sidebarSize(workspace, draggedWidth(start, event.clientX)).width;
          if (next !== start.startWidth) commit(next);
          cancel();
        }}
        onLostPointerCapture={(event) => {
          if (drag.current?.pointerId === event.pointerId) cancel();
        }}
        onDoubleClick={() => commit(undefined)}
        onKeyDown={(event) => {
          if (drag.current || event.altKey || event.metaKey || event.ctrlKey) return;
          if (event.key === "Enter") commit(undefined);
          else if (event.key === "ArrowLeft" || event.key === "ArrowRight") {
            const next = sidebarSize(workspace, width + (event.key === "ArrowLeft" ? -8 : 8)).width;
            if (next !== width) commit(next);
          } else return;
          event.preventDefault();
        }}
      >
        <span
          aria-hidden="true"
          className={`pointer-events-none absolute inset-y-0 right-px flex w-0.5 items-center justify-center bg-signal-500 text-signal-700 transition-opacity group-hover/resize:opacity-100 group-focus-visible/resize:opacity-100 dark:text-signal-300 ${preview === undefined ? "opacity-0" : "opacity-100"}`}
        >
          <Icon name="resize" className="h-5.5 w-6 rounded-md border border-signal-500 bg-white p-0.5 dark:bg-ink-900" />
        </span>
      </div>
    </nav>
  );
}
