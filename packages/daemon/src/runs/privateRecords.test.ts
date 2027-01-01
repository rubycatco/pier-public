import { chmod, mkdir, mkdtemp, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { makeRecordsPrivate } from "./privateRecords.ts";

let home: string;
beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), "pier-private-records-"));
  await chmod(home, 0o755);
});
afterEach(async () => {
  vi.restoreAllMocks();
  await rm(home, { recursive: true, force: true });
});
const open755 = async (path: string) => {
  await mkdir(path);
  await chmod(path, 0o755);
};
const modeOf = async (path: string) => ((await stat(path)).mode & 0o777).toString(8);

it("closes the two directories an earlier version left open, and changes neither the home nor anything else in it", async () => {
  for (const name of ["guides", "releases", "mine"]) await open755(join(home, name));
  await writeFile(join(home, "guides", "old.json"), "{}");
  await chmod(join(home, "guides", "old.json"), 0o644);

  await makeRecordsPrivate(home);

  expect(await Promise.all(["guides", "releases", "mine", ".", "guides/old.json"].map((name) => modeOf(join(home, name))))).toEqual(["700", "700", "755", "755", "644"]);
});

it("follows no link, says so, and makes nothing where there is nothing", async () => {
  const said = vi.spyOn(console, "error").mockImplementation(() => {});
  await open755(join(home, "elsewhere"));
  await symlink(join(home, "elsewhere"), join(home, "guides"));

  await makeRecordsPrivate(home);

  expect(await modeOf(join(home, "elsewhere"))).toBe("755");
  expect(said).toHaveBeenCalledOnce();
  await expect(stat(join(home, "releases"))).rejects.toThrow("ENOENT");
});
