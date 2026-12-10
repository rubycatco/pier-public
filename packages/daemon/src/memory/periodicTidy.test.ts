import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { createPeriodicTidy, type PeriodicTidy } from "./periodicTidy.ts";

const WEEK = 7 * 24 * 60 * 60 * 1000;

let root: string;
let stateFile: string;
let clock: number;
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "pier-periodic-tidy-"));
  stateFile = join(root, "deep", "pier-memory-tidy");
  clock = Date.UTC(2026, 11, 7);
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

const tidy = (intervalMs = WEEK): PeriodicTidy => createPeriodicTidy({ stateFile, intervalMs, now: () => clock });

describe("when an agent's memory is due to be tidied", () => {
  it("is never while nothing is recorded, nor when the interval is 0", async () => {
    expect(await tidy().due(undefined)).toBeUndefined();
    expect(await tidy(0).due("tree-1")).toBeUndefined();
  });

  it("is at once the first time, then a full interval after each claim, and only for a tree other than the one the last tidy left", async () => {
    expect(await tidy().due("tree-1")).toEqual({ first: true });
    await tidy().claim();
    expect(await tidy().due("tree-1")).toBeUndefined();

    await tidy().settle("tree-2");
    clock += WEEK - 1;
    expect(await tidy().due("tree-3")).toBeUndefined();
    clock += 1;
    expect(await tidy().due("tree-2")).toBeUndefined();
    expect(await tidy().due("tree-3")).toEqual({ first: false });
  });

  it("is as before once a claim is taken back", async () => {
    const takeBackFirst = await tidy().claim();
    await takeBackFirst();
    expect(await tidy().due("tree-1")).toEqual({ first: true });

    await tidy().claim();
    await tidy().settle("tree-1");
    clock += WEEK;
    const takeBack = await tidy().claim();
    await takeBack();
    expect(await tidy().due("tree-2")).toEqual({ first: false });
  });

  it("is kept in one file that is replaced whole, and a file it cannot read counts as a tidy that never ended well", async () => {
    await tidy().claim();
    await tidy().settle("tree-1");
    expect(JSON.parse(await readFile(stateFile, "utf8"))).toEqual({ claimedAt: clock, baseline: "tree-1" });
    expect(await readdir(join(root, "deep"))).toEqual(["pier-memory-tidy"]);

    await writeFile(stateFile, "half writ");
    expect(await tidy().due("tree-1")).toEqual({ first: false });
  });
});
