import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { loginThrottle } from "./loginThrottle.ts";

const right = () => Promise.resolve(true);
const wrong = () => Promise.resolve(false);

describe("the sign-in limits", () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] });
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("count a known browser apart: others' failures for the handle do not refuse it, nor do its own refuse others", async () => {
    const throttle = loginThrottle();
    for (let k = 0; k < 5; k += 1) await throttle.attempt("ada", wrong);
    expect(await throttle.attempt("ada", right)).toBe(900);

    for (let k = 0; k < 5; k += 1) expect(await throttle.attempt("ada", wrong, "b1")).toBeUndefined();
    expect(await throttle.attempt("ada", right, "b1")).toBe(900);
    expect(await throttle.attempt("ada", right, "b2")).toBeUndefined();
    expect(await throttle.attempt("bob", right)).toBeUndefined();
    // A browser's id typed as a handle is a handle.
    expect(await throttle.attempt("b1", right)).toBeUndefined();

    vi.setSystemTime(Date.now() + 15 * 60_000);
    expect(await throttle.attempt("ada", right, "b1")).toBeUndefined();
  });

  it("give nobody else a guess more when a known browser signs in", async () => {
    const throttle = loginThrottle();
    for (let k = 0; k < 4; k += 1) await throttle.attempt("ada", wrong);
    await throttle.attempt("ada", wrong, "b1");
    await throttle.attempt("ada", right, "b1");
    // Its own count is clear again, and the handle's is as it was.
    for (let k = 0; k < 5; k += 1) expect(await throttle.attempt("ada", wrong, "b1")).toBeUndefined();
    expect(await throttle.attempt("ada", wrong)).toBeUndefined();
    expect(await throttle.attempt("ada", wrong)).toBe(900);
  });

  it("do not refuse a known browser once 50 have failed over all handles, and count its failures among them", async () => {
    const throttle = loginThrottle();
    for (let k = 0; k < 49; k += 1) await throttle.attempt(`nobody${k}`, wrong);
    expect(await throttle.attempt("ada", wrong, "b1")).toBeUndefined();

    expect(await throttle.attempt("somebody-new", right)).toBe(900);
    expect(await throttle.attempt("ada", right, "b1")).toBeUndefined();
  });

  it("check at most 4 at once, a known browser's included", async () => {
    const throttle = loginThrottle();
    const held = Promise.withResolvers<boolean>();
    const checking = Array.from({ length: 4 }, (_, k) => throttle.attempt(`nobody${k}`, () => held.promise));
    expect(await throttle.attempt("ada", right, "b1")).toBe(1);
    held.resolve(false);
    await Promise.all(checking);
    expect(await throttle.attempt("ada", right, "b1")).toBeUndefined();
  });
});
