// Keep the four commands in order and report every result. A failed test
// does not rule out an independent failure against PostgreSQL.
import { spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";

import { inCI } from "../ciTimeouts.ts";
import { begin, type Suite } from "./results.ts";

type Step = "typecheck" | "lint" | Suite;

let active: ChildProcess | undefined;
let interrupted = 0;
for (const [signal, code] of [["SIGINT", 130], ["SIGTERM", 143]] as const) {
  process.on(signal, () => {
    interrupted = code;
    active?.kill(signal);
  });
}

async function run(step: Step, id?: string): Promise<string> {
  try {
    active = spawn("pnpm", [step], {
      stdio: "inherit",
      env: id ? { ...process.env, PIER_TEST_RESULT: id } : process.env,
    });
    const [code, signal] = await once(active, "close");
    // A package manager can return a shell exit code for a signal.
    if (signal === "SIGINT" || code === 130) interrupted = 130;
    if (signal === "SIGTERM" || code === 143) interrupted = 143;
    if (interrupted) return "interrupted";
    return code === 0 ? "passed" : `failed (${signal ?? code})`;
  } catch (error) {
    console.error(error);
    return "failed to start";
  } finally {
    active = undefined;
  }
}

const results = new Map<Step, string>();
let failed = false;
async function check(step: Step, id?: string): Promise<void> {
  if (interrupted) {
    results.set(step, "skipped (interrupted)");
    return;
  }
  const result = await run(step, id);
  results.set(step, result);
  if (result !== "passed") failed = true;
}

await check("typecheck");
await check("lint");
if (inCI && failed && !interrupted) {
  // Save CI minutes on a broken build. Locally the caller wants every failure.
  results.set("test", "skipped (static checks failed)");
  results.set("test:pg", "skipped (static checks failed)");
} else {
  const reports = new Map<Suite, string>();
  if (!inCI && !interrupted) {
    // Reserve both reports before either child starts. If one never reaches
    // Vitest, a rerun sees an incomplete run instead of an older failure.
    for (const suite of ["test", "test:pg"] as const) {
      try {
        const id = randomUUID();
        begin(process.cwd(), suite, id);
        reports.set(suite, id);
      } catch (error) {
        console.error(`Could not reserve the ${suite} report.`, error);
        failed = true;
      }
    }
  }
  await check("test", reports.get("test"));
  await check("test:pg", reports.get("test:pg"));
}

console.log("\npnpm check");
for (const [step, result] of results) console.log(`  ${step.padEnd(10)} ${result}`);
process.exitCode = interrupted || (failed ? 1 : 0);
