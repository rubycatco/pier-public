import { cameJustNow } from "./approval.ts";

/** Left, top, right and bottom, in pixels. */
export type Edges = readonly [number, number, number, number];

/** Where a control stands. */
export interface ControlPlace {
  /** In the window. */
  readonly screen: Edges;
  /** In what scrolls, however far that is scrolled. */
  readonly page: Edges;
  /** The left and the top of the view it scrolls in, in the window. */
  readonly view: readonly [number, number];
  /** How far that can scroll. Where less is left, the browser scrolls back by itself. */
  readonly end: number;
}

/** Less than this is rounding, and is left to add up until it is more. */
const keep = <T extends readonly number[]>(before: T, now: T): T => (now.every((each, index) => Math.abs(each - before[index]!) <= 1) ? before : now);

/**
 * For controls that scroll with a long text. A press is meant for what was there when the reader aimed, so a control may
 * send only once it has stood in one place, in one size, for a moment. One that has just come has not, nor one that a
 * picture above it, a line taken out or a wider page has moved. The reader's own scrolling does not count.
 */
export function createStillControls<Control extends WeakKey>() {
  const held = new WeakMap<Control, ControlPlace & { readonly since: number; readonly laidOut: number }>();
  return {
    /** To be told after every change of the layout and every scroll, or the next change would be taken for what moved it. */
    see(control: Control, now: ControlPlace, at: number): void {
      const before = held.get(control);
      if (before === undefined) return void held.set(control, { ...now, since: at, laidOut: at });
      const screen = keep(before.screen, now.screen);
      const page = keep(before.page, now.page);
      const view = keep(before.view, now.view);
      const [end] = keep([before.end], [now.end]);
      const laidOut = page !== before.page || view !== before.view || end! < before.end ? at : before.laidOut;
      // The browser may scroll back only some frames after the text got shorter.
      const moved = screen !== before.screen && cameJustNow(laidOut, at);
      held.set(control, { screen, page, view, end: end!, laidOut, since: moved ? at : before.since });
    },
    maySend: (control: Control, at: number): boolean => held.has(control) && !cameJustNow(held.get(control)!.since, at),
  };
}
