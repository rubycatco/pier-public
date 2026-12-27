import { afterEach, describe, expect, it, vi } from "vitest";

import { ApiError } from "../api/client.ts";
import { createConnectivityController, installForegroundResume } from "./connectivity.ts";

afterEach(() => {
  vi.useRealTimers();
});

const alice = {
  id: "actor-alice",
  handle: "alice",
  kind: "human",
  role: "owner",
} as const;

const bob = {
  id: "actor-bob",
  handle: "bob",
  kind: "human",
  role: "member",
} as const;

/** A page drawn from what the browser kept, and what it made of the server's first answer. */
const startUnconfirmed = (fetchMe: () => Promise<typeof alice>) => {
  const verified: string[] = [];
  const controller = createConnectivityController({
    expectedActorId: alice.id, unconfirmed: true, retryBaseMs: 10, fetchMe,
    onVerified: (who) => verified.push(who.id), onActorChanged: () => verified.push("someone else"), onUnauthenticated: () => verified.push("refused"),
  });
  return { controller, verified };
};

describe("connectivity guard and post-outage /api/me actor verification", () => {
  it("disables sending across offline retry cycles without flickering, and re-enables only after /api/me confirms the same actor.id", async () => {
    let resolveMe: ((who: typeof alice) => void) | undefined;
    const verified: string[] = [];

    const controller = createConnectivityController({
      expectedActorId: alice.id,
      initialBrowserOnline: true,
      fetchMe: () =>
        new Promise<typeof alice>((resolve) => {
          resolveMe = resolve;
        }),
      onVerified: (who) => verified.push(who.id),
      onActorChanged: () => {
        throw new Error("unexpected actor change");
      },
      onUnauthenticated: () => {
        throw new Error("unexpected unauthenticated");
      },
    });

    expect(controller.getSnapshot()).toEqual({ offline: false, canSend: true });

    // Socket drops: sending is blocked and stays blocked even while retry enters `connecting`.
    controller.setLiveness("offline");
    expect(controller.getSnapshot()).toEqual({ offline: true, canSend: false });
    controller.setLiveness("connecting");
    expect(controller.getSnapshot()).toEqual({ offline: true, canSend: false });

    // WS `ready` arrives (`live`), triggering `/api/me`, but Send remains disabled until `/api/me` resolves.
    controller.setLiveness("live");
    expect(controller.getSnapshot()).toEqual({ offline: true, canSend: false });
    expect(resolveMe).toBeDefined();

    resolveMe!(alice);
    await Promise.resolve();
    expect(controller.getSnapshot()).toEqual({ offline: false, canSend: true });
    expect(verified).toEqual([alice.id]);
  });

  it("detects an account switch or session revocation on reconnect before re-enabling sends", async () => {
    let switchedTo: string | undefined;
    let unauthed = 0;
    let nextResult: () => Promise<typeof alice | typeof bob> = async () => bob;

    const first = createConnectivityController({
      expectedActorId: alice.id,
      initialBrowserOnline: true,
      fetchMe: () => nextResult(),
      onActorChanged: (who) => {
        switchedTo = who.id;
      },
      onUnauthenticated: () => {
        unauthed += 1;
      },
    });

    first.setBrowserOnline(false);
    expect(first.getSnapshot().canSend).toBe(false);

    // Reconnects, but session now belongs to Bob: never enables Send under Alice's workspace.
    first.setBrowserOnline(true);
    await Promise.resolve();
    expect(first.getSnapshot().canSend).toBe(false);
    expect(switchedTo).toBe(bob.id);
    expect(unauthed).toBe(0);

    // Revoked session on reconnect triggers onUnauthenticated immediately.
    nextResult = async () => {
      throw new ApiError(401, "UNAUTHENTICATED", "Signed out");
    };
    const second = createConnectivityController({
      expectedActorId: alice.id,
      initialBrowserOnline: false,
      fetchMe: () => nextResult(),
      onActorChanged: () => undefined,
      onUnauthenticated: () => {
        unauthed += 1;
      },
    });
    second.setBrowserOnline(true);
    await Promise.resolve();
    expect(second.getSnapshot().canSend).toBe(false);
    expect(unauthed).toBe(1);
  });

  it("retries transient /api/me verification failures while the socket stays live, keeping writes blocked until verification succeeds", async () => {
    let attempts = 0;
    const verified: string[] = [];

    const controller = createConnectivityController({
      expectedActorId: alice.id,
      initialBrowserOnline: true,
      retryBaseMs: 15,
      retryMaxMs: 60,
      fetchMe: async () => {
        attempts += 1;
        if (attempts < 3) {
          throw new ApiError(503, "INTERNAL", "Upstream temporarily unavailable");
        }
        return alice;
      },
      onVerified: (who) => verified.push(who.id),
      onActorChanged: () => {
        throw new Error("unexpected actor change");
      },
      onUnauthenticated: () => {
        throw new Error("unexpected unauthenticated");
      },
    });

    controller.setLiveness("offline");
    expect(controller.getSnapshot()).toEqual({ offline: true, canSend: false });

    // WebSocket reconnects and stays `live` (emitting no further `ready` frames), while the first two `/api/me` calls fail transiently.
    controller.setLiveness("live");
    await Promise.resolve();
    expect(attempts).toBe(1);
    expect(controller.getSnapshot()).toEqual({ offline: true, canSend: false });

    await expect.poll(() => controller.getSnapshot(), { timeout: 1_000 }).toEqual({ offline: false, canSend: true });
    expect(attempts).toBe(3);
    expect(verified).toEqual([alice.id]);
    controller.dispose();
  });

  it("verifies immediately when a request marks the server unreachable while the socket stays live, without starting a second check in flight", async () => {
    let attempts = 0;
    let resolveMe: ((who: typeof alice) => void) | undefined;
    const verified: string[] = [];

    const controller = createConnectivityController({
      expectedActorId: alice.id,
      initialBrowserOnline: true,
      fetchMe: () => {
        attempts += 1;
        return new Promise<typeof alice>((resolve) => {
          resolveMe = resolve;
        });
      },
      onVerified: (who) => verified.push(who.id),
      onActorChanged: () => {
        throw new Error("unexpected actor change");
      },
      onUnauthenticated: () => {
        throw new Error("unexpected unauthenticated");
      },
    });

    expect(controller.getSnapshot()).toEqual({ offline: false, canSend: true });

    controller.markServerUnreachable();
    expect(controller.getSnapshot()).toEqual({ offline: true, canSend: false });
    expect(attempts).toBe(1);

    // Calling markServerUnreachable again while `/api/me` is already in flight must not spawn a parallel verification.
    controller.markServerUnreachable();
    expect(controller.getSnapshot()).toEqual({ offline: true, canSend: false });
    expect(attempts).toBe(1);

    resolveMe!(alice);
    await Promise.resolve();
    expect(controller.getSnapshot()).toEqual({ offline: false, canSend: true });
    expect(verified).toEqual([alice.id]);
    controller.dispose();
  });

  it("backs off exponentially when verification after markServerUnreachable fails, without resetting or duplicating timers", async () => {
    vi.useFakeTimers();
    let attempts = 0;
    const verified: string[] = [];

    const controller = createConnectivityController({
      expectedActorId: alice.id,
      initialBrowserOnline: true,
      retryBaseMs: 100,
      retryMaxMs: 500,
      fetchMe: async () => {
        attempts += 1;
        if (attempts < 3) {
          throw new ApiError(0, "SERVER_UNREACHABLE", "The Pier server cannot be reached.");
        }
        return alice;
      },
      onVerified: (who) => verified.push(who.id),
      onActorChanged: () => {
        throw new Error("unexpected actor change");
      },
      onUnauthenticated: () => {
        throw new Error("unexpected unauthenticated");
      },
    });

    controller.markServerUnreachable();
    expect(controller.getSnapshot()).toEqual({ offline: true, canSend: false });
    expect(attempts).toBe(1);

    await vi.advanceTimersByTimeAsync(0);
    expect(controller.getSnapshot()).toEqual({ offline: true, canSend: false });
    expect(vi.getTimerCount()).toBe(1);

    // Another failure reported during backoff keeps the scheduled timer rather than duplicating or resetting it.
    await vi.advanceTimersByTimeAsync(50);
    controller.markServerUnreachable();
    expect(attempts).toBe(1);
    expect(vi.getTimerCount()).toBe(1);

    // First retry fires at 100ms total (50ms remaining), fails again, and schedules the second retry at 200ms.
    await vi.advanceTimersByTimeAsync(49);
    expect(attempts).toBe(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(attempts).toBe(2);
    expect(controller.getSnapshot()).toEqual({ offline: true, canSend: false });
    expect(vi.getTimerCount()).toBe(1);

    await vi.advanceTimersByTimeAsync(199);
    expect(attempts).toBe(2);
    await vi.advanceTimersByTimeAsync(1);
    expect(attempts).toBe(3);
    expect(controller.getSnapshot()).toEqual({ offline: false, canSend: true });
    expect(verified).toEqual([alice.id]);
    expect(vi.getTimerCount()).toBe(0);
    controller.dispose();
  });

  it("coalesces simultaneous visibilitychange, pageshow, and online resume events and verifies immediately out of backoff", async () => {
    vi.useFakeTimers();
    const winListeners = new Map<string, Set<() => void>>();
    const docListeners = new Map<string, Set<() => void>>();
    const mockWin = {
      addEventListener(type: "online" | "pageshow", fn: () => void) {
        const set = winListeners.get(type) ?? new Set();
        set.add(fn);
        winListeners.set(type, set);
      },
      removeEventListener(type: "online" | "pageshow", fn: () => void) {
        winListeners.get(type)?.delete(fn);
      },
    };
    const mockDoc = {
      visibilityState: "hidden",
      addEventListener(type: "visibilitychange", fn: () => void) {
        const set = docListeners.get(type) ?? new Set();
        set.add(fn);
        docListeners.set(type, set);
      },
      removeEventListener(type: "visibilitychange", fn: () => void) {
        docListeners.get(type)?.delete(fn);
      },
    };

    let attempts = 0;
    let resumeCalls = 0;
    const verified: string[] = [];
    const controller = createConnectivityController({
      expectedActorId: alice.id,
      initialBrowserOnline: true,
      retryBaseMs: 5_000,
      retryMaxMs: 15_000,
      fetchMe: async () => {
        attempts += 1;
        if (attempts === 1) throw new ApiError(503, "INTERNAL", "Temporarily unavailable");
        return alice;
      },
      onVerified: (who) => verified.push(who.id),
      onActorChanged: () => {
        throw new Error("unexpected actor change");
      },
      onUnauthenticated: () => {
        throw new Error("unexpected unauthenticated");
      },
    });

    const stop = installForegroundResume(
      () => {
        resumeCalls += 1;
        void controller.verifyNow();
      },
      mockWin,
      mockDoc,
    );

    // Enter /api/me 5s backoff after a transient failure.
    controller.markServerUnreachable();
    await vi.advanceTimersByTimeAsync(0);
    expect(attempts).toBe(1);
    expect(controller.getSnapshot()).toEqual({ offline: true, canSend: false });

    // Background `online` while hidden does not trigger foreground resume.
    for (const fn of winListeners.get("online") ?? []) fn();
    expect(resumeCalls).toBe(0);

    // Returning to foreground fires visible + pageshow + online together: coalesced into one immediate verifyNow().
    mockDoc.visibilityState = "visible";
    for (const fn of docListeners.get("visibilitychange") ?? []) fn();
    for (const fn of winListeners.get("pageshow") ?? []) fn();
    for (const fn of winListeners.get("online") ?? []) fn();
    await vi.advanceTimersByTimeAsync(0);

    expect(resumeCalls).toBe(1);
    expect(attempts).toBe(2);
    expect(controller.getSnapshot()).toEqual({ offline: false, canSend: true });
    expect(verified).toEqual([alice.id]);

    stop();
    expect(winListeners.get("pageshow")?.size ?? 0).toBe(0);
    expect(winListeners.get("online")?.size ?? 0).toBe(0);
    expect(docListeners.get("visibilitychange")?.size ?? 0).toBe(0);
    controller.dispose();
  });

  describe("on a page drawn before the server said who is signed in (T-2117)", () => {
    it("sends nothing, and does not call the server gone, until it has answered", async () => {
      const answer = Promise.withResolvers<typeof alice>();
      const { controller, verified } = startUnconfirmed(() => answer.promise);
      expect(controller.getSnapshot()).toEqual({ offline: false, canSend: false });
      const asked = controller.verifyNow();
      expect(controller.getSnapshot()).toEqual({ offline: false, canSend: false });
      answer.resolve(alice);
      await asked;
      expect(controller.getSnapshot()).toEqual({ offline: false, canSend: true });
      expect(verified).toEqual([alice.id]);
    });

    it("is offline when the first question fails, and asks again", async () => {
      vi.useFakeTimers();
      let tries = 0;
      const { controller, verified } = startUnconfirmed(() => ((tries += 1) === 1 ? Promise.reject(new ApiError(0, "SERVER_UNREACHABLE", "gone")) : Promise.resolve(alice)));
      await controller.verifyNow();
      expect(controller.getSnapshot()).toEqual({ offline: true, canSend: false });
      await vi.advanceTimersByTimeAsync(20);
      expect(controller.getSnapshot()).toEqual({ offline: false, canSend: true });
      expect(verified).toEqual([alice.id]);
      controller.dispose();
    });

    it("ends when the sign-in is refused", async () => {
      const { controller, verified } = startUnconfirmed(() => Promise.reject(new ApiError(401, "UNAUTHENTICATED", "no")));
      await controller.verifyNow();
      expect(verified).toEqual(["refused"]);
      expect(controller.getSnapshot().canSend).toBe(false);
    });
  });
});
