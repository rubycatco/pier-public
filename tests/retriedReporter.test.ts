import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";
import type { TestCase } from "vitest/node";

import { RetriedReporter } from "./retriedReporter.ts";

const testCase = (name: string, state: "passed" | "failed", flaky: boolean) =>
  ({
    fullName: name,
    module: { relativeModuleId: "tests/webBoard.test.ts" },
    result: () => ({ state }),
    diagnostic: () => ({ flaky }),
  }) as unknown as TestCase;

describe("the reporter of WebKit tests that passed only when run again (T-1391)", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("names each on the check and in the job's summary, and nothing when none needed it", async () => {
    const directory = await mkdtemp(join(tmpdir(), "pier-retried-"));
    try {
      const summary = join(directory, "summary.md");
      const log = vi.spyOn(console, "log").mockImplementation(() => {});
      const reporter = new RetriedReporter(summary);
      reporter.onTestCaseResult(testCase("Board > keeps 100%\nof it", "passed", true));
      reporter.onTestCaseResult(testCase("Board > passed at once", "passed", false));
      reporter.onTestCaseResult(testCase("Board > failed twice", "failed", false));
      reporter.onTestRunEnd();
      expect(log.mock.calls).toEqual([["::warning title=Passed only when run again::tests/webBoard.test.ts > Board > keeps 100%25%0Aof it"]]);
      expect(await readFile(summary, "utf8")).toBe("### Passed only when run again\n\n- tests/webBoard.test.ts > Board > keeps 100%\nof it\n");

      log.mockClear();
      const quiet = new RetriedReporter(join(directory, "none.md"));
      quiet.onTestCaseResult(testCase("Board > passed at once", "passed", false));
      quiet.onTestRunEnd();
      expect(log).not.toHaveBeenCalled();
      await expect(readFile(join(directory, "none.md"), "utf8")).rejects.toThrow();
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });
});
