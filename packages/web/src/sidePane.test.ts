import { describe, expect, it } from "vitest";

import {
  clampSidePaneWidth,
  clearSidePaneWidth,
  createSidePaneWidthStore,
  DEFAULT_MAX_SIDE_PANE_WIDTH,
  defaultSidePaneWidth,
  draggedSidePaneWidth,
  loadSidePaneWidth,
  maxDockedSidePaneWidth,
  maxSidePaneWidth,
  MIN_PRIMARY_PANE_WIDTH,
  MIN_SIDE_PANE_WIDTH,
  resolveSidePaneWidth,
  saveSidePaneWidth,
  SIDE_PANE_KEY_STEP,
  SIDE_PANE_WIDTH_STORAGE_KEY,
  sidePaneMainClass,
  sidePaneSectionClass,
  steppedSidePaneWidth,
  type SidePaneStorage,
} from "./sidePane.ts";

function memoryStorage(initial: Record<string, string> = {}): SidePaneStorage & { readonly entries: Map<string, string> } {
  const entries = new Map(Object.entries(initial));
  return {
    entries,
    getItem: (key) => entries.get(key) ?? null,
    setItem: (key, value) => {
      entries.set(key, value);
    },
    removeItem: (key) => {
      entries.delete(key);
    },
  };
}

const throwingStorage: SidePaneStorage = {
  getItem() {
    throw new Error("Storage blocked.");
  },
  setItem() {
    throw new Error("Quota exceeded.");
  },
  removeItem() {
    throw new Error("Storage blocked.");
  },
};

