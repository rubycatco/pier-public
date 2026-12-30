/**
 * A daemon in a process of its own, for end-to-end tests that kill it (T-1138): `node daemonProcess.ts <options>`,
 * with `DaemonOptions` as JSON. Its Runs run in their own processes, from the daemon's source, with the runtime of
 * `driverModule`. It prints `ready <recovered Run ids as JSON>` once it has started, and closes on SIGTERM.
 *
 * A test's process that goes without closing it (killed, or timed out) leaves nothing running: its stdin ends, and it
 * ends its Runs and goes too. A Run left with no daemon at all stops itself after a minute.
 */

import { fileURLToPath } from "node:url";

import { startDaemon, type DaemonOptions } from "../../packages/daemon/src/daemon.ts";
import { endRunProcesses } from "../../packages/daemon/src/runs/host/endRunProcesses.ts";

const { driverModule, ...options } = JSON.parse(process.argv[2] ?? "{}") as Omit<DaemonOptions, "runProcess"> & { readonly driverModule: string };
const daemon = await startDaemon({
  ...options,
  runProcess: {
    processEntry: fileURLToPath(new URL("../../packages/daemon/src/runs/host/main.ts", import.meta.url)),
    driverModule,
    orphanLimitMs: 60_000,
  },
});
console.log(`ready ${JSON.stringify(daemon.recoveredRunIds)}`);

process.on("SIGTERM", () => {
  void daemon.close().then(() => process.exit(0));
});
process.stdin.on("end", () => {
  // Its output went with the test's process: writing there must not end it before its Runs.
  for (const stream of [process.stdout, process.stderr]) stream.on("error", () => undefined);
  void endRunProcesses(options.pierHome).finally(() => process.exit(0));
});
process.stdin.resume();
