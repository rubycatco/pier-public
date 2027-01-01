/**
 * A Run's own process (`runProcess.ts`), as the daemon starts it: `node <this file>`, with its configuration as JSON
 * on standard input. In the npm package it is `dist/run.js` beside the daemon's bundle. A model called with `pier exec`
 * has such a process too (execs/execProcess.ts), told by its configuration.
 */

import { runExecProcess } from "../../execs/execProcess.ts";
import type { ExecJob } from "../../execs/execJob.ts";
import { timeLogLines } from "../../logTimes.ts";
import { startRunProcess } from "./runProcess.ts";
import type { RunProcessConfig } from "./hostProtocol.ts";

const chunks: Buffer[] = [];
for await (const chunk of process.stdin) chunks.push(chunk as Buffer);
const given = JSON.parse(Buffer.concat(chunks).toString("utf8")) as RunProcessConfig | { readonly exec: ExecJob };
if ("exec" in given) {
  timeLogLines(given.exec.pierHome);
  // A signal ends it at once: the daemon ends what it started, which carries the same id.
  await runExecProcess(given.exec);
  process.exit(0);
}
const config = given;
timeLogLines(config.pierHome);
// No `process.title`: on macOS it hides the environment from `ps eww`, where the sweep finds a Run's processes by
// their `PIER_RUN_ID` (runs/processSweep.ts).

// The process lives until the Run is over and a daemon has its last reports (`onExit`).
const alive = setInterval(() => undefined, 1 << 30);
const run = await startRunProcess({
  config,
  onExit: (code) => {
    clearInterval(alive);
    process.exit(code);
  },
});
// Stopping this process by itself stops the Run cleanly; the daemon is told if one is connected.
const terminate = (): void => {
  run.terminate().catch((error: unknown) => {
    console.error(error);
    process.exit(1);
  });
};
process.on("SIGTERM", terminate);
process.on("SIGINT", terminate);