describe("SidePane side-by-side and maximized layout and sizing", () => {
  it("docks beside the primary pane on desktop when unmaximized and overlays when maximized", () => {
    expect(sidePaneMainClass(false)).toBe("flex flex-1");
    expect(sidePaneMainClass(true)).toBe("hidden lg:flex lg:flex-1");

    const dockedDefault = sidePaneSectionClass({ maximized: false, hasCustomWidth: false });
    expect(dockedDefault).toContain("flex ");
    expect(dockedDefault).toContain("lg:relative");
    expect(dockedDefault).not.toContain("lg:absolute");
    expect(dockedDefault).toContain("lg:w-[42%]");
    expect(dockedDefault).toContain("lg:max-w-[min(34rem,calc(100%-20rem))]");

    const dockedCustom = sidePaneSectionClass({ maximized: false, hasCustomWidth: true });
    expect(dockedCustom).toContain("lg:relative");
    expect(dockedCustom).not.toContain("lg:absolute");
    expect(dockedCustom).toContain("lg:w-[var(--side-pane-width)]");
    expect(dockedCustom).toContain("lg:max-w-[min(90%,calc(100%-20rem))]");

    const maximized = sidePaneSectionClass({ maximized: true, hasCustomWidth: true });
    expect(maximized).toContain("lg:absolute");
    expect(maximized).toContain("lg:right-0");
    expect(maximized).toContain("lg:w-[90%]");

    // A backgrounded pane yielding to Debug stays hidden across all breakpoints.
    const hiddenPane = sidePaneSectionClass({ hidden: true, maximized: false, hasCustomWidth: false });
    expect(hiddenPane.startsWith("hidden ")).toBe(true);
    expect(hiddenPane).not.toContain("lg:flex ");
  });

  it("computes default, docked-clamped, and 90% maximized widths while reserving >= 320px for the primary pane", () => {
    // At 1280px viewport with 240px left Sidebar, main container is 1040px.
    expect(defaultSidePaneWidth(1040)).toBe(437);
    expect(maxDockedSidePaneWidth(1040)).toBe(1040 - MIN_PRIMARY_PANE_WIDTH); // 720px
    expect(maxSidePaneWidth(1040)).toBe(936);

    // At 1024px (`lg` edge) with 240px left Sidebar, main container is 784px.
    expect(defaultSidePaneWidth(784)).toBe(329);
    expect(maxDockedSidePaneWidth(784)).toBe(464);

    // Wide monitor caps default width at 544px (34rem) while allowing docked drag up to container - 320px and maximize to 90%.
    expect(defaultSidePaneWidth(1600)).toBe(DEFAULT_MAX_SIDE_PANE_WIDTH);
    expect(maxDockedSidePaneWidth(1600)).toBe(1280);
    expect(maxSidePaneWidth(1600)).toBe(1440);

    expect(clampSidePaneWidth(180, 1040)).toBe(MIN_SIDE_PANE_WIDTH);
    expect(clampSidePaneWidth(620, 1040)).toBe(620);
    expect(clampSidePaneWidth(1200, 1040)).toBe(720);

    expect(resolveSidePaneWidth({ customWidth: undefined, maximized: false, containerWidth: 1040 })).toBe(437);
    expect(resolveSidePaneWidth({ customWidth: 620, maximized: false, containerWidth: 1040 })).toBe(620);
    expect(resolveSidePaneWidth({ customWidth: 900, maximized: false, containerWidth: 1040 })).toBe(720);
    expect(resolveSidePaneWidth({ customWidth: 620, maximized: true, containerWidth: 1040 })).toBe(936);
  });

  it("widens when dragging the left edge left and narrows when dragging right", () => {
    expect(draggedSidePaneWidth(440, 840, 640, 1040)).toBe(640);
    expect(draggedSidePaneWidth(440, 840, 940, 1040)).toBe(340);
    expect(draggedSidePaneWidth(440, 840, 1200, 1040)).toBe(MIN_SIDE_PANE_WIDTH);
    expect(draggedSidePaneWidth(440, 840, 100, 1040)).toBe(720);
  });

  it("steps width by 32px with ArrowLeft and ArrowRight and ignores other keys", () => {
    expect(steppedSidePaneWidth(440, "ArrowLeft", 1040)).toBe(440 + SIDE_PANE_KEY_STEP);
    expect(steppedSidePaneWidth(440, "ArrowRight", 1040)).toBe(440 - SIDE_PANE_KEY_STEP);
    expect(steppedSidePaneWidth(330, "ArrowRight", 1040)).toBe(MIN_SIDE_PANE_WIDTH);
    expect(steppedSidePaneWidth(704, "ArrowLeft", 1040)).toBe(720);
    expect(steppedSidePaneWidth(440, "ArrowUp", 1040)).toBeUndefined();
    expect(steppedSidePaneWidth(440, "Escape", 1040)).toBeUndefined();
  });

  it("persists, restores, validates, and resets custom width in localStorage", () => {
    const storage = memoryStorage();
    expect(loadSidePaneWidth(storage)).toBeUndefined();

    saveSidePaneWidth(612.4, storage);
    expect(storage.entries.get(SIDE_PANE_WIDTH_STORAGE_KEY)).toBe("612");
    expect(loadSidePaneWidth(storage)).toBe(612);

    // Below-minimum persisted values clamp up to 320px; corrupt values fall back to undefined.
    storage.setItem(SIDE_PANE_WIDTH_STORAGE_KEY, "120");
    expect(loadSidePaneWidth(storage)).toBe(MIN_SIDE_PANE_WIDTH);
    storage.setItem(SIDE_PANE_WIDTH_STORAGE_KEY, "not-a-number");
    expect(loadSidePaneWidth(storage)).toBeUndefined();
    storage.setItem(SIDE_PANE_WIDTH_STORAGE_KEY, "-50");
    expect(loadSidePaneWidth(storage)).toBeUndefined();

    saveSidePaneWidth(580, storage);
    clearSidePaneWidth(storage);
    expect(loadSidePaneWidth(storage)).toBeUndefined();
  });

  it("notifies subscribers across panes and survives throwing localStorage implementations", () => {
    const storage = memoryStorage({ [SIDE_PANE_WIDTH_STORAGE_KEY]: "520" });
    const store = createSidePaneWidthStore(storage);
    expect(store.get()).toBe(520);

    let notifications = 0;
    const unsubscribe = store.subscribe(() => {
      notifications += 1;
    });

    store.set(640);
    expect(store.get()).toBe(640);
    expect(storage.entries.get(SIDE_PANE_WIDTH_STORAGE_KEY)).toBe("640");
    expect(notifications).toBe(1);

    // Setting the same rounded width does not emit redundant notifications.
    store.set(640.2);
    expect(notifications).toBe(1);

    store.reset();
    expect(store.get()).toBeUndefined();
    expect(storage.entries.has(SIDE_PANE_WIDTH_STORAGE_KEY)).toBe(false);
    expect(notifications).toBe(2);
    unsubscribe();

    // Throwing storage never crashes reads, updates, or resets, and keeps session state in memory.
    const fallbackStore = createSidePaneWidthStore(throwingStorage);
    expect(fallbackStore.get()).toBeUndefined();
    fallbackStore.set(500);
    expect(fallbackStore.get()).toBe(500);
    fallbackStore.reset();
    expect(fallbackStore.get()).toBeUndefined();
  });
});
