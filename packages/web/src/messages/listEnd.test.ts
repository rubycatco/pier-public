import { describe, expect, it } from "vitest";

import {
  anchoredScrollTop,
  atEnd,
  captureScrollAnchor,
  endInView,
  heldAtSteadyRow,
  initialTargetLineTop,
  isShown,
  trackPlace,
  type RowBox,
} from "./listEnd.ts";

const box = (scrollHeight: number, scrollTop: number, clientHeight: number) => ({ scrollHeight, scrollTop, clientHeight });
const row = (seq: number, offsetTop: number, offsetHeight: number): RowBox => ({ seq, offsetTop, offsetHeight });

describe("the end of a list of messages", () => {
  it("is in view at the end and a little above it, and not further up", () => {
    expect(endInView(box(2000, 1400, 600))).toBe(true);
    expect(endInView(box(2000, 1360, 600))).toBe(true);
    expect(endInView(box(2000, 1352, 600))).toBe(false);
    expect(endInView(box(2000, 0, 600))).toBe(false);
  });

  it("is in view in a list too short to scroll", () => {
    expect(endInView(box(300, 0, 600))).toBe(true);
  });

  it("is not in view in a hidden box, whose sizes are all zero", () => {
    const hidden = box(0, 0, 0);
    expect(isShown(hidden)).toBe(false);
    expect(atEnd(hidden)).toBe(true);
    expect(endInView(hidden)).toBe(false);
  });

  it("waits until a hidden channel is shown before placing it at the first unread message", () => {
    const place = trackPlace();
    // Opened behind a full-screen thread on a narrow window: nothing can be measured yet.
    expect(place.sized(box(0, 0, 0), 0)).toBeUndefined();
    // Back to the channel: lands at the unread line rather than jumping to the bottom.
    expect(place.sized(box(2000, 0, 600), 424)).toBe(400);
    place.scrolled(box(2000, 400, 600));
    expect(place.atEnd).toBe(false);
  });

  it("opens again at what is new, or at the end, once the server's page takes the place of a kept one", () => {
    const place = trackPlace();
    expect(place.sized(box(1200, 0, 600), undefined)).toBe(1200);
    place.scrolled(box(1200, 600, 600));
    place.openAgain();
    expect(place.sized(box(2000, 600, 600), 1024)).toBe(1000);
    place.openAgain();
    expect(place.sized(box(2000, 600, 600), undefined)).toBe(2000);
  });

  it("keeps the reader's place across hiding on a narrow window and resizing beside a thread", () => {
    const place = trackPlace();
    expect(place.sized(box(2000, 0, 600), undefined)).toBe(2000);
    place.scrolled(box(2000, 1400, 600));
    expect(place.atEnd).toBe(true);

    // Scrolled up in the channel, then opened a thread beside it: browser scroll anchoring is left alone.
    place.scrolled(box(2000, 500, 600));
    expect(place.atEnd).toBe(false);
    expect(place.sized(box(3200, 820, 600), undefined)).toBeUndefined();

    // Hidden behind a thread on a narrow window, then shown again: restores the saved scrollTop.
    expect(place.sized(box(0, 0, 0), undefined)).toBeUndefined();
    expect(place.sized(box(3200, 0, 600), undefined)).toBe(820);
  });

  it("keeps Load earlier messages uncut on initial open when unreads start above or at the first item", () => {
    const placeWithEarlierUnread = trackPlace();
    const targetForEarlierUnread = initialTargetLineTop({
      emptyWithTop: false,
      hasEarlierUnread: true,
      firstItemStartsNew: false,
      newLineOffsetTop: undefined,
      preambleOffsetTop: 0,
    });
    expect(placeWithEarlierUnread.sized(box(2400, 0, 600), targetForEarlierUnread)).toBe(0);

    const placeFirstItemNew = trackPlace();
    const targetForFirstNew = initialTargetLineTop({
      emptyWithTop: false,
      hasEarlierUnread: false,
      firstItemStartsNew: true,
      newLineOffsetTop: 64,
      preambleOffsetTop: 0,
    });
    expect(placeFirstItemNew.sized(box(2400, 0, 600), targetForFirstNew)).toBe(0);

    // In a Task sidebar with a 280px TaskOverview above `Load earlier messages`, lands cleanly at 280px.
    const placeInTaskPane = trackPlace();
    expect(
      placeInTaskPane.sized(
        box(2400, 0, 600),
        initialTargetLineTop({
          emptyWithTop: false,
          hasEarlierUnread: true,
          firstItemStartsNew: false,
          newLineOffsetTop: undefined,
          preambleOffsetTop: 280,
        }),
      ),
    ).toBe(280);

    // Mid-page unread divider still lands 24px above the `New` line.
    const placeMidPage = trackPlace();
    expect(
      placeMidPage.sized(
        box(2400, 0, 600),
        initialTargetLineTop({
          emptyWithTop: false,
          hasEarlierUnread: false,
          firstItemStartsNew: false,
          newLineOffsetTop: 424,
        }),
      ),
    ).toBe(400);
  });
});

