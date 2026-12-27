import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";

import { begin, original, readReport } from "./results.ts";

const script = fileURLToPath(new URL("./check.ts", import.meta.url));
const all = ["typecheck", "lint", "test", "test:pg"];

// Exercise the actual launcher with a small stand-in for the package manager.
function check(commands: string, ci = "1", actions = "") {
  const cwd = mkdtempSync(join(tmpdir(), "pier-check-"));
  try {
    writeFileSync(join(cwd, "pnpm"), `#!/bin/sh
echo "run $1 $PIER_TEST_RESULT"
${commands}
`, { mode: 0o700 });
    const old = randomUUID();
    begin(cwd, "test:pg", old);
    const { stdout, stderr, status, error } = spawnSync(process.execPath, [script], {
      cwd, encoding: "utf8",
      env: { PATH: [cwd, process.env.PATH].join(delimiter), CI: ci, GITHUB_ACTIONS: actions },
    });
    if (error) throw error;
    expect(stderr).toBe("");
    const runs = [...stdout.matchAll(/^run (\S+) (.*)$/gm)];
    const steps = runs.map((match) => match[1]);
    const summary = stdout.slice(stdout.indexOf("pnpm check")).replace(/ +/g, " ");
    const pg = original(cwd, "test:pg");
    if (pg && pg !== old) expect(() => readReport(cwd, pg)).toThrow(/interrupted/);
    return { steps, summary, status, ids: runs.map((match) => match[2]), regular: original(cwd, "test"), pg, old };
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
}

it("runs all four locally after multiple failures and records both report IDs before Vitest starts", () => {
  const run = check('case "$1" in typecheck|test:pg) exit 2;; esac');
  expect(run.status).toBe(1);
  expect(run.steps).toEqual(all);
  expect(run.summary.trim().split("\n").map((line) => line.trim())).toEqual([
    "pnpm check", "typecheck failed (2)", "lint passed", "test passed", "test:pg failed (2)",
  ]);
  expect(run.regular).toBeTruthy();
  expect(run.pg).not.toBe(run.old);
  expect(run.regular).not.toBe(run.pg);
  expect(run.ids).toEqual(["", "", run.regular, run.pg]);
});

it("reports success only when every step passes", () => {
  const run = check("exit 0", "");
  expect(run.steps).toEqual(all);
  expect(run.status).toBe(0);
  expect(run.summary.match(/passed/g)).toHaveLength(4);
});

it.each([["true", "", "typecheck"], ["1", "true", "lint"]])("checks both static steps but skips tests in CI after a failure (%s, %s, %s)", (ci, actions, step) => {
  const run = check(`if [ "$1" = "${step}" ]; then exit 1; fi`, ci, actions);
  expect(run.steps).toEqual(["typecheck", "lint"]);
  expect(run.status).toBe(1);
  expect(run.summary).toContain(`${step} failed`);
  expect(run.summary).toContain("test skipped (static checks failed)");
  expect(run.summary).toContain("test:pg skipped (static checks failed)");
  expect(run.pg).toBe(run.old);
});

it("still checks PostgreSQL after a regular test failure in CI", () => {
  const run = check('if [ "$1" = test ]; then exit 1; fi', "true");
  expect(run.steps).toEqual(all);
  expect(run.status).toBe(1);
  expect(run.summary).toContain("test failed (1)");
  expect(run.summary).toContain("test:pg passed");
  expect(run.ids).toEqual(["", "", "", ""]);
  expect(run.regular).toBeUndefined();
  expect(run.pg).toBe(run.old);
});

it.each([["exit 130", 130], ["kill -TERM $$", 143]] as const)("stops after an interrupt (%s) without reusing stale database results", (command, status) => {
  const run = check(`if [ "$1" = test ]; then ${command}; fi`);
  expect(run.steps).toEqual(["typecheck", "lint", "test"]);
  expect(run.status).toBe(status);
  expect(run.summary).toContain("test interrupted");
  expect(run.summary).toContain("test:pg skipped (interrupted)");
  expect(run.pg).not.toBe(run.old);
});
