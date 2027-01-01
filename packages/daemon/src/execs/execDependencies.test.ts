import { existsSync } from "node:fs";
import { lstat, mkdir, mkdtemp, readdir, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { execProgram, type Exec } from "../workspaces/taskPrs.ts";
import { copyDependencies } from "./execDependencies.ts";
import { git, repository } from "./testing.ts";

let root: string;
let webapp: string;
let code: string;
beforeEach(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), "pier-exec-dependencies-")));
  webapp = join(root, "webapp");
  code = join(root, "code");
  await repository(webapp);
  await mkdir(join(webapp, "packages", "web"), { recursive: true });
  await Promise.all([
    writeFile(join(webapp, "package.json"), "{}"),
    writeFile(join(webapp, "packages", "web", "package.json"), "{}"),
    writeFile(join(webapp, "pnpm-lock.yaml"), "lock: 1\n"),
    writeFile(join(webapp, ".gitignore"), "node_modules\n"),
  ]);
  await git(webapp, "add", ".");
  await git(webapp, "commit", "-q", "-m", "packages");
  await git(root, "clone", "-q", webapp, code);
});
afterEach(async () => {
  vi.restoreAllMocks();
  await rm(root, { recursive: true, force: true });
});

async function install(checkout: string, lock = "lock: 1\n"): Promise<void> {
  await mkdir(join(checkout, "node_modules", ".pnpm", "left-pad"), { recursive: true });
  await writeFile(join(checkout, "node_modules", ".pnpm", "lock.yaml"), lock);
  await writeFile(join(checkout, "node_modules", ".pnpm", "left-pad", "index.js"), "1\n");
  await mkdir(join(checkout, "node_modules", ".cache"));
  await writeFile(join(checkout, "node_modules", ".cache", "report.json"), "of another's tests\n");
  await mkdir(join(checkout, "packages", "web", "node_modules"));
  await symlink("../../../node_modules/.pnpm/left-pad", join(checkout, "packages", "web", "node_modules", "left-pad"));
}

/** What a link leads to outside the code, with something in it that must stay. */
async function elsewhere(): Promise<string> {
  const path = join(root, "elsewhere");
  await mkdir(join(path, ".cache"), { recursive: true });
  await mkdir(join(path, "node_modules", ".cache"), { recursive: true });
  return path;
}
const untouched = async (path: string): Promise<void> => {
  expect((await readdir(path)).toSorted()).toEqual([".cache", "node_modules"]);
  expect(await readdir(join(path, "node_modules"))).toEqual([".cache"]);
};

describe("the dependencies of the code", () => {
  it("are copied from a checkout that has them for the same lock file, links as links into the copy", async () => {
    // Not from the first: what is installed there is of another lock file.
    await install(webapp, "lock: 0\n");
    const worktree = join(root, "T-1");
    await git(webapp, "worktree", "add", "-q", "-b", "pier/T-1", worktree);
    await install(worktree);
    expect(await copyDependencies(webapp, code)).toBe("copied");
    const link = join(code, "packages", "web", "node_modules", "left-pad");
    expect((await lstat(link)).isSymbolicLink()).toBe(true);
    expect(await realpath(link)).toBe(join(code, "node_modules", ".pnpm", "left-pad"));
    expect(await readFile(join(link, "index.js"), "utf8")).toBe("1\n");
    expect(existsSync(join(code, "node_modules", ".cache"))).toBe(false);
    await writeFile(join(link, "index.js"), "2\n");
    expect(await readFile(join(worktree, "node_modules", ".pnpm", "left-pad", "index.js"), "utf8")).toBe("1\n");
  });

  it("are found by what pnpm installed, whichever pnpm the lock file names before it", async () => {
    await install(webapp);
    await writeFile(join(code, "pnpm-lock.yaml"), "---\npnpm: 12.0.0\n\n---\nlock: 1\n");
    expect(await copyDependencies(webapp, code)).toBe("copied");
    await writeFile(join(code, "pnpm-lock.yaml"), "---\nlock: 1\n\n---\nlock: 2\n");
    expect(await copyDependencies(webapp, code)).toBe("not_here");
  });

  it("are not there when no checkout has them installed as the lock file says, and none where there is no lock file", async () => {
    expect(await copyDependencies(webapp, code)).toBe("not_here");
    await install(webapp, "lock: 0\n");
    expect(await copyDependencies(webapp, code)).toBe("not_here");
    await rm(join(code, "pnpm-lock.yaml"));
    expect(await copyDependencies(webapp, code)).toBe("none");
  });

  it("are not copied, and nothing is removed, by way of a link the commit has for them", async () => {
    await install(webapp);
    const outside = await elsewhere();
    await symlink(outside, join(code, "node_modules"));
    expect(await copyDependencies(webapp, code)).toBe("not_here");
    await untouched(outside);
    // One package's: the others get theirs, and it stays as the commit has it.
    await rm(join(code, "node_modules"));
    const web = join(code, "packages", "web");
    await symlink(outside, join(web, "node_modules"));
    expect(await copyDependencies(webapp, code)).toBe("copied");
    expect((await lstat(join(web, "node_modules"))).isSymbolicLink()).toBe(true);
    await untouched(outside);
    // And the package's directory itself, which leads to where none are yet.
    await Promise.all([rm(join(code, "node_modules"), { recursive: true }), rm(web, { recursive: true })]);
    await symlink(join(outside, "node_modules"), web);
    expect(await copyDependencies(webapp, code)).toBe("copied");
    await untouched(outside);
  });

  it("are not taken from a checkout that has only a link to them, and what it leads to is left alone", async () => {
    const [outside, worktree] = [await elsewhere(), join(root, "T-1")];
    await git(webapp, "worktree", "add", "-q", "-b", "pier/T-1", worktree);
    await mkdir(join(outside, ".pnpm"));
    await writeFile(join(outside, ".pnpm", "lock.yaml"), "lock: 1\n");
    await symlink(outside, join(worktree, "node_modules"));
    expect(await copyDependencies(webapp, code)).toBe("not_here");
    expect(existsSync(join(outside, ".cache"))).toBe(true);
    await install(webapp);
    expect(await copyDependencies(webapp, code)).toBe("copied");
    expect((await lstat(join(code, "node_modules"))).isDirectory()).toBe(true);
  });

  it("are not looked for by a lock file that is a link: it may name any file of the owner's", async () => {
    await install(webapp);
    await rm(join(code, "pnpm-lock.yaml"));
    await symlink(join(webapp, "pnpm-lock.yaml"), join(code, "pnpm-lock.yaml"));
    expect(await copyDependencies(webapp, code)).toBe("not_here");
  });

  it("are taken away again when the copy fails midway", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    await install(webapp);
    let copies = 0;
    const exec: Exec = async (file, args, options) => (file === "cp" && (copies += 1) === 2 ? { code: 1, stdout: "", stderr: "No space left on device" } : execProgram(file, args, options));
    expect(await copyDependencies(webapp, code, exec)).toBe("not_here");
    expect(copies).toBe(2);
    expect(existsSync(join(code, "node_modules"))).toBe(false);
  });
});
