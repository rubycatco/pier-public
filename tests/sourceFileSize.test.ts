/**
 * Guard against non-test source files crossing 800 lines, or growing on once they have (T-225).
 *
 * A file is compared with itself on the branch the change goes onto, so there is no list of caps for every pull
 * request to edit (T-1603). When a file is over its limit, split it, or say why it has to grow in a commit message:
 *
 *   Size-Grows: packages/daemon/src/daemon.ts: passes `run:steer` on; the work lives in runs/steer.ts.
 */

import { globSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

import { askForReason, fileAt, reasonsIn, reasonsSince, sizeBase } from "./targetBranch.ts";

const root = fileURLToPath(new URL("..", import.meta.url));

const MAX_SOURCE_LINES = 800;
/** How much a file over the limit may grow in one change without a reason: enough to wire in what lives elsewhere. */
const WIRING_LINES = 10;

interface MeasuredSourceFile {
  readonly path: string;
  readonly lines: number;
  /** Its length where the change goes onto; undefined when it is not there. */
  readonly before: number | undefined;
}

const isTestSourcePath = (path: string): boolean => path.endsWith(".test.ts") || path.endsWith(".test.tsx");

function countLines(source: string): number {
  if (source === "") return 0;
  return source.replace(/\r\n/g, "\n").replace(/\n$/, "").split("\n").length;
}

function findSourceFileSizeViolations(files: readonly MeasuredSourceFile[], reasons: ReadonlyMap<string, string> = new Map()): string[] {
  return files.flatMap(({ path, lines, before }) => {
    if (isTestSourcePath(path) || reasons.has(path)) return [];
    if (before === undefined || before <= MAX_SOURCE_LINES) {
      return lines <= MAX_SOURCE_LINES ? [] : [`${path}: ${lines} lines exceeds the ${MAX_SOURCE_LINES}-line limit. Split the file, ${askForReason(path)}.`];
    }
    return lines <= before + WIRING_LINES
      ? []
      : [`${path}: grew from ${before} to ${lines} lines, and a file over ${MAX_SOURCE_LINES} may grow by ${WIRING_LINES} in one change. Move code out of it, ${askForReason(path)}.`];
  });
}

function linesAt(commit: string, path: string): number | undefined {
  const source = fileAt(commit, path);
  return source === undefined ? undefined : countLines(source);
}

const base = sizeBase();

describe("source file size guard", () => {
  it.runIf(process.env.GITHUB_EVENT_NAME === "pull_request")("finds the target branch to compare with in CI", () => {
    expect(base, "Fetch the target branch's history (actions/checkout with fetch-depth: 0).").toBeDefined();
  });

  it.runIf(base)("keeps non-test source files within 800 lines, and longer ones from growing", () => {
    const paths = globSync(["packages/*/src/**/*.{ts,tsx}"], { cwd: root })
      .map((path) => path.replaceAll("\\", "/"))
      .filter((path) => !isTestSourcePath(path))
      .toSorted();
    expect(paths.length).toBeGreaterThan(0);

    const long = paths
      .map((path) => ({ path, lines: countLines(readFileSync(join(root, path), "utf8")) }))
      .filter(({ lines }) => lines > MAX_SOURCE_LINES)
      .map((file) => ({ ...file, before: linesAt(base!, file.path) }));

    expect(findSourceFileSizeViolations(long, reasonsSince(base!))).toEqual([]);
  });

  it("reports a file that crosses the limit and one over it that grows by more than wiring", () => {
    const violations = findSourceFileSizeViolations([
      { path: "packages/web/src/alpha.ts", lines: 800, before: 700 },
      { path: "packages/web/src/beta.ts", lines: 801, before: 799 },
      { path: "packages/web/src/new.ts", lines: 801, before: undefined },
      { path: "packages/server/src/gamma.ts", lines: 960, before: 950 },
      { path: "packages/server/src/delta.ts", lines: 961, before: 950 },
      { path: "packages/server/src/shrunk.ts", lines: 900, before: 950 },
      { path: "packages/server/src/delta.test.ts", lines: 1500, before: 1000 },
    ]);

    expect(violations).toEqual([
      'packages/web/src/beta.ts: 801 lines exceeds the 800-line limit. Split the file, or say why it has to grow on a line of a commit message in this change: "Size-Grows: packages/web/src/beta.ts: <why>".',
      'packages/web/src/new.ts: 801 lines exceeds the 800-line limit. Split the file, or say why it has to grow on a line of a commit message in this change: "Size-Grows: packages/web/src/new.ts: <why>".',
      'packages/server/src/delta.ts: grew from 950 to 961 lines, and a file over 800 may grow by 10 in one change. Move code out of it, or say why it has to grow on a line of a commit message in this change: "Size-Grows: packages/server/src/delta.ts: <why>".',
    ]);
  });

  it("lets a file grow for a reason a commit message gives, and only that file", () => {
    const reasons = reasonsIn(
      ["Steer a Run in its turn", "", "Size-Grows: packages/server/src/delta.ts: the switch lives here.", "Size-Grows: packages/server/src/gamma.ts:", "Pier-Task: T-1"].join("\n"),
    );
    expect([...reasons]).toEqual([["packages/server/src/delta.ts", "the switch lives here."]]);
    const files = ["packages/server/src/delta.ts", "packages/server/src/gamma.ts"].map((path) => ({ path, lines: 1200, before: 950 }));
    expect(findSourceFileSizeViolations(files, reasons)).toEqual([
      expect.stringContaining("packages/server/src/gamma.ts: grew from 950 to 1200 lines"),
    ]);
  });
});
