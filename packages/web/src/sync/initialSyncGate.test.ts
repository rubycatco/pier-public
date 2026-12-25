import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { createInitialSyncGate, INITIAL_WS_WAIT_MS } from "./initialSyncGate.ts";

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
});

describe("initial sync gate (cold-start double-fetch avoidance)", () => {
  it("releases on first WS ready before the timeout without requesting a duplicate full refresh, then refreshes on reconnect", () => {
    const releases: boolean[] = [];
    const gate = createInitialSyncGate({ onRelease: () => releases.push(gate.released) });

    expect(gate.released).toBe(false);
    vi.advanceTimersByTime(120);
    expect(gate.released).toBe(false);

    // First ready beats the 500ms deadline: mount now with zero mount-to-subscribe gap, no duplicate refresh.
    expect(gate.onReady()).toBe(false);
    expect(gate.released).toBe(true);
    expect(releases).toEqual([true]);

    // Timer firing later is a no-op.
    vi.advanceTimersByTime(INITIAL_WS_WAIT_MS * 2);
    expect(releases).toEqual([true]);

    // Later reconnect ready MUST still trigger a full refresh, and never un-release the gate.
    gate.onLiveness("offline");
    expect(gate.released).toBe(true);
    expect(gate.onReady()).toBe(true);
    expect(gate.released).toBe(true);

    gate.dispose();
  });

  it("latches catch-up synchronously on timeout even when ready arrives 1ms later before React commits", () => {
    const onRelease = vi.fn();
    const gate = createInitialSyncGate({ onRelease });

    vi.advanceTimersByTime(INITIAL_WS_WAIT_MS - 1);
    expect(gate.released).toBe(false);
    expect(onRelease).not.toHaveBeenCalled();

    vi.advanceTimersByTime(1);
    expect(gate.released).toBe(true);
    expect(onRelease).toHaveBeenCalledTimes(1);

    // Even 1ms later (before React commits the Shell), the first ready must catch up the gap.
    vi.advanceTimersByTime(1);
    expect(gate.onReady()).toBe(true);
    expect(gate.released).toBe(true);

    // Subsequent reconnects also catch up, never unmounting.
    gate.onLiveness("offline");
    expect(gate.released).toBe(true);
    expect(gate.onReady()).toBe(true);

    gate.dispose();
  });

  it("releases immediately on offline before first ready and catches up when ready eventually arrives", () => {
    const onRelease = vi.fn();
    const gate = createInitialSyncGate({ onRelease });

    gate.onLiveness("offline");
    expect(gate.released).toBe(true);
    expect(onRelease).toHaveBeenCalledTimes(1);

    // Calling onLiveness("offline") again or hitting the timeout does not double-release.
    gate.onLiveness("offline");
    vi.advanceTimersByTime(INITIAL_WS_WAIT_MS);
    expect(onRelease).toHaveBeenCalledTimes(1);

    expect(gate.onReady()).toBe(true);
    gate.dispose();
  });

  it("starts released when initiallyReleased is true and always catches up on ready", () => {
    const onRelease = vi.fn();
    const gate = createInitialSyncGate({ initiallyReleased: true, onRelease });
    expect(gate.released).toBe(true);
    expect(gate.onReady()).toBe(true);
    expect(onRelease).not.toHaveBeenCalled();
    gate.dispose();
  });

  it("does not release after dispose", () => {
    const onRelease = vi.fn();
    const gate = createInitialSyncGate({ onRelease });
    gate.dispose();
    vi.advanceTimersByTime(INITIAL_WS_WAIT_MS * 2);
    expect(gate.released).toBe(false);
    expect(onRelease).not.toHaveBeenCalled();
  });
});
