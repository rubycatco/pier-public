import { existsSync } from "node:fs";
import { mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { TASK_REPOS_FILE } from "../workspaces/taskRepos.ts";
import { copyExecCode, findExecCode } from "./execCode.ts";
import { commitFile, git, repository, WEBAPP } from "./testing.ts";

let root: string;
let webapp: string;
let first: string;
beforeEach(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), "pier-exec-code-")));
  webapp = join(root, "webapp");
  first = await repository(webapp);
  await writeFile(join(root, TASK_REPOS_FILE), JSON.stringify({ webapp }));
});
afterEach(async () => {
  vi.unstubAllEnvs();
  await rm(root, { recursive: true, force: true });
});

const LISTED = { grok: [{ repo: "webapp", key: WEBAPP, channels: [] }] };
const find = (request: Partial<Parameters<typeof findExecCode>[0]>, sources = {}) => findExecCode({ runtimes: ["claude"], repo: { name: "webapp" }, ...request }, { pierHome: root, sources });
/** A remote that can be fetched from: a copy of the repository, whose own remote then names it. */
async function withRemote(): Promise<string> {
  const remote = join(root, "remote");
  await git(root, "clone", "-q", webapp, remote);
  await git(remote, "checkout", "-q", "--detach");
  await git(webapp, "remote", "set-url", "origin", remote);
  await git(webapp, "fetch", "-q", "origin");
  return remote;
}

describe("which commit a call looks at", { timeout: 30_000 }, () => {
  it("is the last one of the Task's worktree, with how much there is not committed", async () => {
    const worktree = join(root, "T-1");
    await git(webapp, "worktree", "add", "-q", "-b", "pier/T-1", worktree);
    const commit = await commitFile(worktree, "login.ts", "export {};\n");
    await writeFile(join(worktree, "app.ts"), "changed\n");
    await writeFile(join(worktree, "new.ts"), "new\n");
    expect(await find({ worktree_path: worktree })).toEqual({ outcome: "ok", repo_key: WEBAPP, repo_path: webapp, commit, uncommitted: 2 });
    // By where a worktree was made from, as the server knows it, too.
    expect(await find({ repo: { path: webapp }, worktree_path: worktree })).toMatchObject({ outcome: "ok", commit });
  });

  it("is never one of another repository's worktree, whatever the Task is labelled", async () => {
    const payroll = join(root, "payroll");
    await repository(payroll, "acme/payroll");
    expect(await find({ worktree_path: payroll })).toMatchObject({ outcome: "missing_commit", reason: expect.stringContaining("is no worktree of") });
  });

  it("is refused to a runtime by the repository's remote, not by the name it is listed under", async () => {
    expect(await find({ runtimes: ["claude", "grok"], commit: first }, LISTED)).toMatchObject({ outcome: "ok" });
    await git(webapp, "remote", "set-url", "origin", "git@github.com:acme/payroll.git");
    expect(await find({ runtimes: ["claude", "grok"] }, LISTED)).toEqual({ outcome: "refused", repo_key: "acme/payroll", repo_path: webapp, reason: "The owner of this computer does not let grok see acme/payroll." });
    expect(await find({ runtimes: ["claude", "codex"], commit: first })).toMatchObject({ outcome: "ok" });
  });

  it("is what was asked for: a commit, a branch, one only the remote has, or none", async () => {
    const remote = await withRemote();
    await commitFile(webapp, "two.ts", "2\n");
    expect(await find({ commit: first.slice(0, 10) })).toMatchObject({ outcome: "ok", commit: first });
    const theirs = await commitFile(remote, "three.ts", "3\n");
    await git(remote, "branch", "release");
    expect(await find({ commit: "release" })).toMatchObject({ outcome: "ok", commit: theirs });
    expect(await find({ commit: "no-such" })).toMatchObject({ outcome: "missing_commit", reason: "This computer has no commit no-such, and its remote gave none." });
    expect(await find({ commit: "--upload-pack=touch x" })).toMatchObject({ outcome: "missing_commit", reason: expect.stringContaining("names no commit") });
  });

  it("is the newest of the default branch when nothing says another, fetched first", async () => {
    const remote = await withRemote();
    await git(remote, "checkout", "-q", "main");
    const newest = await commitFile(remote, "four.ts", "4\n");
    expect(await find({})).toMatchObject({ outcome: "ok", commit: newest });
    // Nobody can be asked: the newest known here, which the call then names.
    await git(webapp, "remote", "set-url", "origin", join(root, "gone"));
    expect(await find({})).toMatchObject({ outcome: "ok", commit: newest });
  });

  it("is the head of a pull request", async () => {
    const remote = await withRemote();
    const head = await commitFile(remote, "five.ts", "5\n");
    await git(remote, "update-ref", "refs/pull/7/head", head);
    expect(await find({ pr: 7 })).toMatchObject({ outcome: "ok", commit: head });
    expect(await find({ pr: 8 })).toMatchObject({ outcome: "missing_commit", reason: expect.stringContaining("#8 was not found") });
  });

  it("comes with what changed since the commit looked at before, or that this one is gone", async () => {
    const commit = await commitFile(webapp, "two.ts", "2\n");
    expect(await find({ commit, prior_commit: first })).toMatchObject({ outcome: "ok", prior_found: true, changed_files: ["A\ttwo.ts"] });
    const gone = "a".repeat(40);
    const without = await find({ commit, prior_commit: gone });
    expect(without).toMatchObject({ outcome: "ok", prior_found: false });
    expect(without).not.toHaveProperty("changed_files");
  });

  it("is none where the computer lists no such repository, or there is none", async () => {
    expect(await find({ repo: { name: "payroll" } })).toMatchObject({ outcome: "invalid_repo", reason: expect.stringContaining('no repository named "payroll"') });
    expect(await find({ repo: { path: join(root, "gone") } })).toMatchObject({ outcome: "invalid_repo" });
  });
});

