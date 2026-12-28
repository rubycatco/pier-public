import { Component, useEffect, useLayoutEffect, useRef, useState, type ReactNode, type RefObject } from "react";

import { movedSince, placeIn, watchScrolling, type Place } from "../scrollHold.ts";
import { scrollItself } from "./pageScroll.ts";

interface ListProps {
  /** Off, it is a plain box. */
  readonly on: boolean;
  /** Nothing else of the page is in view that the reader could wait for. */
  readonly alone: boolean;
  readonly own: string;
  /** Called whenever `children` were drawn anew, with the lines in view already back in place. */
  onDrawn(): void;
  readonly className: string;
  readonly children: ReactNode;
}

/** Measures right before React changes the page, which only a class can. */
class LinesInPlace extends Component<ListProps & { readonly box: RefObject<HTMLDivElement | null> }> {
  override getSnapshotBeforeUpdate(before: ListProps): Place | null {
    const { on, own, children, box } = this.props;
    return on && before.on && before.own === own && before.children !== children ? placeIn(box.current!.parentElement!) : null;
  }

  override componentDidUpdate(before: ListProps, _state: unknown, place: Place | null): void {
    if (place !== null) {
      const view = this.props.box.current!.parentElement!;
      const moved = movedSince(view, place);
      if (moved !== 0) scrollItself(view, view.scrollTop + moved);
    }
    if (before.children !== this.props.children) this.props.onDrawn();
  }

  override render(): ReactNode {
    return <div ref={this.props.box} className={this.props.className}>{this.props.children}</div>;
  }
}

/**
 * All that is in a scrolling view whose lines come and go as agents work (T-1916). While the reader scrolls, or has a
 * finger on it, it stays as it is and is not drawn again. What changed meanwhile shows once they are done, and the lines
 * they see keep their place, then and at every later change. This takes the place of the browser's scroll anchoring,
 * which jumps in the middle of a scroll in WebKit and which some phones do not have: the view needs `overflow-anchor: none`.
 * Where the list is `alone`, as on a phone, the rest of the page is not drawn again meanwhile either (`whenStill`).
 *
 * `own` is what the reader chose to see. A change to it shows at once, as does what a part changes in its own state, and
 * neither scrolls anything.
 */
export function StillWhileScrolled({ on, alone, own, onDrawn, className, children }: ListProps) {
  const box = useRef<HTMLDivElement>(null);
  const last = useRef<{ readonly own: string; readonly children: ReactNode }>(undefined);
  const [scrolling, setScrolling] = useState(false);
  const shown = on && scrolling && last.current?.own === own ? last.current.children : children;

  useEffect(() => {
    if (!on) return;
    const stop = watchScrolling(box.current!.parentElement!, alone, setScrolling);
    return () => {
      stop();
      setScrolling(false);
    };
  }, [on, alone]);

  useLayoutEffect(() => {
    last.current = { own, children: shown };
  });

  return <LinesInPlace on={on} alone={alone} own={own} onDrawn={onDrawn} className={className} box={box}>{shown}</LinesInPlace>;
}
