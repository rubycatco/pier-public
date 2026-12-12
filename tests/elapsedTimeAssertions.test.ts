import { globSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { expect, it } from "vitest";

const root = fileURLToPath(new URL("..", import.meta.url));

/** `expect` of a difference from `Date.now()` or `performance.now()`, or of a variable named for one, with `toBeLessThan`. */
const ELAPSED_UNDER_A_FIXED_NUMBER = [
  /expect\([^()]*\.now\(\)\s*-[^()]*\)\s*\.toBeLessThan(?:OrEqual)?\(/g,
  /expect\(\s*\w*(?:elapsed|duration)\w*\s*\)\s*\.toBeLessThan(?:OrEqual)?\(\s*[\d_.]+\s*\)/gi,
];

/**
 * The cases that keep one, each with a comment beside it saying why the number cannot be reached on a busy machine.
 * Anything else compares with a control run (`relativeCost`), counts something, or uses a fake clock.
 */
const KEPT: Readonly<Record<string, number>> = {
  // Real git processes: a 500 ms fetch timeout against a remote that hangs for 30 s, held under 10 s.
  "packages/daemon/src/workspaces/taskWorktree.test.ts": 1,
};

it("holds no test's elapsed time under a fixed number of milliseconds", () => {
  // Such a test fails when the machine is busy, whatever the change under test (T-224). The patterns only know
  // the plain ways of writing it: a difference kept in a variable of another name passes them.
  const suites = globSync(["packages/*/src/**/*.test.ts", "tests/**/*.test.ts"], { cwd: root });
  expect(suites.length).toBeGreaterThan(100);
  const found: Record<string, number> = {};
  for (const path of suites) {
    const source = readFileSync(new URL(`../${path}`, import.meta.url), "utf8");
    const count = ELAPSED_UNDER_A_FIXED_NUMBER.reduce((sum, pattern) => sum + (source.match(pattern)?.length ?? 0), 0);
    if (count > 0) found[path] = count;
  }
  expect(found).toEqual(KEPT);
});
