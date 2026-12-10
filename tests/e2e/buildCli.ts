// Vitest global setup for `pnpm test:pg`: builds the `pier` command once, before any test file runs.
import { execFile } from "node:child_process";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

export default async function buildCli(): Promise<void> {
  await promisify(execFile)("pnpm", ["--filter", "@pier/cli", "build"], {
    cwd: fileURLToPath(new URL("../..", import.meta.url)),
  });
}
