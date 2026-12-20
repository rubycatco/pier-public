import { readFileSync } from "node:fs";

import { afterEach, describe, expect, it, vi } from "vitest";

import { HARBOR_MIN_HEIGHT, harborShown, loadSidebarWidth, saveSidebarWidth, sidebarSize } from "./sidebarWidth.ts";

describe("desktop sidebar size", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("leaves room for a kept chat and the default floating panel at the split breakpoint", () => {
    expect(sidebarSize(768)).toEqual({ width: 240, max: 256 });
    expect(sidebarSize(1024)).toEqual({ width: 256, max: 341 });
    expect(sidebarSize(1152)).toEqual({ width: 288, max: 384 });
    expect(sidebarSize(1366)).toEqual({ width: 288, max: 400 });
    expect(sidebarSize(1920)).toEqual({ width: 288, max: 400 });
  });

  it("limits custom widths to a third of the workspace and to 200–400 pixels", () => {
    expect(sidebarSize(1366, 120).width).toBe(200);
    expect(sidebarSize(1366, 329.6).width).toBe(330);
    expect(sidebarSize(1024, 370).width).toBe(341);
    expect(sidebarSize(1920, 900).width).toBe(400);
  });

  it("remembers a deliberate resize independently of the right pane and forgets it on reset", () => {
    const values = new Map([["pier.sidePaneWidth", "480"]]);
    vi.stubGlobal("localStorage", {
      getItem: (key: string) => values.get(key) ?? null,
      setItem: (key: string, value: string) => values.set(key, value),
      removeItem: (key: string) => values.delete(key),
    });
    expect(loadSidebarWidth()).toBeUndefined();
    saveSidebarWidth(366);
    expect(loadSidebarWidth()).toBe(366);
    saveSidebarWidth(undefined);
    expect(loadSidebarWidth()).toBeUndefined();
    expect(values.size).toBe(1);
    expect(values.get("pier.sidePaneWidth")).toBe("480");
  });

  it("uses the default for invalid settings and tolerates disabled browser storage", () => {
    for (const value of ["", "invalid", "-200", "201.5", "401"]) {
      vi.stubGlobal("localStorage", { getItem: () => value });
      expect(loadSidebarWidth()).toBeUndefined();
    }
    vi.stubGlobal("localStorage", undefined);
    expect(loadSidebarWidth()).toBeUndefined();
    saveSidebarWidth(250);
    saveSidebarWidth(undefined);
  });
});

describe("harborShown", () => {
  it("puts the workspace row on the water exactly when the theme draws the harbor", () => {
    const theme = readFileSync(new URL("./pixel/theme.css", import.meta.url), "utf8");
    expect(theme).toContain(`@container harbor (min-height: ${HARBOR_MIN_HEIGHT}px)`);
    expect(harborShown(0)).toBe(false);
    expect(harborShown(HARBOR_MIN_HEIGHT - 0.5)).toBe(false);
    expect(harborShown(HARBOR_MIN_HEIGHT)).toBe(true);
    expect(harborShown(400)).toBe(true);
  });
});
