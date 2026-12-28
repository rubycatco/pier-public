import { useEffect, useRef, type KeyboardEvent, type MouseEvent, type RefObject } from "react";

import type { EditPoint } from "../docs/docBlocks.ts";
import { boxAt, ticked } from "../docs/liveLine.ts";
import { selectedToRead } from "./DocBlockActions.tsx";

/** The to-do of this Doc under a press. A section of another Doc shown under a line has places of its own. */
const itemOf = (target: EventTarget): HTMLElement | null =>
  target instanceof Element && target.closest("[data-doc-under]") === null ? target.closest<HTMLElement>("li[data-doc-from]") : null;

const OVER_THE_PAGE = '[role="dialog"]:not([data-closed]), [role="menu"]:not([data-closed])';

/** What took the press under way, so that nothing else follows from it. */
interface Press {
  /** It was on a to-do's box: what follows is not for the text. */
  onBox: boolean;
  /** It was beside something open over the page, and closes that. */
  closes: boolean;
}

export function useDocPress(): RefObject<Press> {
  const press = useRef<Press>({ onBox: false, closes: false });
  useEffect(() => {
    // On the window, before what is open hears of the press: at the click it is gone.
    const down = ({ target }: PointerEvent): void => {
      press.current.closes = [...document.querySelectorAll(OVER_THE_PAGE)].some((open) => !(target instanceof Node && open.contains(target)));
    };
    window.addEventListener("pointerdown", down, true);
    return () => window.removeEventListener("pointerdown", down, true);
  }, []);
  return press;
}

/**
 * What a press in a Doc's text does besides opening the block under it (T-2148): it ticks a to-do where it is read, and
 * under the last words it goes on writing there. `on` while the Doc saves itself and can be written in.
 */
export function docPresses({ pressed, on, phone, content, end, tick, change, write }: {
  readonly pressed: RefObject<Press>;
  readonly on: boolean;
  readonly phone: boolean;
  readonly content: string;
  /** Where the text ends on the screen. */
  end(): number;
  /** Ticks the to-do that begins at `pos` in the editor; undefined while there is none. */
  readonly tick: ((pos: number) => void) | undefined;
  change(text: string): void;
  write(point: EditPoint): void;
}) {
  const swallow = (event: MouseEvent): void => {
    if (pressed.current.onBox) event.stopPropagation();
  };
  const toggled = (item: HTMLElement): boolean => {
    const at = Number(item.dataset.docFrom);
    const box = boxAt(content, at);
    if (box === undefined) return false;
    if (tick === undefined) change(ticked(content, box));
    else tick(at);
    return true;
  };
  return {
    // On the press: by the time of the click the editor may have come under the pointer.
    onMouseDownCapture(event: MouseEvent<HTMLElement>): void {
      pressed.current.onBox = false;
      if (!on || event.button !== 0) return;
      const item = itemOf(event.target);
      const area = item?.querySelector(":scope > input, :scope > p > input")?.getBoundingClientRect();
      if (!item || !area || event.clientX < area.left - 6 || event.clientX > area.right + 4 || event.clientY < area.top - 6 || event.clientY > area.bottom + 6) return;
      if (!pressed.current.closes && !toggled(item)) return;
      pressed.current.onBox = true;
      event.preventDefault();
      event.stopPropagation();
    },
    onKeyDown(event: KeyboardEvent<HTMLElement>): void {
      if (!on || event.key !== " " || !(event.target instanceof HTMLInputElement) || event.target.type !== "checkbox") return;
      const item = itemOf(event.target);
      if (item && toggled(item)) event.preventDefault();
    },
    onMouseUpCapture: swallow,
    onClickCapture(event: MouseEvent<HTMLElement>): void {
      swallow(event);
      if (pressed.current.onBox || pressed.current.closes || !on || phone || event.target !== event.currentTarget || event.clientY <= end()) return;
      if (!selectedToRead()) write({ pos: content.length, under: true });
    },
  };
}
