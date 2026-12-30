import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";

import { expect, it, vi } from "vitest";
import type { TestProject } from "vitest/node";

import setup from "./buildDatabaseSnapshot.ts";

const drop = vi.fn();
vi.mock("../packages/server/src/db/testing.ts", () => ({
  dumpPgliteDatabase: () => new Blob(["migrated"]),
  createRealPgDatabase: () => ({ name: "test_template", drop }),
}));

function project(suffix: string, count = 6, watch = false) {
  const paths = Array.from({ length: count }, (_, i) => resolve(`packages/server/src/${i}${suffix}.test.ts`));
  const provide = vi.fn<(_key: string, snapshot: { pglite?: string; postgres?: string }) => void>();
  const run = { config: { root: process.cwd(), watch }, vitest: { state: { getPaths: () => paths } }, provide };
  return { start: () => setup(run as unknown as TestProject), provide };
}

it("leaves small selections, watch and S3 alone", async () => {
  for (const run of [project("", 5), project(".realPg", 5), project("", 6, true), project(".realS3")]) {
    expect(await run.start()).toBeUndefined();
    expect(run.provide).not.toHaveBeenCalled();
  }
});

it("still builds a snapshot for six files on a single-worker rerun", async () => {
  vi.stubEnv("PIER_TEST_RETRY", "previous-run");
  try {
    const run = project("", 6);
    const finish = await run.start();
    await finish!();
    expect(run.provide).toHaveBeenCalledWith("databaseSnapshot", { pglite: expect.any(String) });
  } finally {
    vi.unstubAllEnvs();
  }
});

it("publishes a complete snapshot for this run alone and removes it even if setup fails", async () => {
  const first = project("");
  const second = project("");
  const finish = await first.start();
  const path = first.provide.mock.calls[0]![1].pglite!;
  try {
    second.provide.mockImplementation(() => { throw new Error("setup failed"); });
    await expect(second.start()).rejects.toThrow("setup failed");
    const other = second.provide.mock.calls[0]![1].pglite!;
    expect(other).not.toBe(path);
    expect(existsSync(other)).toBe(false);
    expect(readFileSync(path, "utf8")).toBe("migrated");
  } finally {
    await finish!();
  }
  expect(existsSync(path)).toBe(false);
});

it("reclaims only archives of exited runs, even when two runs start together", async () => {
  const directory = mkdtempSync(join(tmpdir(), "pier-snapshot-test-"));
  vi.stubEnv("TMPDIR", directory);
  vi.stubEnv("TEMP", directory);
  try {
    await using cleanup = new AsyncDisposableStack();
    const live = project("");
    cleanup.defer((await live.start())!);
    const path = live.provide.mock.calls[0]![1].pglite!;
    const child = spawnSync(process.execPath, ["-e", ""]);
    expect(child.status).toBe(0);
    const abandoned = join(directory, basename(path).replace(`-${process.pid}-`, `-${child.pid}-`));
    copyFileSync(path, abandoned);
    copyFileSync(path, abandoned + ".other");
    await Promise.all([project(""), project("")].map(async (run) => cleanup.defer((await run.start())!)));
    expect(existsSync(abandoned)).toBe(false);
    expect(readFileSync(abandoned + ".other", "utf8")).toBe("migrated");
    expect(readFileSync(path, "utf8")).toBe("migrated");
  } finally {
    vi.unstubAllEnvs();
    rmSync(directory, { recursive: true, force: true });
  }
});

it("keeps the Postgres template until teardown and drops it on a setup failure too", async () => {
  const run = project(".realPg");
  const finish = await run.start();
  expect(run.provide).toHaveBeenCalledWith("databaseSnapshot", { postgres: "test_template" });
  expect(drop).not.toHaveBeenCalled();
  await finish!();
  expect(drop).toHaveBeenCalledTimes(1);
  run.provide.mockImplementation(() => { throw new Error("setup failed"); });
  await expect(run.start()).rejects.toThrow("setup failed");
  expect(drop).toHaveBeenCalledTimes(2);
});
