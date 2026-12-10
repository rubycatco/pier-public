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
