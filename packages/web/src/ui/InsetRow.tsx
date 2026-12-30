/**
 * A line inside a message or a card that opens in its place to its details (`INSET_ROW_BUTTON`): a Doc an agent changed,
 * or a decision on a Task. The line that was pressed stays on screen with what opened under it.
 */
import { createContext, useCallback, useContext, useLayoutEffect, useRef, useState, type ReactNode } from "react";

import { Icon, INSET_ROW_BUTTON } from "@pier/design/bits";

import { showItself } from "./pageScroll.ts";

/**
 * Called when a line opens or closes anywhere in a list of messages, also in what stands above its first message: the list
 * keeps the reader's place instead of following its end, as when a long message is opened.
 */
export const InsetRowResizeContext = createContext<(() => void) | undefined>(undefined);

export function InsetRow({ face, children }: {
  /** What the closed line says. The arrow at its end is added here. */
  readonly face: ReactNode;
  /** What it opens to. Details that load call `keepInView` once they are there. */
  readonly children: (keepInView: () => void) => ReactNode;
}) {
  const onResize = useContext(InsetRowResizeContext);
  const [open, setOpen] = useState(false);
  const box = useRef<HTMLDivElement>(null);
  const pressed = useRef(false);
  const keepInView = useCallback(() => {
    showItself(box.current);
    onResize?.();
  }, [onResize]);
  useLayoutEffect(() => {
    if (pressed.current) keepInView();
  }, [open, keepInView]);
  return (
    // Room at the bottom for the button that floats there and leads back to the newest message.
    <div ref={box} className="min-w-0 scroll-mt-2 scroll-mb-12">
      <button
        type="button"
        aria-expanded={open}
        className={INSET_ROW_BUTTON}
        onClick={() => {
          pressed.current = true;
          setOpen(!open);
        }}
      >
        {face}
        <Icon name={open ? "chevronDown" : "next"} className="size-3 shrink-0" />
      </button>
      {open && children(keepInView)}
    </div>
  );
}
