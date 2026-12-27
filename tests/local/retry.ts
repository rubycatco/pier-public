// Rerun the failed files intact. Cases in a file can share one database and
// depend on earlier cases, for example server/src/bootstrap.test.ts.
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { compare, original, outcome, readReport, reportPath, sameFiles, type Suite, version } from "./results.ts";
import { localDirectory, record } from "./slots.ts";

const root = process.cwd();
const vitest = join(dirname(fileURLToPath(import.meta.resolve("vitest/package.json"))), "vitest.mjs");

function rerun(suite: Suite, id: string): boolean {
  const before = readReport(root, id);
  const commit = before.version?.commit ?? "unknown";
  const changes = compare(before.version, version(root));
  console.log(`${suite} at ${before.started}, commit ${commit}, ${before.files.length} failed file${before.files.length === 1 ? "" : "s"}. Code: ${changes}.`);
  console.log(`Original: ${reportPath(root, id)}`);
  if (before.incomplete) console.error("The original run was incomplete. A rerun cannot verify the whole failure.");
  if (!before.files.length) return !before.incomplete;
  if (!before.timeouts) throw new Error("Missing project timeouts. Run the full suite again.");
  const result = randomUUID();
  const files = before.files.map(({ file }) => file);
  const child = spawnSync(process.execPath, [
    vitest, "run", "--config", suite === "test" ? "vitest.config.ts" : "vitest.realpg.config.ts",
    "--no-file-parallelism", "--maxWorkers=1", "--retry=0",
    ...files.map((file) => resolve(root, file)),
  ], {
    stdio: "inherit",
    env: { ...process.env, CI: "", VITEST_MAX_WORKERS: "1", PIER_TEST_RETRY: id, PIER_TEST_RESULT: result },
  });
  if (child.error) throw child.error;
  const after = readReport(root, result);
  const counts: Record<string, number> = {};
  for (const file of before.files) {
    const verdict = outcome(file, after.files.find((other) => other.file === file.file));
    console.log(`${file.file}: ${verdict}`);
    counts[verdict] = (counts[verdict] ?? 0) + 1;
  }
  const complete = !before.incomplete && !after.incomplete && sameFiles(files, after.files.map(({ file }) => file));
  const stable = [before.endVersion, after.version, after.endVersion].every((v) => compare(before.version, v) === "unchanged");
  const passed = complete && child.status === 0 && counts.passed === files.length;
  record(localDirectory(), {
    event: "rerun", original: id, suite, commit, stable, complete, passed, counts,
    load: after.load, occupied: after.occupied, waitMs: after.waitMs,
  });
  return passed;
}

let found = false;
for (const suite of ["test", "test:pg"] as const) {
  try {
    const id = original(root, suite);
    if (!id) continue;
    found = true;
    if (!rerun(suite, id)) process.exitCode = 1;
  } catch (error) {
    console.error(error);
    process.exitCode = 1;
  }
}
if (!found) {
  console.error("No full local run recorded here. Run pnpm test or pnpm test:pg first.");
  process.exitCode = 1;
}
