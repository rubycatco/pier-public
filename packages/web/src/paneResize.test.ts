import { describe, expect, it } from "vitest";

import { createWidthStore, draggedWidth, loadWidth, steppedWidth, type WidthStorage } from "./paneResize.ts";

function memoryStorage(initial: Record<string, string> = {}): WidthStorage & { readonly entries: Map<string, string> } {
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

const throwingStorage: WidthStorage = {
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

const SPEC = { key: "pier.exampleWidth", min: 320, max: 10_000 } as const;

describe("resizing a pane", () => {
  it("widens a pane anchored on the right as its handle moves left, and one anchored on the left as it moves right", () => {
    expect(draggedWidth(440, 840, 640, "left")).toBe(640);
    expect(draggedWidth(440, 840, 940, "left")).toBe(340);
    expect(draggedWidth(260, 260, 300, "right")).toBe(300);
    expect(draggedWidth(260, 260, 200, "right")).toBe(200);
  });

  it("moves the handle a step the arrow's way and ignores other keys", () => {
    expect(steppedWidth(440, "ArrowLeft", "left", 32)).toBe(472);
    expect(steppedWidth(440, "ArrowRight", "left", 32)).toBe(408);
    expect(steppedWidth(260, "ArrowLeft", "right", 8)).toBe(252);
    expect(steppedWidth(260, "ArrowRight", "right", 8)).toBe(268);
    expect(steppedWidth(440, "ArrowUp", "left", 32)).toBeUndefined();
    expect(steppedWidth(440, "Escape", "left", 32)).toBeUndefined();
  });

  it("reads back a saved width within its bounds and ignores what is not a positive number", () => {
    const storage = memoryStorage();
    expect(loadWidth(SPEC, storage)).toBeUndefined();
    storage.setItem(SPEC.key, "612.4");
    expect(loadWidth(SPEC, storage)).toBe(612);
    storage.setItem(SPEC.key, "120");
    expect(loadWidth(SPEC, storage)).toBe(320);
    storage.setItem(SPEC.key, "99999");
    expect(loadWidth(SPEC, storage)).toBe(10_000);
    for (const bad of ["not-a-number", "-50", "0", " "]) {
      storage.setItem(SPEC.key, bad);
      expect(loadWidth(SPEC, storage)).toBeUndefined();
    }
    expect(loadWidth(SPEC, throwingStorage)).toBeUndefined();
  });

  it("saves the chosen width, tells every pane once per change, and forgets it on reset", () => {
    const storage = memoryStorage({ [SPEC.key]: "520" });
    const store = createWidthStore(SPEC, storage);
    expect(store.get()).toBe(520);
    let notifications = 0;
    const unsubscribe = store.subscribe(() => {
      notifications += 1;
    });

    store.set(640);
    expect(store.get()).toBe(640);
    expect(storage.entries.get(SPEC.key)).toBe("640");
    expect(notifications).toBe(1);
    // The same rounded width is no change.
    store.set(640.2);
    expect(notifications).toBe(1);
    store.set(Number.NaN);
    expect(store.get()).toBe(640);

    store.reset();
    expect(store.get()).toBeUndefined();
    expect(storage.entries.has(SPEC.key)).toBe(false);
    expect(notifications).toBe(2);
    unsubscribe();
    store.set(700);
    expect(notifications).toBe(2);
  });

  it("keeps the width for this visit when the browser refuses storage", () => {
    const store = createWidthStore(SPEC, throwingStorage);
    expect(store.get()).toBeUndefined();
    store.set(500);
    expect(store.get()).toBe(500);
    store.reset();
    expect(store.get()).toBeUndefined();
    const none = createWidthStore(SPEC, undefined);
    none.set(480);
    expect(none.get()).toBe(480);
  });
});
