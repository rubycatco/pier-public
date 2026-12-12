import { describe, expect, it } from "vitest";

import { recoverFromPreloadError } from "./serviceWorker.ts";

describe("Vite lazy-chunk preload recovery", () => {
  it("reloads at most once per URL when online and never reloads offline", () => {
    let guard: string | null = null;
    let reloads = 0;

    expect(
      recoverFromPreloadError({
        online: false,
        href: "https://pier.example/#/d/D-10",
        getGuard: () => guard,
        setGuard: (value) => {
          guard = value;
        },
        reload: () => {
          reloads += 1;
        },
      }),
    ).toBe(false);
    expect(reloads).toBe(0);

    expect(
      recoverFromPreloadError({
        online: true,
        handledInline: true,
        href: "https://pier.example/#/d/D-10",
        getGuard: () => guard,
        setGuard: (value) => {
          guard = value;
        },
        reload: () => {
          reloads += 1;
        },
      }),
    ).toBe(false);
    expect(reloads).toBe(0);
    expect(guard).toBeNull();

    expect(
      recoverFromPreloadError({
        online: true,
        href: "https://pier.example/#/d/D-10",
        getGuard: () => guard,
        setGuard: (value) => {
          guard = value;
        },
        reload: () => {
          reloads += 1;
        },
      }),
    ).toBe(true);
    expect(reloads).toBe(1);

    // A second failure on the same URL must not loop.
    expect(
      recoverFromPreloadError({
        online: true,
        href: "https://pier.example/#/d/D-10",
        getGuard: () => guard,
        setGuard: (value) => {
          guard = value;
        },
        reload: () => {
          reloads += 1;
        },
      }),
    ).toBe(false);
    expect(reloads).toBe(1);
  });
});
