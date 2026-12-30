import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";
import type { TestModule } from "vitest/node";

import { askForReason, fileAt, reasonsSince, sizeBase } from "./targetBranch.ts";
import baselines from "./timeBaseline.json" with { type: "json" };
import { judge, raised, renewed, TEST_TIME, TimeBudgetReporter, type Baseline, type Timings } from "./timeBudget.ts";

const BASELINE: Baseline = { cap: 110, files: { "a.test.ts": [4, 40], "b.test.ts": [6, 60] } };

describe("what the tests take on an ordinary day (T-1603)", () => {
  it("is the same on a slow machine, and grows with a new or longer file", () => {
    expect(judge({ "a.test.ts": [4, 40], "b.test.ts": [6, 60] }, BASELINE)).toEqual({ slowness: 1, seconds: 100, grown: [] });
    expect(judge({ "a.test.ts": [4, 80], "b.test.ts": [6, 120] }, BASELINE)).toEqual({ slowness: 2, seconds: 100, grown: [] });
    expect(judge({ "a.test.ts": [4, 80], "b.test.ts": [6, 120], "new.test.ts": [1, 30] }, BASELINE)).toEqual({
      slowness: 2,
      seconds: 115,
      grown: [["new.test.ts", 15]],
    });
    // More tests in a file: it says nothing of the machine, and counts as grown.
    expect(judge({ "a.test.ts": [4, 80], "b.test.ts": [9, 180] }, BASELINE)).toEqual({ slowness: 2, seconds: 130, grown: [["b.test.ts", 30]] });
  });

  it("does not take a file the change made slower for a slow machine", () => {
    const slower: Timings = { "a.test.ts": [4, 400], "b.test.ts": [6, 60] };
    expect(judge(slower, BASELINE, new Set(["a.test.ts"]))).toEqual({ slowness: 1, seconds: 460, grown: [["a.test.ts", 360]] });
    expect(judge(slower, BASELINE, new Set(["a.test.ts", "b.test.ts"]))).toBeUndefined();
  });

  it("is not stretched by a machine faster than usual, and is unknown without a file to compare", () => {
    expect(judge({ "a.test.ts": [4, 20], "b.test.ts": [6, 30], "new.test.ts": [1, 30] }, BASELINE)).toMatchObject({ slowness: 1, seconds: 80 });
    expect(judge({ "a.test.ts": [5, 40], "new.test.ts": [1, 30] }, BASELINE)).toBeUndefined();
  });

  it("makes a new baseline on the scale of the old one, without the small files", () => {
    expect(renewed({ "b.test.ts": [6, 120], "a.test.ts": [5, 90.06], "small.test.ts": [9, 1.8] }, 2)).toEqual({ "a.test.ts": [5, 45], "b.test.ts": [6, 60] });
  });

  it("counts a file as grown only beyond what it strays by from run to run", () => {
    expect(judge({ "a.test.ts": [5, 49], "b.test.ts": [6, 60] }, BASELINE)?.grown).toEqual([]);
    expect(judge({ "a.test.ts": [5, 50], "b.test.ts": [6, 60], "new.test.ts": [1, 0.9] }, BASELINE)?.grown).toEqual([["a.test.ts", 10]]);
  });
});

describe("letting the tests take longer (T-1603)", () => {
  it("is seen in a higher cap and in files that take longer together, not in a lower one", () => {
    const longer: Baseline = { cap: 110, files: { ...BASELINE.files, "new.test.ts": [1, 5] } };
    expect(raised({ unit: BASELINE, webkit: BASELINE }, { unit: { ...BASELINE, cap: 120 }, webkit: longer })).toEqual([
      "unit: cap 110 to 120 s",
      "webkit: files 100 to 105 s",
    ]);
    expect(raised({ unit: longer }, { unit: { ...BASELINE, cap: 100 }, postgres: BASELINE })).toEqual([]);
  });

  const base = sizeBase();
  it.runIf(base)("takes a reason in a commit message", () => {
    const higher = raised(JSON.parse(fileAt(base!, "tests/timeBaseline.json") ?? "{}") as Record<string, Baseline>, baselines as unknown as Record<string, Baseline>);
    expect(reasonsSince(base!).has(TEST_TIME) ? [] : higher, `Leave tests/timeBaseline.json as it was, ${askForReason(TEST_TIME)}.`).toEqual([]);
  });
});

