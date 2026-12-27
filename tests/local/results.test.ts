import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import type { TestModule } from "vitest/node";

import { begin, compare, fileResult, original, outcome, readReport, reportPath, runResult, sameFiles, save, type Report } from "./results.ts";
import { projectTimeouts, queueTests } from "./plugin.ts";

it("leaves small selections and single-worker reruns out of the queue", () => {
  expect(queueTests(1, false)).toBe(false);
  expect(queueTests(5, false)).toBe(false);
  expect(queueTests(6, false)).toBe(true);
  expect(queueTests(61, true)).toBe(false);
});

it("restores each worker project's limits when the rerun has different defaults", () => {
  const unit = { testTimeout: 20_000, hookTimeout: 30_000 };
  const webkit = { testTimeout: 21_000, hookTimeout: 31_000 };
  const saved = projectTimeouts([{ name: "unit", config: unit }, { name: "webkit", config: webkit }]);
  const rerun = ["webkit", "unit"].map((name) => ({ name, config: { testTimeout: 5000, hookTimeout: 10_000, retry: 0 } }));
  expect(projectTimeouts(rerun, saved)).toEqual({ unit, webkit });
  expect(rerun.map(({ config }) => config)).toEqual([{ ...webkit, retry: 0 }, { ...unit, retry: 0 }]);
  expect(() => projectTimeouts(rerun, { unit })).toThrow(/projects changed/);
});

it("keeps the latest full run of each suite even when an older run finishes later", () => {
  const root = mkdtempSync(join(tmpdir(), "pier-history-"));
  try {
    const first = randomUUID();
    const second = randomUUID();
    const pg = randomUUID();
    expect(original(root, "test")).toBeUndefined();
    begin(root, "test", first);
    begin(root, "test:pg", pg);
    begin(root, "test", second);
    const report: Report = {
      suite: "test", started: "2026-12-25", version: null, endVersion: null, timeouts: { unit: { testTimeout: 5000, hookTimeout: 10000 } },
      waitMs: 10, load: [], occupied: [], total: 10, incomplete: false, files: [],
    };
    save(reportPath(root, first), report);
    expect(original(root, "test")).toBe(second);
    expect(() => readReport(root, second)).toThrow(/interrupted/);
    save(reportPath(root, second), report);
    save(reportPath(root, randomUUID()), { ...report, total: 2 });
    expect(readReport(root, original(root, "test")!)).toEqual(report);
    expect(original(root, "test:pg")).toBe(pg);
    expect(() => reportPath(root, "../elsewhere")).toThrow(/Invalid/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

it("requires the exact set of failed files and counts only unchanged reruns of known versions", () => {
  expect(sameFiles(["a", "b"], ["b", "a"])).toBe(true);
  expect(sameFiles(["a", "b"], ["a"])).toBe(false);
  expect(sameFiles(["a"], ["a", "other/a"])).toBe(false);
  const version = { commit: "current", changes: "first" };
  expect(compare(version, version)).toBe("unchanged");
  expect(compare(version, { ...version, changes: "later" })).toBe("changed");
  expect(compare(version, null)).toBe("unknown");
});

const fake = (message: string) => ({
  relativeModuleId: "a.test.ts", state: () => "failed", errors: () => [],
  children: {
    allTests: () => [{ fullName: "fails", result: () => ({ state: "failed", errors: [{ name: "AssertionError", message }] }) }],
    allSuites: () => [{ errors: () => [{ message: "Hook timed out in 10000ms." }] }],
  },
}) as unknown as TestModule;

it("reports timeouts separately, including hooks, without saving assertion contents", () => {
  const failed = fileResult(fake("private text"));
  expect(JSON.stringify(failed)).not.toContain("private text");
  expect(outcome(failed, failed)).toBe("assertion failed");
  expect(outcome(failed, fileResult(fake("Test timed out in 5000ms.")))).toBe("timeout only (inconclusive)");
  expect(outcome(failed, fileResult(fake("Timed out waiting for 2 chat messages")))).toBe("timeout only (inconclusive)");
  expect(outcome(failed, undefined)).toBe("not run");
  const green = { ...failed, state: "passed" as const, errors: [], cases: [{ name: "fails", state: "passed" as const, errors: [] }] };
  expect(outcome(failed, green)).toBe("passed");
  expect(outcome(failed, { ...green, cases: [{ name: "another", state: "passed", errors: [] }] })).toBe("not run");
  expect(outcome({ ...failed, cases: [...failed.cases, ...failed.cases] }, green)).toBe("not run");
});

it("reruns the file with an unhandled rejection even if its tests passed", () => {
  const module = {
    moduleId: "/root/a.test.ts", relativeModuleId: "a.test.ts", state: () => "passed", errors: () => [],
    children: {
      allTests: () => [{ fullName: "passes", result: () => ({ state: "passed" }) }],
      allSuites: () => [],
    },
  } as unknown as TestModule;
  const rejection = { VITEST_TEST_PATH: module.moduleId, message: "private text" };
  const before = runResult([module], [rejection], "passed", 1, false);
  expect(before.incomplete).toBe(false);
  expect(before.files).toMatchObject([{ file: "a.test.ts", state: "failed", errors: ["unhandled"] }]);
  expect(JSON.stringify(before)).not.toContain(rejection.message);
  const after = runResult([module], [], "passed", 1, true);
  expect(outcome(before.files[0]!, after.files[0])).toBe("passed");
  expect(runResult([module], [{ message: "unknown origin" }], "passed", 1, false).incomplete).toBe(true);
  expect(runResult([module], [], "interrupted", 1, false).incomplete).toBe(true);
  expect(runResult([module], [], "failed", 2, false).incomplete).toBe(true);
});
