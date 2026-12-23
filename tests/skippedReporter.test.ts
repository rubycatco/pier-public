import { afterEach, describe, expect, it, vi } from "vitest";
import type { TestModule } from "vitest/node";

import { SkippedReporter } from "./skippedReporter.ts";

const file = (project: string, skipped: number) =>
  ({ project: { name: project }, children: { allTests: () => Array.from({ length: skipped }, () => ({})) } }) as unknown as TestModule;

describe("the reporter of page tests left out without WebKit (T-1604)", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("says how many were not run, counting neither other tests nor files without one", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    await new SkippedReporter(async () => false).onTestRunEnd([file("webkit", 3), file("webkit", 2), file("webkit", 0), file("unit", 7)]);
    expect(warn.mock.calls).toEqual([["\nNot run: 5 page tests in 2 files, because WebKit is not installed: pnpm exec playwright install webkit"]]);
  });

  it("says nothing with WebKit, or when no page test was asked for", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    await new SkippedReporter(async () => true).onTestRunEnd([file("webkit", 3)]);
    await new SkippedReporter(async () => false).onTestRunEnd([file("unit", 7)]);
    expect(warn).not.toHaveBeenCalled();
  });
});
