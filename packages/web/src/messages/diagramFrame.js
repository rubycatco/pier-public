/*
 * What runs in a diagram's frame, after Pele (`frameDocument` in diagram.ts).
 * It is not part of the page: the frame is given it by address and runs it as
 * a script of the old kind, so it is written to run as it is, and takes
 * nothing from the page's own code. It reads the source it was given, has Pele
 * draw it, and tells the page how tall the drawing is, or why there is none.
 * The frame is this script's alone, so what it names is the frame's, not the page's.
 */

// The frame has no origin of its own to be told apart by, and nothing it says is a secret: a height, or Pele's message.
function tell(said) {
  parent.postMessage(said, "*");
}

// Without Pele there is nothing to say: the page takes a frame that stays silent for one whose scripts did not arrive.
if (globalThis.pele !== undefined) {
  // Said before anything is drawn. A frame that is not shown, in a hidden list or a tab in the background,
  // is given no size and draws nothing until it is: it has started all the same.
  tell({ started: true });
  try {
    const given = JSON.parse(document.getElementById("given").textContent);
    const element = document.getElementById("diagram");
    let drawn = false;
    let ready = false;
    let lastWidth = 0;
    let lastHeight = 0;
    let mounted;
    const reportHeight = () => {
      if (!drawn) return false;
      // Before the parent's layout reaches a cross-origin frame its width is 0, while an empty line box is still 18 px tall.
      const { width, height } = element.getBoundingClientRect();
      if (width <= 0 || height <= 0) return false;
      lastWidth = width;
      if (height !== lastHeight) {
        lastHeight = height;
        tell({ height });
      }
      return true;
    };
    const onWidthChange = () => {
      if (!drawn) return false;
      const { width } = element.getBoundingClientRect();
      if (width <= 0 || width === lastWidth) return false;
      mounted?.refresh();
      return reportHeight();
    };
    // Pele draws again when the frame changes width, and the drawing may then be taller or shorter.
    new ResizeObserver(reportHeight).observe(element);
    addEventListener("resize", onWidthChange);
    mounted = globalThis.pele.mount(element, given.source, {
      ...given.options,
      onRender: () => {
        drawn = true;
        if (ready) reportHeight();
      },
      onError: (error) => {
        drawn = false;
        lastHeight = 0;
        tell({ failure: typeof error?.message === "string" ? error.message : "" });
      },
    });
    // Until the page hears a height the frame is kept hidden at height 0, and a browser throttles a
    // cross-origin frame of no visible size: ResizeObserver will not run until the first height is told.
    ready = true;
    if (drawn && !reportHeight()) {
      // A cross-origin frame's script can run a few milliseconds before the browser gives the frame its width.
      const waitForWidth = (delay) => {
        setTimeout(() => {
          if (drawn && lastWidth === 0 && !onWidthChange() && delay < 1_000) waitForWidth(delay * 2);
        }, delay);
      };
      waitForWidth(16);
    }
  } catch {
    tell({ failure: "" });
  }
}
