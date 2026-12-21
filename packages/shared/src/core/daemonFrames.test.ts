import { expect, expectTypeOf, it } from "vitest";
import type { z } from "zod";

import type { DaemonFrame, ServerFrame } from "../protocol/index.ts";
import { daemonFrameSchema, serverFrameSchema } from "./index.ts";

// JSON has no readonly modifier. Compare every key and variant, including optional fields in nested objects.
type WireShape<T> = { readonly [K in keyof T]: WireShape<T[K]> };

it("validates exactly the fields declared in both directions of the daemon protocol", () => {
  expectTypeOf<WireShape<z.output<typeof daemonFrameSchema>>>().toEqualTypeOf<WireShape<DaemonFrame>>();
  expectTypeOf<WireShape<z.output<typeof serverFrameSchema>>>().toEqualTypeOf<WireShape<ServerFrame>>();
});

it("accepts a legacy ready frame and strips fields supplied by a newer peer", () => {
  const legacy = { type: "runner:ready", runner_version: "old", active_run_ids: [] };
  expect(daemonFrameSchema.parse({ ...legacy, future: 1 })).toEqual(legacy);
  const welcome = { type: "runner:welcome", live_run_ids: [] };
  expect(serverFrameSchema.parse({ ...welcome, future: 1 })).toEqual(welcome);
});

const machineFrameOk = (frame: object): boolean => daemonFrameSchema.safeParse({ type: "runner:machine", ...frame }).success;

it("takes a machine reading only when its numbers add up", () => {
  const memory = { total: 16, available: 7 };
  const disk = { path: "~/.pier", total: 100, used: 40, free: 55 };
  expect(machineFrameOk({ memory, disk })).toBe(true);
  expect(machineFrameOk({ memory: null, disk: null })).toBe(true);
  expect(machineFrameOk({ memory: { total: 16, available: 17 }, disk: null })).toBe(false);
  expect(machineFrameOk({ memory: { total: -1, available: 0 }, disk: null })).toBe(false);
  expect(machineFrameOk({ memory: null, disk: { ...disk, free: 61 } })).toBe(false);
  expect(machineFrameOk({ memory: null, disk: { ...disk, path: "" } })).toBe(false);
  expect(machineFrameOk({ memory: { total: 1.5, available: 1 }, disk: null })).toBe(false);
});

it("accepts device categories and keeps other readings from a newer daemon", () => {
  const frame = { type: "runner:machine", memory: { total: 16, available: 7 }, disk: { path: "~/.pier", total: 80, used: 35, free: 45 } };
  for (const device of ["mac_mini", "linux_cloud", null]) {
    expect(daemonFrameSchema.parse({ ...frame, device })).toEqual({ ...frame, device });
  }
  expect(daemonFrameSchema.parse({ ...frame, device: "future", extra: "ignored" })).toEqual(frame);
});
