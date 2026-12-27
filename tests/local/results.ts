// Keep test names and outcomes private to the worktree. Only timings, versions and counts go in the host log.
import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { SerializedError, TestModule, TestRunEndReason } from "vitest/node";

export type Suite = "test" | "test:pg";

export function version(root: string) {
  const git = (...args: string[]) => execFileSync("git", args, {
    cwd: root, stdio: ["ignore", "pipe", "pipe"], maxBuffer: 64 * 1024 * 1024,
  });
  try {
    const commit = git("rev-parse", "HEAD").toString().trim();
    const changes = createHash("sha256").update(git("diff", "--no-ext-diff", "--binary", "HEAD"));
    // Include new files without reading arbitrary untracked data into the report.
    for (const file of git("ls-files", "--others", "--exclude-standard", "-z").toString().split("\0")) {
      if (!file) continue;
      const stat = lstatSync(join(root, file));
      changes.update(JSON.stringify([file, stat.size, stat.mtimeMs]));
    }
    return { commit, changes: changes.digest("hex") };
  } catch {
    return null; // A test run from an archive may have no .git.
  }
}

type Version = ReturnType<typeof version>;
export function compare(before: Version, after: Version): string {
  if (!before || !after) return "unknown";
  return before.commit === after.commit && before.changes === after.changes ? "unchanged" : "changed";
}

type Failure = "timeout" | "assertion" | "error" | "unhandled";
type Problem = { message?: string; name?: string };

function failure(error: Problem): Failure {
  if (error.name === "TimeoutError" || /^(?:Test|Hook) timed out in \d+ms\b|^Timed out waiting for /.test(error.message ?? "")) {
    return "timeout";
  }
  return error.name === "AssertionError" ? "assertion" : "error";
}

export function fileResult(module: TestModule) {
  const cases = [...module.children.allTests()].map((test) => {
    const result = test.result();
    return { name: test.fullName, state: result.state, errors: result.errors?.map(failure) ?? [] };
  });
  const errors = [module, ...module.children.allSuites()].flatMap((suite) => suite.errors().map(failure));
  return { file: module.relativeModuleId, state: module.state(), errors, cases };
}

type FileResult = ReturnType<typeof fileResult>;

export function runResult(
  modules: readonly TestModule[], errors: readonly SerializedError[], reason: TestRunEndReason, total: number, rerun: boolean,
) {
  // Vitest can report every test and module as passed while returning nonzero
  // for an unhandled rejection. It attaches the originating worker's file path.
  const unhandled = new Set(errors.map((error) => error.VITEST_TEST_PATH));
  const files: FileResult[] = [];
  let incomplete = reason === "interrupted" || modules.length !== total;
  for (const module of modules) {
    const state = module.state();
    if (state === "pending" || state === "queued") incomplete = true;
    const rejected = unhandled.delete(module.moduleId);
    if (!rerun && !rejected && state !== "failed") continue;
    const result = fileResult(module);
    if (rejected) {
      result.state = "failed";
      result.errors.push("unhandled");
    }
    files.push(result);
  }
  if (unhandled.size || (reason === "failed" && !files.some((file) => file.state === "failed"))) incomplete = true;
  return { files, incomplete };
}

export interface Report {
  suite: Suite;
  started: string;
  version: Version;
  endVersion: Version;
  timeouts: Record<string, { testTimeout: number; hookTimeout: number }>;
  waitMs: number;
  load: number[];
  occupied: string[];
  total: number;
  incomplete: boolean;
  /** All files on a rerun. Only the failed files on the original run. */
  files: FileResult[];
}

export function reportPath(root: string, id: string): string {
  if (!/^[0-9a-f-]{36}$/.test(id)) throw new Error("Invalid local test run ID.");
  return join(root, "node_modules/.cache/pier-tests", id + ".json");
}

function latest(root: string, suite: Suite): string {
  return join(root, "node_modules/.cache/pier-tests", suite === "test" ? "latest" : "latest-pg");
}

// Move the pointer on start. A crash leaves an explicitly incomplete run, and a
// slower run finishing later can never replace the one started after it.
export function begin(root: string, suite: Suite, id: string): void {
  mkdirSync(join(root, "node_modules/.cache/pier-tests"), { recursive: true });
  const pointer = latest(root, suite);
  const temp = pointer + "." + randomUUID();
  writeFileSync(temp, id);
  renameSync(temp, pointer);
}

export function save(path: string, report: Report): void {
  writeFileSync(path + ".tmp", JSON.stringify(report, null, 2) + "\n", { mode: 0o600 });
  renameSync(path + ".tmp", path);
}

export function original(root: string, suite: Suite): string | undefined {
  const path = latest(root, suite);
  return existsSync(path) ? readFileSync(path, "utf8") : undefined;
}

export function readReport(root: string, id: string): Report {
  const path = reportPath(root, id);
  if (!existsSync(path)) throw new Error(`Run ${id} has not finished or was interrupted. No results at ${path}.`);
  return JSON.parse(readFileSync(path, "utf8")) as Report;
}

export function sameFiles(expected: string[], actual: string[]): boolean {
  const selected = new Set(actual);
  return expected.length === actual.length && expected.every((file) => selected.has(file));
}

export function outcome(before: FileResult, after: FileResult | undefined): string {
  if (after?.state === "failed") {
    const errors = [...after.errors, ...after.cases.flatMap((test) => test.errors)];
    if (errors.length && errors.every((error) => error === "timeout")) return "timeout only (inconclusive)";
    return errors.includes("assertion") ? "assertion failed" : "still failing";
  }
  if (after?.state !== "passed") return "not run";
  const passed = after.cases.filter((test) => test.state === "passed").map((test) => test.name);
  if (!passed.length) return "not run";
  for (const test of before.cases) {
    if (test.state !== "failed") continue;
    const index = passed.indexOf(test.name);
    if (index < 0) return "not run";
    passed.splice(index, 1);
  }
  return "passed";
}
