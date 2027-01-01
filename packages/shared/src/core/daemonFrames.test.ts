import { expect, expectTypeOf, it } from "vitest";
import type { z } from "zod";

import { isLoginUrl, type DaemonFrame, type ServerFrame } from "../protocol/index.ts";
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

it("takes the names of a computer's repositories, of a bounded number and length", () => {
  const frame = { type: "runner:machine", memory: null, disk: null };
  for (const repositories of [[], ["webapp", "pier"]]) expect(daemonFrameSchema.parse({ ...frame, repositories })).toEqual({ ...frame, repositories });
  for (const repositories of [[""], ["n".repeat(101)], Array.from({ length: 101 }, (_, n) => `r${n}`)]) expect(machineFrameOk({ memory: null, disk: null, repositories })).toBe(false);
});

it("takes a sign-in's report with a link and a code of a bounded length, and how it ended without them (T-2265)", () => {
  const frame = { type: "runtime:login", login_id: "L1", runtime: "codex" };
  const waiting = { ...frame, status: "waiting", verification_url: "https://auth.openai.com/codex/device", user_code: "WXYZ-12345", expires_in_ms: 900_000 };
  expect(daemonFrameSchema.parse(waiting)).toEqual(waiting);
  expect(daemonFrameSchema.parse({ ...frame, status: "unknown" })).toEqual({ ...frame, status: "unknown" });
  for (const wrong of [{ status: "done" }, { user_code: "" }, { user_code: "W".repeat(51) }, { verification_url: `https://auth.openai.com/${"x".repeat(500)}` }, { expires_in_ms: -1 }]) {
    expect(daemonFrameSchema.safeParse({ ...waiting, ...wrong }).success).toBe(false);
  }
});

it("knows a vendor's sign-in page by its origin, whatever the link looks like (T-2265)", () => {
  const page = "https://auth.openai.com/codex/device?user_code=WXYZ-12345";
  expect(isLoginUrl("codex", page)).toBe(true);
  for (const url of ["http://auth.openai.com/codex/device", "https://auth.openai.com:8443/codex/device", "https://auth.openai.com.example.net/", page.replace("//", "//ada@"), "https://openai.com/", "javascript:alert(1)", "auth.openai.com", ""]) {
    expect(isLoginUrl("codex", url), url).toBe(false);
  }
  expect(isLoginUrl("grok", "https://accounts.x.ai/oauth2/device?user_code=WXYZ-1234")).toBe(true);
  expect(isLoginUrl("grok", page)).toBe(false);
  expect(isLoginUrl("claude", "https://auth.openai.com/")).toBe(false);
  expect(isLoginUrl("constructor", "https://auth.openai.com/")).toBe(false);
});

it("takes the Claude accounts as reported, and an odd one costs the accounts alone, not what the runtimes offer (T-2321)", () => {
  const frame = { type: "runner:models", runtimes: { claude: { status: "ok", models: [{ id: "opus" }] } } };
  const accounts = [{ name: "team-1", who: "a1", catalog: frame.runtimes.claude }, { name: "team-2", problem: "signed_out" }];
  const claude_accounts = { directory: "/home/ada/.pier/runtimes/claude", accounts };
  expect(daemonFrameSchema.parse({ ...frame, claude_accounts })).toEqual({ ...frame, claude_accounts });
  for (const name of ["", "../team", "team/1", "Team", "a".repeat(41)]) {
    expect(daemonFrameSchema.parse({ ...frame, claude_accounts: { ...claude_accounts, accounts: [{ name, who: "a1" }] } })).toEqual(frame);
  }
});