describe("scroll position anchoring across SidePane width reflows", () => {
  const wideRows: RowBox[] = [
    row(37, 940, 62), // only 2px tail peeking into [1000, 1660]
    row(38, 1002, 90), // topVisibleSeq (+2px)
    row(39, 1092, 110),
    row(40, 1202, 140),
    row(41, 1342, 95), // +342px inside viewport
    row(42, 1437, 300),
  ];

  // After opening a 437px docked SidePane, messages wrap onto more lines (~1.5x taller).
  const narrowRows: RowBox[] = [
    row(37, 1410, 96),
    row(38, 1506, 138),
    row(39, 1644, 168),
    row(40, 1812, 214),
    row(41, 2026, 148),
    row(42, 2174, 460),
  ];

  it("anchors on the open thread root message across open, drag, and close without 1px drift", () => {
    const snapshot = captureScrollAnchor(box(2400, 1000, 660), wideRows);
    expect(snapshot.topVisibleSeq).toBe(38);
    expect(snapshot.visibleRows.has(41)).toBe(true);

    // Opening thread [41] (which was at viewport y = 1342 - 1000 = +342px):
    const openTop = anchoredScrollTop({
      snapshot,
      nextBox: box(3600, 1000, 660),
      nextRows: narrowRows,
      atEnd: false,
      preferredSeq: 41,
    });
    expect(openTop).toBe(2026 - 342); // 1684 -> row 41 stays at y = +342px!

    // Closing thread [41] returns to the exact 1000px scrollTop:
    const closedTop = anchoredScrollTop({
      snapshot,
      nextBox: box(2400, openTop!, 660),
      nextRows: wideRows,
      atEnd: false,
      preferredSeq: 41,
    });
    expect(closedTop).toBe(1000);
  });

  it("compensates when header or banner wrapping shifts the scroll box's top edge down on screen", () => {
    const snapshot = captureScrollAnchor({ ...box(2400, 1000, 660), boxTop: 94 }, wideRows);
    // Row 41 was at viewportOffset +342 (screen Y = 94 + 342 = 436). When SidePane opens, header wraps +24px (`boxTop = 118`).
    const openTop = anchoredScrollTop({
      snapshot,
      nextBox: { ...box(3600, 1000, 636), boxTop: 118 },
      nextRows: narrowRows,
      atEnd: false,
      preferredSeq: 41,
    });
    // Row 41 (`offsetTop = 2026`) is placed at `viewportOffset = 342 - 24 = 318`, so screen Y stays `118 + 318 = 436`!
    expect(openTop).toBe(2026 - 318);
  });

  it("falls back to the first visible message at the top of the viewport when no visible thread root is open", () => {
    const snapshot = captureScrollAnchor(box(2400, 1000, 660), wideRows);
    // Thread [12] is open far above the current viewport (not in `snapshot.visibleRows`): do NOT yank back to [12].
    const nextTop = anchoredScrollTop({
      snapshot,
      nextBox: box(3600, 1000, 660),
      nextRows: narrowRows,
      atEnd: false,
      preferredSeq: 12,
    });
    // Row 38 was at +2px (1002 - 1000), ignoring row 37's 2px trailing sliver -> 1506 - 2 = 1504.
    expect(nextTop).toBe(1504);
  });

  it("scales proportionally inside a tall message spanning the top edge of the viewport", () => {
    const snapshot = captureScrollAnchor(box(2200, 1000, 600), [
      row(10, 800, 500), // -200px (40% scrolled past top)
      row(11, 1300, 120),
    ]);
    expect(snapshot.topVisibleSeq).toBe(10);

    const nextTop = anchoredScrollTop({
      snapshot,
      nextBox: box(3300, 1000, 600),
      nextRows: [
        row(10, 1100, 750), // 1.5x taller -> 40% is 300px past 1100 = 1400
        row(11, 1850, 180),
      ],
      atEnd: false,
    });
    expect(nextTop).toBe(1400);
  });

  it("stays at the end when atEnd is true unless reflowing lower messages would push an open visible thread root off-screen", () => {
    const endSnapshot = captureScrollAnchor(box(1660, 1000, 660), [
      row(48, 1060, 80), // +60px near top of viewport
      row(49, 1140, 260),
      row(50, 1400, 260),
    ]);

    // No open thread (e.g., ChannelDetailsPane opened or window resized while at bottom): stays at end.
    expect(
      anchoredScrollTop({
        snapshot: endSnapshot,
        nextBox: box(2600, 1000, 660),
        nextRows: [row(48, 1580, 120), row(49, 1700, 450), row(50, 2150, 450)],
        atEnd: true,
      }),
    ).toBe(2600);

    // Clicked `Reply in thread` on [48] above two long messages [49, 50]: keeps [48] at +60px instead of pushing it above maxScrollTop (1940).
    expect(
      anchoredScrollTop({
        snapshot: endSnapshot,
        nextBox: box(2600, 1000, 660),
        nextRows: [row(48, 1580, 120), row(49, 1700, 450), row(50, 2150, 450)],
        atEnd: true,
        preferredSeq: 48,
      }),
    ).toBe(1580 - 60);

    // Clicked `Reply in thread` on [50] (the bottom message, still visible at maxScrollTop = 1940): stays at end!
    expect(
      anchoredScrollTop({
        snapshot: endSnapshot,
        nextBox: box(2600, 1000, 660),
        nextRows: [row(48, 1580, 120), row(49, 1700, 450), row(50, 2150, 450)],
        atEnd: true,
        preferredSeq: 50,
      }),
    ).toBe(2600);
  });

  it("holds a row in view that is as high as before when earlier messages come above the first, which then shows no author", () => {
    // [11] was the first of the list, with its author's name, and is 38px lower below [10].
    const snapshot = captureScrollAnchor(box(1500, 0, 660), [row(11, 28, 96), row(12, 124, 58), row(13, 182, 58)]);
    const nextRows = [row(10, 560, 58), row(11, 618, 58), row(12, 676, 58), row(13, 734, 58)];
    const nextBox = box(2100, 0, 660);
    expect(anchoredScrollTop({ snapshot: heldAtSteadyRow(snapshot, nextRows), nextBox, nextRows, atEnd: false })).toBe(676 - 124);
    // None is as high as before: the first in view, as ever.
    expect(heldAtSteadyRow(snapshot, [row(11, 618, 58)])).toBe(snapshot);
    expect(heldAtSteadyRow(undefined, nextRows)).toBeUndefined();
  });
});
