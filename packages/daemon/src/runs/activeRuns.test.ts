import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { loadActiveRuns } from "./activeRuns.ts";

const RUN_A = "5e000000-0000-4000-8000-00000000000a";
const RUN_B = "5e000000-0000-4000-8000-00000000000b";

let home: string;
beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), "pier-active-runs-"));
});
afterEach(async () => {
  vi.restoreAllMocks();
  await rm(home, { recursive: true, force: true });
});

const fileContent = async (): Promise<unknown> => JSON.parse(await readFile(join(home, "active-runs.json"), "utf8"));

describe("active-runs.json", () => {
  it("starts empty where no daemon has run, creating the directory when the first Run is added", async () => {
    const fresh = join(home, "not", "there", "yet");

    const runs = await loadActiveRuns(fresh);
    await runs.add(RUN_A);

    expect(runs.leftBehind).toEqual([]);
    expect(JSON.parse(await readFile(join(fresh, "active-runs.json"), "utf8"))).toEqual({ run_ids: [RUN_A] });
  });

  it("holds exactly the Runs that were added and not removed", async () => {
    const runs = await loadActiveRuns(home);

    await runs.add(RUN_A);
    await runs.add(RUN_B);
    await runs.remove(RUN_A);

    expect(await fileContent()).toEqual({ run_ids: [RUN_B] });
  });

  it("tells the next daemon which Runs were left behind, and keeps them until they are removed", async () => {
    const before = await loadActiveRuns(home);
    await before.add(RUN_A);
    await before.add(RUN_B);

    const after = await loadActiveRuns(home);
    expect(after.leftBehind).toEqual([RUN_A, RUN_B]);
    expect(await fileContent()).toEqual({ run_ids: [RUN_A, RUN_B] });

    await after.remove(RUN_A);
    expect(await fileContent()).toEqual({ run_ids: [RUN_B] });
  });

  it("loses no change when several are made at once", async () => {
    const runs = await loadActiveRuns(home);
    const ids = Array.from({ length: 20 }, (_, index) => `5e000000-0000-4000-8000-${String(index).padStart(12, "0")}`);

    await Promise.all(ids.map((id) => runs.add(id)));
    await Promise.all(ids.slice(0, 15).map((id) => runs.remove(id)));

    expect(await fileContent()).toEqual({ run_ids: ids.slice(15) });
  });

  it("refuses to record something that is not a Run id", async () => {
    const runs = await loadActiveRuns(home);

    expect(() => runs.add("../../etc")).toThrow(/not a Run id/);
  });

  it("starts with an empty list, and a warning, when the file was damaged", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    await writeFile(join(home, "active-runs.json"), '{"run_ids": [');

    const runs = await loadActiveRuns(home);

    expect(runs.leftBehind).toEqual([]);
    expect(warn).toHaveBeenCalledOnce();
  });

  it("ignores entries that are not Run ids", async () => {
    await writeFile(join(home, "active-runs.json"), JSON.stringify({ run_ids: [RUN_A, 7, "1; rm -rf /", null] }));

    expect((await loadActiveRuns(home)).leftBehind).toEqual([RUN_A]);
  });
});