const moduleOf = (project: string) => ([path, [tests, seconds]]: [string, Timings[string]]) =>
  ({
    relativeModuleId: path,
    project: { name: project },
    children: { allTests: () => Array.from({ length: tests }, () => ({})) },
    diagnostic: () => ({ duration: seconds * 1000 }),
  }) as unknown as TestModule;
const modules = (timings: Timings, project = "") => Object.entries(timings).map(moduleOf(project));

describe("the reporter that caps the time of the tests in CI (T-1603)", () => {
  const exitCode = process.exitCode;
  afterEach(() => {
    process.exitCode = exitCode;
    vi.restoreAllMocks();
  });

  /** What it printed, and whether it failed the run, for a change of these files. */
  async function report(timings: Timings, changed: readonly string[], reason: "passed" | "failed" = "passed") {
    const directory = await mkdtemp(join(tmpdir(), "pier-time-"));
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    process.exitCode = undefined;
    try {
      const summaryFile = join(directory, "summary.md");
      const reporter = new TimeBudgetReporter({ name: "postgres", changed: () => new Set(changed), baselines: { postgres: BASELINE }, summaryFile });
      reporter.onTestRunEnd(modules(timings), [], reason);
      const failed = process.exitCode === 1;
      return { failed, lines: log.mock.calls.map(([line]) => String(line)), summary: await readFile(summaryFile, "utf8").catch(() => "") };
    } finally {
      log.mockRestore();
      process.exitCode = exitCode;
      await rm(directory, { recursive: true, force: true });
    }
  }

  const LONGER: Timings = { "a.test.ts": [4, 80], "b.test.ts": [6, 120], "new.test.ts": [1, 30] };

  it("fails a change over the cap whose own test files add to it, and names them", async () => {
    const { failed, lines, summary } = await report(LONGER, ["new.test.ts", "README.md"]);
    expect(failed).toBe(true);
    expect(summary).toBe("The postgres tests take 115 s of 110 s together on an ordinary day; this machine took 2.00 times as long.\n\n");
    expect(lines).toContain("The postgres files took 230.000 s before adjustment. The matching cap with 60 s of room is 175 s.");
    expect(lines.at(-1)).toMatch(
      /^::error title=The tests take too long::The postgres tests take 115 s together on an ordinary day, over their cap of 110 s\. Test files of this change take more than in the baseline: new\.test\.ts \+15 s\. Make them faster, or raise "cap" in tests\/timeBaseline\.json to 175 s, /,
    );
    expect(lines).toContain('{"a.test.ts":[4,40],\n"b.test.ts":[6,60],\n"new.test.ts":[1,15]}');
  });

  it("only warns a change that adds nothing, main included, and passes a run within the cap or with failures of its own", async () => {
    for (const changed of [[], ["a.test.ts", "README.md"]]) {
      const other = await report(LONGER, changed);
      expect([other.failed, other.lines.at(-1)]).toEqual([
        false,
        "::warning title=The tests take too long::The postgres tests take 115 s together on an ordinary day, over their cap of 110 s. No test file of this change adds to it. More than in the baseline: new.test.ts +15 s.",
      ]);
    }
    expect((await report({ "a.test.ts": [4, 400], "b.test.ts": [6, 60] }, ["a.test.ts"])).failed).toBe(true);
    const within = await report({ "a.test.ts": [4, 80], "b.test.ts": [6, 120] }, ["a.test.ts"]);
    expect([within.failed, within.lines.at(-1)]).toEqual([false, "::endgroup::"]);
    expect(await report(LONGER, ["new.test.ts"], "failed")).toEqual({ failed: false, lines: [], summary: "" });
  });
});
