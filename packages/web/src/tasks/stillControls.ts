import { cameJustNow } from "./approval.ts";

/** Left, top, right and bottom in the window, in pixels. */
export type Edges = readonly [number, number, number, number];

/** What scrolls around a control. */
export interface ViewPlace {
  readonly left: number;
  readonly top: number;
  /** How far down it can scroll. */
  readonly end: number;
  /** How often the page has scrolled it without the reader (`pageScroll.ts`). */
  readonly itself: number;
}

/** Where a control stands, and what it answers. */
export interface ControlPlace {
  readonly request: string;
  readonly screen: Edges;
  /** It is in a row that can stick to the edge of a view, so scrolling moves it less far, or not at all. */
  readonly sticks: boolean;
  /** The nearest first. */
  readonly views: readonly ViewPlace[];
}

/** Less than this is rounding, and is left to add up until it is more. */
const near = (one: number, other: number): boolean => Math.abs(one - other) <= 1;

const sum = (views: readonly ViewPlace[], side: "left" | "top"): number => views.reduce((all, view) => all + view[side], 0);

/** Whether a control is where scrolling alone brings it. */
function onlyScrolled(before: ControlPlace, now: ControlPlace): boolean {
  const sides = ["left", "top"] as const;
  const scrolled = sides.map((side) => sum(now.views, side) - sum(before.views, side));
  if (scrolled.every((by) => by === 0)) return false;
  const moved = now.screen.map((edge, index) => edge - before.screen[index]!);
  const sticks = before.sticks || now.sticks;
  // The scroll position is rounded, and so is where it stood before.
  return moved.every((by, index) => {
    const most = -scrolled[index % 2]!;
    return sticks
      ? near(by, moved[index % 2]!) && by >= Math.min(0, most) - 2 && by <= Math.max(0, most) + 2
      : Math.abs(by - most) <= 2;
  });
}

/**
 * A press is meant for what was there when the reader aimed, so a control may send only once it has stood in one place,
 * in one size, for a moment. One that has just come has not, nor one that has moved, whatever moved it: a request gone,
 * a picture, a new message, a wider page. Only what the reader has just changed does not count, nor their own scrolling.
 */
export function createStillControls<Control extends WeakKey>() {
  const held = new WeakMap<Control, ControlPlace & { readonly cut: readonly boolean[]; readonly since: number }>();
  return {
    /**
     * To be told after every change of the layout and every scroll, or the next scroll would be taken for what moved it.
     * `byReader`: the reader has just opened this, or changed something else in the same request, which moved it.
     */
    see(control: Control, now: ControlPlace, at: number, byReader = false): void {
      const before = held.get(control);
      if (before === undefined || before.request !== now.request) {
        return void held.set(control, { ...now, cut: [], since: byReader ? -Infinity : at });
      }
      const { views } = before;
      // Scrolled further than there is now, a view goes back by itself, though maybe only some frames later.
      const cut = now.views.map(({ end }, index) => {
        const was = views[index];
        return was !== undefined && was.top > end + 1 && (end < was.end || before.cut[index] === true);
      });
      const itself = views.length !== now.views.length || cut.includes(true) || now.views.some((view, index) => view.itself !== views[index]!.itself);
      const still = now.screen.every((edge, index) => near(edge, before.screen[index]!));
      const moved = !still && !byReader && (itself || !onlyScrolled(before, now));
      held.set(control, { ...now, screen: still ? before.screen : now.screen, cut, since: moved ? at : before.since });
    },
    maySend: (control: Control, at: number): boolean => held.has(control) && !cameJustNow(held.get(control)!.since, at),
  };
}