const copy = (extra: Partial<Parameters<typeof copyExecCode>[0]> = {}): Promise<string> => copyExecCode({ repo_path: webapp, repo_key: WEBAPP, commit: first, ...extra }, join(root, "work", "code"));

describe("the copy of the code", { timeout: 30_000 }, () => {
  it("is that commit with its history, has no remote, and shares nothing but objects", async () => {
    const second = await commitFile(webapp, "two.ts", "2\n");
    const code = join(root, "work", "code");
    expect(await copy({ commit: second, prior_commit: first })).toBe(join(webapp, ".git", "objects"));
    expect(await git(code, "rev-parse", "HEAD")).toBe(second);
    expect(await git(code, "remote")).toBe("");
    expect(await git(code, "diff", "--name-only", first, second)).toBe("two.ts");
    await commitFile(code, "theirs.ts", "3\n");
    expect(await git(webapp, "rev-parse", "HEAD")).toBe(second);
    expect(existsSync(join(webapp, "theirs.ts"))).toBe(false);
  });

  it("runs no hook of the repository's, and leaves what LFS keeps elsewhere as it is", async () => {
    await writeFile(join(webapp, ".git", "hooks", "post-checkout"), `#!/bin/sh\ntouch '${join(root, "ran")}'\n`, { mode: 0o755 });
    await writeFile(join(webapp, ".gitattributes"), "*.bin filter=lfs\n");
    await writeFile(join(webapp, "big.bin"), "version https://git-lfs.github.com/spec/v1\n");
    await git(webapp, "add", ".gitattributes", "big.bin");
    await git(webapp, "commit", "-q", "-m", "big");
    // As `git lfs install` leaves an owner's settings; a copy with no remote could not get the file.
    await writeFile(join(root, "gitconfig"), '[filter "lfs"]\n\tsmudge = false\n\tprocess = false\n\trequired = true\n');
    vi.stubEnv("GIT_CONFIG_GLOBAL", join(root, "gitconfig"));
    await copy({ commit: await git(webapp, "rev-parse", "HEAD") });
    expect(await readFile(join(root, "work", "code", "big.bin"), "utf8")).toContain("git-lfs");
    expect(existsSync(join(root, "ran"))).toBe(false);
  });

  it("is not made of a repository that is another by now, or without the commits it was called for", async () => {
    await expect(copy({ repo_key: "acme/payroll" })).rejects.toThrow(`is ${WEBAPP}, not acme/payroll`);
    await expect(copy({ repo_path: join(root, "gone") })).rejects.toThrow("is gone, not");
    await expect(copy({ commit: "b".repeat(40) })).rejects.toThrow("The code could not be copied: git checkout");
  });
});
