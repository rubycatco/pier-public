// A snapshot belongs to this run only. Watch can rerun after an edit to the migrations, so it always migrates afresh.
import { randomUUID } from "node:crypto";
import { open, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, relative, sep } from "node:path";
import type { TestProject } from "vitest/node";

import { SMALL_RUN_MAX_FILES } from "./runSize.ts";

const prefix = `pier-pglite-${process.getuid?.() ?? "local"}-`;

// A killed run misses teardown. Signal 0 checks for its process without sending a signal.
// Leave a file alone on permission errors or PID reuse. Two runs may notice the same abandoned file.
async function removeAbandonedSnapshots(directory: string) {
  for (const name of await readdir(directory)) {
    if (!name.startsWith(prefix)) continue;
    const match = /^([1-9]\d*)-[0-9a-f]{32}\.tar$/.exec(name.slice(prefix.length));
    if (!match) continue;
    try {
      process.kill(Number(match[1]), 0);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ESRCH") await rm(join(directory, name), { force: true });
    }
  }
}

export default async function setup(project: TestProject) {
  const files = project.vitest.state.getPaths().map((path) => relative(project.config.root, path).split(sep).join("/"));
  if (project.config.watch || files.length <= SMALL_RUN_MAX_FILES) return;

  await using cleanup = new AsyncDisposableStack();
  if (files.some((path) => path.endsWith(".realPg.test.ts"))) {
    const { createRealPgDatabase } = await import("../packages/server/src/db/testing.ts");
    const template = await createRealPgDatabase({ fromEmpty: true });
    cleanup.defer(() => template.drop());
    project.provide("databaseSnapshot", { postgres: template.name });
  } else if (files.some((path) => !path.endsWith(".realS3.test.ts") && (path.startsWith("packages/server/src/") || path.startsWith("tests/")))) {
    const { dumpPgliteDatabase } = await import("../packages/server/src/db/testing.ts");
    const directory = tmpdir();
    await removeAbandonedSnapshots(directory);
    const pglite = join(directory, `${prefix}${process.pid}-${randomUUID().replaceAll("-", "")}.tar`);
    await using archive = await open(pglite, "wx", 0o600);
    cleanup.defer(() => rm(pglite, { force: true }));
    await archive.writeFile((await dumpPgliteDatabase()).stream());
    project.provide("databaseSnapshot", { pglite });
  } else {
    return;
  }
  const teardown = cleanup.move();
  return () => teardown.disposeAsync();
}
