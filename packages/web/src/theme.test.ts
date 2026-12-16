import { afterEach, describe, expect, it, vi } from "vitest";

import { DEFAULT_THEME, getTheme, readTheme, setTheme, subscribeTheme } from "./theme.ts";

function denied(): never {
  throw new Error("Storage unavailable");
}

describe("the device theme", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("starts a browser that has chosen nothing in Pixel Pier", () => {
    expect(DEFAULT_THEME).toBe("pixel-pier");
  });

  it.each([
    [null, "pixel-pier"],
    ["", "pixel-pier"],
    ["unknown", "pixel-pier"],
    ["toString", "pixel-pier"],
    ["pixel-pier", "pixel-pier"],
    ["letterpress", "letterpress"],
  ])("reads a saved choice of %s as %s", (value, expected) => {
    vi.stubGlobal("localStorage", { getItem: () => value });
    expect(readTheme()).toBe(expected);
  });

  it("stores every choice, the default included", () => {
    const stored = new Map<string, string>();
    vi.stubGlobal("localStorage", {
      getItem: (key: string) => stored.get(key) ?? null,
      setItem: (key: string, value: string) => stored.set(key, value),
    });
    vi.stubGlobal("document", { documentElement: { dataset: {} } });
    setTheme("letterpress");
    expect(readTheme()).toBe("letterpress");
    setTheme("pixel-pier");
    expect(stored.get("pier.theme")).toBe("pixel-pier");
  });

  it("keeps the current page usable when the browser refuses storage", () => {
    vi.stubGlobal("localStorage", { getItem: denied, setItem: denied, removeItem: denied });
    vi.stubGlobal("document", { documentElement: { dataset: {} } });
    expect(readTheme()).toBe("pixel-pier");
    const listener = vi.fn();
    const unsubscribe = subscribeTheme(listener);
    setTheme("letterpress");
    expect(getTheme()).toBe("letterpress");
    expect(document.documentElement.dataset.theme).toBe("letterpress");
    unsubscribe();
    setTheme("pixel-pier");
    expect(listener).toHaveBeenCalledTimes(1);
  });
});
