import { describe, expect, it } from "vitest";

import { createRetryableLoader, describeLazyLoadFailure, hasActiveRetryableLoad } from "./lazyChunk.ts";

describe("retryable lazy chunk loader", () => {
  it("retries cleanly after a transient import failure and caches the module once resolved", async () => {
    let calls = 0;
    const loader = createRetryableLoader(async () => {
      calls += 1;
      if (calls === 1) throw new TypeError("Failed to fetch dynamically imported module");
      return { name: "Board" };
    });

    expect(loader.getLoaded()).toBeUndefined();
    expect(hasActiveRetryableLoad()).toBe(false);
    await expect(loader.load()).rejects.toThrow("Failed to fetch");
    expect(loader.getLoaded()).toBeUndefined();
    expect(hasActiveRetryableLoad()).toBe(false);

    const loaded = await loader.load();
    expect(loaded).toEqual({ name: "Board" });
    expect(loader.getLoaded()).toEqual({ name: "Board" });
    expect(hasActiveRetryableLoad()).toBe(false);
    expect(calls).toBe(2);

    // Subsequent calls reuse the cached resolution without re-invoking the importer.
    await expect(loader.load()).resolves.toEqual({ name: "Board" });
    expect(calls).toBe(2);
  });

  it("shares one in-flight promise among concurrent callers and tracks active loads across overlapping attempts", async () => {
    let calls = 0;
    let releaseFirst: ((value: string) => void) | undefined;
    let rejectSecond: ((reason?: unknown) => void) | undefined;
    const firstLoader = createRetryableLoader(
      () =>
        new Promise<string>((resolve) => {
          calls += 1;
          releaseFirst = resolve;
        }),
    );
    const secondLoader = createRetryableLoader(
      () =>
        new Promise<string>((_resolve, reject) => {
          rejectSecond = reject;
        }),
    );

    expect(hasActiveRetryableLoad()).toBe(false);
    const first = firstLoader.load();
    const joined = firstLoader.load();
    const second = secondLoader.load();
    expect(calls).toBe(1);
    expect(hasActiveRetryableLoad()).toBe(true);

    releaseFirst?.("ready");
    expect(await Promise.all([first, joined])).toEqual(["ready", "ready"]);
    // Still active until the overlapping second loader settles.
    expect(hasActiveRetryableLoad()).toBe(true);

    rejectSecond?.(new Error("transient network error"));
    await expect(second).rejects.toThrow("transient network error");
    expect(hasActiveRetryableLoad()).toBe(false);

    // Synchronous throws must also clear the active counter cleanly.
    const syncThrowing = createRetryableLoader(() => {
      throw new Error("sync failure");
    });
    await expect(syncThrowing.load()).rejects.toThrow("sync failure");
    expect(hasActiveRetryableLoad()).toBe(false);
  });

  it("tailors failure copy for offline versus online load failures", () => {
    const offlineCopy = describeLazyLoadFailure("this page", false);
    expect(offlineCopy.title).toContain("offline");
    expect(offlineCopy.detail).toContain("Reconnect");

    const onlineCopy = describeLazyLoadFailure("channel details", true);
    expect(onlineCopy.title).toContain("channel details");
    expect(onlineCopy.detail).toContain("reload");
  });
});
