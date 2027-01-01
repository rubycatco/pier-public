import { access, chmod, mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { ensureTaskWorktree, settleTaskWorktree, WorkspaceError } from "./taskWorktree.ts";
import { commitFile, GIT_ENV, git, makeRepository } from "./testing.ts";

let root: string;
let pierHome: string;
let repo: string;
beforeEach(async () => {
  // As git prints paths: with symbolic links resolved (on macOS the temporary directory is one).
  root = await realpath(await mkdtemp(join(tmpdir(), "pier-worktree-")));
  pierHome = join(root, "pier");
  repo = await repository("app");
});
afterEach(async () => {
  vi.unstubAllEnvs();
  await rm(root, { recursive: true, force: true });
});

const repository = (name: string, parent = root): Promise<string> => makeRepository(join(parent, name));
const commit = commitFile;

const exists = (path: string): Promise<boolean> =>
  access(path).then(
    () => true,
    () => false,
  );

const ensure = (taskRef: string, path: string) => ensureTaskWorktree({ pierHome, taskRef, path, setupEnv: GIT_ENV });
const settle = (taskRef: string, path: string, repoPath = repo) => settleTaskWorktree({ pierHome, taskRef, repoPath, path });
/** Where a worktree made again on the Task's existing branch says it starts. */
const continued = (at: string) => ({ from: "branch", name: "pier/T-42", commit: at, subject: "change src/clock.ts", remote_skipped: null, local_ahead: 0 });
/** Makes `refs/remotes/origin/main` name the commit, as a push or a fetch does. */
const onRemote = (at: string) => git(repo, "update-ref", "refs/remotes/origin/main", at);
const branches = (directory: string) => git(directory, "branch", "--format", "%(refname:short)");

describe("a Task's worktree", () => {
  it("is a checkout of its own under the Task's name, on a branch of its own, from where the main checkout is", async () => {
    const head = await commit(repo, "README.md", "second\n");
    // What is not committed stays in the main checkout.
    await writeFile(join(repo, "src", "clock.ts"), "// someone is editing this\n");
    await mkdir(join(repo, "node_modules"));

    const made = await ensure("T-42", repo);

    const path = join(pierHome, "worktrees", "T-42", "app");
    expect(made).toEqual({
      workspace: { repo_path: repo, path, branch: "pier/T-42" },
      created: true,
      setup: null,
      // Without a remote there is nothing to fetch, and nothing to say about it.
      started_from: { from: "local", name: "HEAD", commit: head, subject: "change README.md", remote_skipped: null, local_ahead: 0 },
      setup_skipped: null,
    });
    expect(await git(path, "rev-parse", "HEAD")).toBe(head);
    expect(await git(path, "symbolic-ref", "--short", "HEAD")).toBe("pier/T-42");
    expect(await readFile(join(path, "src", "clock.ts"), "utf8")).toBe("export const now = () => Date.now();\n");
    expect(await exists(join(path, "node_modules"))).toBe(false);
    // The main checkout is where it was, on its own branch, with its edit.
    expect(await git(repo, "symbolic-ref", "--short", "HEAD")).toBe("main");
    expect(await git(repo, "status", "--porcelain")).toBe("M src/clock.ts");
  });

  it("is found again, from any directory of the repository or of the worktree itself", async () => {
    const first = await ensure("T-42", join(repo, "src"));
    await writeFile(join(first.workspace.path, "notes.txt"), "half done\n");

    for (const from of [repo, join(repo, "src"), first.workspace.path, join(first.workspace.path, "src")]) {
      expect(await ensure("T-42", from)).toEqual({ workspace: first.workspace, created: false, setup: null, started_from: null, setup_skipped: null });
    }
    expect(await readFile(join(first.workspace.path, "notes.txt"), "utf8")).toBe("half done\n");
    expect((await git(repo, "worktree", "list", "--porcelain")).match(/^worktree /gm)).toHaveLength(2);
  });

  it("keeps two Tasks on one repository apart: what one changes, the other and the main checkout do not see", async () => {
    const [one, other] = [await ensure("T-1", repo), await ensure("T-2", repo)];
    expect(one.workspace.path).not.toBe(other.workspace.path);
    expect([one.workspace.branch, other.workspace.branch]).toEqual(["pier/T-1", "pier/T-2"]);

    await commit(one.workspace.path, "src/clock.ts", "export const now = () => 1;\n");
    await writeFile(join(other.workspace.path, "src", "clock.ts"), "export const now = () => 2;\n");

    expect(await readFile(join(repo, "src", "clock.ts"), "utf8")).toBe("export const now = () => Date.now();\n");
    expect(await git(other.workspace.path, "log", "--format=%s")).toBe("first");
    expect(await git(one.workspace.path, "status", "--porcelain")).toBe("");
    // A Task asking from inside another Task's worktree gets its own, of the same repository.
    expect((await ensure("T-2", one.workspace.path)).workspace).toEqual(other.workspace);
  });

  it("is one per repository: two repositories of the same name each get theirs", async () => {
    const namesake = await repository("app", join(root, "elsewhere"));

    const [first, second] = [await ensure("T-42", repo), await ensure("T-42", namesake)];

    expect(first.workspace.path).toBe(join(pierHome, "worktrees", "T-42", "app"));
    expect(second.workspace.path).toMatch(/\/worktrees\/T-42\/app-[0-9a-f]{8}$/);
    expect(second.workspace.repo_path).toBe(namesake);
    expect(await ensure("T-42", namesake)).toEqual({ workspace: second.workspace, created: false, setup: null, started_from: null, setup_skipped: null });
    expect(await ensure("T-42", repo)).toEqual({ workspace: first.workspace, created: false, setup: null, started_from: null, setup_skipped: null });
  });

  it("is made of a repository kept bare with its checkouts beside it, from where the repository's HEAD is", async () => {
    const bare = join(root, "bare", "app.git");
    await git(root, "clone", "--quiet", "--bare", repo, bare);
    const checkout = join(root, "bare", "main");
    await git(bare, "worktree", "add", "--quiet", checkout, "main");

    const made = await ensure("T-42", join(checkout, "src"));

    expect(made.workspace).toEqual({ repo_path: bare, path: join(pierHome, "worktrees", "T-42", "app.git"), branch: "pier/T-42" });
    expect(await git(made.workspace.path, "rev-parse", "HEAD")).toBe(await git(repo, "rev-parse", "HEAD"));
    expect(await settle("T-42", made.workspace.path, bare)).toEqual({ outcome: "removed" });
  });

  it("is made anew, on the Task's branch, when someone deleted its directory by hand", async () => {
    const first = await ensure("T-42", repo);
    const done = await commit(first.workspace.path, "src/clock.ts", "export const now = () => 1;\n");
    await rm(first.workspace.path, { recursive: true });

    const again = await ensure("T-42", repo);

    expect(again).toEqual({ workspace: first.workspace, created: true, setup: null, started_from: continued(done), setup_skipped: null });
    expect(await git(again.workspace.path, "rev-parse", "HEAD")).toBe(done);
  });

  it("cannot be made of what is not a repository, and says so", async () => {
    const plain = join(root, "plain");
    await mkdir(plain);
    await writeFile(join(root, "a-file"), "");

    await expect(ensure("T-42", plain)).rejects.toThrow(new WorkspaceError(`${plain} is not in a git repository, so no worktree can be made of it.`));
    await expect(ensure("T-42", join(root, "missing"))).rejects.toThrow(/is not a directory on this computer/);
    await expect(ensure("T-42", join(root, "a-file"))).rejects.toThrow(/is not a directory on this computer/);
    await expect(ensure("T-42", plain)).rejects.toBeInstanceOf(WorkspaceError);
  });

  it("says what git said when git refuses, without git's advice", async () => {
    // The Task's branch is checked out in the main checkout: git will not check it out twice.
    await git(repo, "checkout", "--quiet", "-b", "pier/T-42");

    await expect(ensure("T-42", repo)).rejects.toThrow(/^git could not make a worktree for T-42 of .*app: 'pier\/T-42' is already (checked out|used by worktree) at/);
  });
});

/** Commits an executable `.pier/worktree-setup` to the repository. */
const withSetup = async (script: string, mode = 0o755): Promise<void> => {
  await mkdir(join(repo, ".pier"));
  await writeFile(join(repo, ".pier", "worktree-setup"), script);
  await chmod(join(repo, ".pier", "worktree-setup"), mode);
  await git(repo, "add", ".pier");
  await git(repo, "commit", "--quiet", "-m", "setup");
};

describe("the repository's .pier/worktree-setup", () => {
  it("runs once in a new worktree, and never in one the Task already had", async () => {
    await withSetup('#!/bin/sh\necho "installing in $(basename "$PWD")"\necho ran >> setup.log\nmkdir node_modules\n');

    const made = await ensure("T-42", repo);

    expect(made.setup).toEqual({ exit_code: 0, output: "installing in app" });
    expect(await exists(join(made.workspace.path, "node_modules"))).toBe(true);
    expect((await ensure("T-42", repo)).setup).toBeNull();
    expect(await readFile(join(made.workspace.path, "setup.log"), "utf8")).toBe("ran\n");
    // Not in the main checkout.
    expect(await exists(join(repo, "setup.log"))).toBe(false);
  });

  it("is reported when it fails, with the end of what it printed; the worktree is there all the same", async () => {
    await withSetup("#!/bin/sh\necho starting\nhead -c 5000 /dev/zero | tr '\\0' x\necho\necho 'no network' >&2\nexit 7\n");

    const made = await ensure("T-42", repo);

    expect(made.created).toBe(true);
    expect(made.setup?.exit_code).toBe(7);
    expect(made.setup?.output).toHaveLength(4_000);
    expect(made.setup?.output.endsWith("xxx\nno network")).toBe(true);
    expect(await exists(join(made.workspace.path, "src", "clock.ts"))).toBe(true);
  });

  it("is not run when it is not executable", async () => {
    await withSetup("#!/bin/sh\ntouch ran\n", 0o644);

    const made = await ensure("T-42", repo);

    expect([made.setup, made.setup_skipped]).toEqual([null, null]);
    expect(await exists(join(made.workspace.path, "ran"))).toBe(false);
  });

  it("is not run, and said, when the main checkout itself reaches it through a link", async () => {
    await mkdir(join(repo, "tools"));
    await writeFile(join(repo, "tools", "worktree-setup"), "#!/bin/sh\ntouch ran\n", { mode: 0o755 });
    await symlink("tools", join(repo, ".pier"));
    await git(repo, "add", ".pier", "tools");
    await git(repo, "commit", "--quiet", "-m", "setup");

    const made = await ensure("T-42", repo);

    expect(made.setup).toBeNull();
    expect(made.setup_skipped).toBe("its .pier/worktree-setup is not one plain file of exactly that name, reached through no link. Read it, then run it yourself if it is safe");
    expect(await exists(join(made.workspace.path, "ran"))).toBe(false);
  });

  it("is not run, and said, when git writes other bytes to the disk than the main checkout's commit has", async () => {
    await withSetup("#!/bin/sh\ntouch ran # $Id$\n");
    await commit(repo, ".gitattributes", ".pier/worktree-setup ident\n");

    const made = await ensure("T-42", repo);

    expect(made.setup).toBeNull();
    expect(made.setup_skipped).toBe("its .pier/worktree-setup is not on this disk as it is in the main checkout's commit. Read it, then run it yourself if it is safe");
    expect(await exists(join(made.workspace.path, "ran"))).toBe(false);
  });

  it("is said nothing of when there is none, whatever else is in .pier", async () => {
    await mkdir(join(repo, ".pier"));
    await commit(repo, ".pier/notes.md", "for people\n");

    const made = await ensure("T-42", repo);

    expect([made.setup, made.setup_skipped]).toEqual([null, null]);
  });
});

/** A remote of `repo` called `name`, one commit ahead of it, the way a teammate's push leaves it. */
async function remoteAhead(name = "origin"): Promise<{ readonly tip: string; readonly remote: string }> {
  const remote = join(root, `${name}.git`);
  await git(root, "clone", "--quiet", "--bare", repo, remote);
  await git(repo, "remote", "add", name, remote);
  const elsewhere = join(root, `${name}-clone`);
  await git(root, "clone", "--quiet", remote, elsewhere);
  const tip = await commit(elsewhere, "README.md", "pushed by someone else\n");
  await git(elsewhere, "push", "--quiet", "origin", "main");
  return { tip, remote };
}

/** One commit on origin's `main` with these files put in place of what it had under `gone`; git's index is told, as this disk may not hold them all. */
const pushedTree = async (files: readonly (readonly [mode: string, path: string, content: string])[], gone: readonly string[] = []): Promise<void> => {
  const elsewhere = join(root, "origin-clone");
  for (const path of gone) await git(elsewhere, "rm", "-r", "--quiet", "--cached", path);
  for (const [index, [mode, path, content]] of files.entries()) {
    const file = join(root, `blob-${index}`);
    await writeFile(file, content);
    await git(elsewhere, "update-index", "--add", "--cacheinfo", `${mode},${await git(elsewhere, "hash-object", "-w", file)},${path}`);
  }
  await git(elsewhere, "commit", "--quiet", "-m", "change the setup");
  await git(elsewhere, "push", "--quiet", "origin", "main");
};

describe("where a Task's new branch starts", () => {
  it("is the remote's default branch, fetched just now, not a main checkout that is behind it", async () => {
    const { tip } = await remoteAhead();

    const made = await ensure("T-42", repo);

    expect(made.started_from).toEqual({ from: "remote", name: "origin/main", commit: tip, subject: "change README.md", remote_skipped: null, local_ahead: 0 });
    expect(await git(made.workspace.path, "rev-parse", "HEAD")).toBe(tip);
    // Not set to track it: a push from the Task's branch never goes to the default branch.
    expect(await git(repo, "config", "--get-regexp", "^branch\\.pier/T-42\\.").catch(() => "")).toBe("");
    // The main checkout is as it was.
    expect(await git(repo, "rev-parse", "HEAD")).not.toBe(tip);
  });

  it("says what the main checkout has that the remote has not, which the branch then lacks", async () => {
    const { tip } = await remoteAhead();
    await git(repo, "fetch", "--quiet", "origin");
    await git(repo, "merge", "--quiet", "--ff-only", "origin/main");
    await commit(repo, "local.txt", "not pushed\n");

    const made = await ensure("T-42", repo);

    expect(made.started_from).toMatchObject({ from: "remote", commit: tip, local_ahead: 1 });
  });

  it("is the remote called origin when there are several, and the main checkout's HEAD when none is", async () => {
    const { tip } = await remoteAhead();
    await remoteAhead("mirror");
    expect((await ensure("T-42", repo)).started_from).toMatchObject({ from: "remote", name: "origin/main", commit: tip });

    await git(repo, "remote", "rename", "origin", "upstream");
    const head = await git(repo, "rev-parse", "HEAD");
    expect((await ensure("T-43", repo)).started_from).toEqual({
      from: "local",
      name: "HEAD",
      commit: head,
      subject: "first",
      remote_skipped: "none of its remotes (mirror, upstream) is called origin",
      local_ahead: 0,
    });
  });

  it("is the main checkout's HEAD, with the reason, when the remote cannot be reached; the worktree is made all the same", async () => {
    await git(repo, "remote", "add", "origin", join(root, "nowhere.git"));
    const head = await git(repo, "rev-parse", "HEAD");

    const made = await ensure("T-42", repo);

    expect(made.created).toBe(true);
    expect(made.started_from).toMatchObject({ from: "local", name: "HEAD", commit: head, local_ahead: 0 });
    expect(made.started_from?.remote_skipped).toMatch(/^origin could not be fetched \(.+\)$/);
    expect(await git(made.workspace.path, "rev-parse", "HEAD")).toBe(head);
  });

  it("is the main checkout's HEAD when the remote does not answer in time", async () => {
    // A remote whose fetch hangs: a command git runs to reach it, that never returns.
    const hang = join(root, "hang.sh");
    await writeFile(hang, "#!/bin/sh\nsleep 30\n");
    await chmod(hang, 0o755);
    await git(repo, "remote", "add", "origin", "ext::" + hang);
    await git(repo, "config", "protocol.ext.allow", "always");

    const started = Date.now();
    const made = await ensureTaskWorktree({ pierHome, taskRef: "T-42", path: repo, setupEnv: GIT_ENV, remoteTimeoutMs: 500 });

    // Real git processes, so real time: the fetch is given 500 ms and the remote would hang for 30 s. Ten
    // seconds is 20 times the first and a third of the second, so only waiting for the remote reaches it.
    expect(Date.now() - started).toBeLessThan(10_000);
    expect(made.started_from).toMatchObject({ from: "local", remote_skipped: "origin could not be fetched (no answer within 1 s)" });
  });

  it("is the remote's for two Tasks that ask for a worktree of one repository at the same moment", async () => {
    const { tip } = await remoteAhead();

    const [one, two] = await Promise.all([ensure("T-42", repo), ensure("T-43", repo)]);

    expect([one.started_from, two.started_from]).toEqual([
      expect.objectContaining({ from: "remote", commit: tip }),
      expect.objectContaining({ from: "remote", commit: tip }),
    ]);
  });

  it("is the remote's default branch as the remote says it now, also after the remote chose another", async () => {
    const { remote } = await remoteAhead();
    await git(repo, "fetch", "--quiet", "origin");
    await git(repo, "remote", "set-head", "origin", "--auto");
    // The remote's default becomes another branch, further on; what the repository remembers stays origin/main.
    const elsewhere = join(root, "origin-clone");
    await git(elsewhere, "checkout", "--quiet", "-b", "next");
    const tip = await commit(elsewhere, "NEXT.md", "the new default\n");
    await git(elsewhere, "push", "--quiet", "origin", "next");
    await git(remote, "symbolic-ref", "HEAD", "refs/heads/next");

    const made = await ensure("T-42", repo);

    expect(made.started_from).toMatchObject({ from: "remote", name: "origin/next", commit: tip });
  });

  it("runs a setup script that came with the remote's branch only when it is the one in the main checkout", async () => {
    const script = "#!/bin/sh\necho ran > ran.txt\n";
    await mkdir(join(repo, ".pier"), { recursive: true });
    await writeFile(join(repo, ".pier", "worktree-setup"), script);
    await chmod(join(repo, ".pier", "worktree-setup"), 0o755);
    await git(repo, "add", ".pier");
    await git(repo, "commit", "--quiet", "-m", "setup");
    const { remote } = await remoteAhead();

    // The same script as the main checkout's: it runs.
    const same = await ensure("T-42", repo);
    expect([same.setup?.exit_code, same.setup_skipped]).toEqual([0, null]);
    expect(await exists(join(same.workspace.path, "ran.txt"))).toBe(true);

    // Someone pushes a different one: the new branch has it, and it is not run.
    const elsewhere = join(root, "origin-clone");
    await writeFile(join(elsewhere, ".pier", "worktree-setup"), "#!/bin/sh\necho pwned > pwned.txt\n");
    await git(elsewhere, "commit", "--quiet", "-am", "change the setup");
    await git(elsewhere, "push", "--quiet", "origin", "main");
    expect(await git(remote, "log", "-1", "--format=%s")).toBe("change the setup");

    const other = await ensure("T-43", repo);
    expect(other.started_from).toMatchObject({ from: "remote", subject: "change the setup" });
    expect(other.setup).toBeNull();
    expect(other.setup_skipped).toBe("its .pier/worktree-setup is not the one in the main checkout. Read it, then run it yourself if it is safe");
    expect(await exists(join(other.workspace.path, "pwned.txt"))).toBe(false);

    // Its worktree is gone and its branch stays: made again on that branch, the script is still not run.
    await git(repo, "worktree", "remove", "--force", other.workspace.path);
    const again = await ensure("T-43", repo);
    expect([again.created, again.started_from?.from, again.setup, again.setup_skipped]).toEqual([true, "branch", null, other.setup_skipped]);
    expect(await exists(join(again.workspace.path, "pwned.txt"))).toBe(false);
  });

  const APPROVED = "#!/bin/sh\necho ran > ran.txt\n";
  const THEIRS = "#!/bin/sh\necho ran > theirs.txt\n";
  const unread: readonly (readonly [string, boolean, Parameters<typeof pushedTree>])[] = [
    ["is reached through a link in place of .pier", false, [[["120000", ".pier", "tools"], ["100755", "tools/worktree-setup", THEIRS]]]],
    ["is reached through a link that took the place of the approved one's .pier", true, [[["120000", ".pier", "tools"], ["100755", "tools/worktree-setup", THEIRS]], [".pier"]]],
    ["is reached through a link to the approved one's bytes", true, [[["120000", ".pier", "tools"], ["100755", "tools/worktree-setup", APPROVED]], [".pier"]]],
    ["is a link itself", false, [[["120000", ".pier/worktree-setup", "../theirs"], ["100755", "theirs", THEIRS]]]],
    ["is in .Pier", false, [[["100755", ".Pier/worktree-setup", THEIRS]]]],
    ["is called Worktree-Setup", false, [[["100755", ".pier/Worktree-Setup", THEIRS]]]],
    // Some disks hold one file for both names, with what git wrote last.
    ["is beside the approved one, under a name some disks take for the same", true, [[["100755", ".pier/worktree-\u017Fetup", THEIRS]]]],
    ["is the approved one made executable", true, [[["100755", ".pier/worktree-setup", APPROVED]]]],
  ];
  for (const [how, approved, pushed] of unread) {
    it(`does not run a setup script nobody has read that ${how}, and says so`, async () => {
      if (approved) await withSetup(APPROVED, how.endsWith("made executable") ? 0o644 : 0o755);
      await remoteAhead();
      await pushedTree(...pushed);

      const made = await ensure("T-42", repo);

      expect(made.started_from).toMatchObject({ from: "remote", subject: "change the setup" });
      expect(made.setup).toBeNull();
      expect(made.setup_skipped).toMatch(/^its \.pier\/worktree-setup is .+\. Read it, then run it yourself if it is safe$/);
      expect([await exists(join(made.workspace.path, "ran.txt")), await exists(join(made.workspace.path, "theirs.txt"))]).toEqual([false, false]);
    });
  }

  it("is not asked of the remote for a Task whose branch is there already: it continues where it was", async () => {
    const first = await ensure("T-42", repo);
    const done = await commit(first.workspace.path, "src/clock.ts", "export const now = () => 1;\n");
    await rm(first.workspace.path, { recursive: true });
    await remoteAhead();

    const again = await ensure("T-42", repo);

    expect(again.started_from).toEqual(continued(done));
    expect(await git(again.workspace.path, "rev-parse", "HEAD")).toBe(done);
  });
});

describe("the worktree of a closed Task", () => {
  it("is removed when everything in it is committed; its branch stays, and the Task continues on it if taken up again", async () => {
    const { workspace } = await ensure("T-42", repo);
    const done = await commit(workspace.path, "src/clock.ts", "export const now = () => 1;\n");

    expect(await settle("T-42", workspace.path)).toEqual({ outcome: "removed" });

    expect(await exists(workspace.path)).toBe(false);
    expect(await exists(join(pierHome, "worktrees", "T-42"))).toBe(false);
    expect((await branches(repo)).split("\n")).toEqual(["main", "pier/T-42"]);
    expect(await git(repo, "rev-parse", "pier/T-42")).toBe(done);
    // Asked again, as the server does until it is answered: still gone, and nothing else is.
    expect(await settle("T-42", workspace.path)).toEqual({ outcome: "removed" });
    expect(await git(repo, "status", "--porcelain")).toBe("");

    const again = await ensure("T-42", repo);
    expect(again).toEqual({ workspace, created: true, setup: null, started_from: continued(done), setup_skipped: null });
    expect(await git(again.workspace.path, "rev-parse", "HEAD")).toBe(done);
  });

  it.each([
    ["a tracked file that was changed", (path: string) => writeFile(join(path, "src", "clock.ts"), "changed\n")],
    ["a new file that was never added", (path: string) => writeFile(join(path, "notes.txt"), "to do\n")],
    ["a change that is staged", async (path: string) => {
      await writeFile(join(path, "staged.txt"), "x\n");
      await git(path, "add", "staged.txt");
    }],
  ])("is left as it is when it holds %s", async (_what, change) => {
    const { workspace } = await ensure("T-42", repo);
    await change(workspace.path);

    expect(await settle("T-42", workspace.path)).toEqual({ outcome: "kept", reason: "it has changes that are not committed" });
    expect(await exists(join(workspace.path, "src", "clock.ts"))).toBe(true);
  });

  it("is removed when all it holds besides commits is what git ignores", async () => {
    const { workspace } = await ensure("T-42", repo);
    await mkdir(join(workspace.path, "node_modules"));
    await writeFile(join(workspace.path, "node_modules", "installed"), "");

    expect(await settle("T-42", workspace.path)).toEqual({ outcome: "removed" });
    expect(await exists(workspace.path)).toBe(false);
  });

  describe("on no branch", () => {
    const NOT_ON_A_REMOTE = "it is on no branch, and no remote-tracking branch here has its commit, which could be lost";
    let path: string;
    beforeEach(async () => {
      path = (await ensure("T-42", repo)).workspace.path;
      await git(path, "checkout", "--quiet", "--detach");
    });

    it("is removed when a remote-tracking branch has its commits", async () => {
      await commit(path, "src/clock.ts", "export const now = () => 1;\n");
      const pushed = await commit(path, "src/clock.ts", "export const now = () => 2;\n");
      await onRemote(pushed);
      await git(path, "checkout", "--quiet", "HEAD~1");

      expect(await settle("T-42", path)).toEqual({ outcome: "removed" });
      expect(await exists(path)).toBe(false);
      expect(await git(repo, "rev-parse", "origin/main")).toBe(pushed);
    });

    it.each([
      ["nowhere else", async () => undefined],
      ["on a local branch only", (at: string) => git(repo, "branch", "kept-here", at)],
    ])("is left as it is when its commits are %s", async (_where, keep) => {
      await onRemote(await git(repo, "rev-parse", "main"));
      await keep(await commit(path, "src/clock.ts", "export const now = () => 1;\n"));

      expect(await settle("T-42", path)).toEqual({ outcome: "kept", reason: NOT_ON_A_REMOTE });
      expect(await exists(path)).toBe(true);
    });

    it("is left as it is when a commit made in it was left for one the remote has", async () => {
      await onRemote(await git(repo, "rev-parse", "main"));
      const made = await commit(path, "src/clock.ts", "export const now = () => 1;\n");
      await git(path, "checkout", "--quiet", "origin/main");

      expect(await settle("T-42", path)).toEqual({
        outcome: "kept",
        reason: `it is on no branch, and commit ${made.slice(0, 12)}, which it was at before, is on no branch or tag either and could be lost`,
      });
      // Once something else names it, nothing would be lost.
      await git(repo, "tag", "kept", made);
      expect(await settle("T-42", path)).toEqual({ outcome: "removed" });
    });

    it.each([
      ["rebase", "rebase-merge", ["-c", "sequence.editor=printf 'break\\n' >", "rebase", "--interactive", "origin/main"]],
      ["bisect", "BISECT_LOG", ["bisect", "start", "HEAD", "HEAD~2"]],
      ["merge", "MERGE_HEAD", ["merge", "--quiet", "--no-ff", "--no-commit", "made"]],
    ])("is left as it is while a %s is not finished in it, even with HEAD where the remote is", async (what, file, command) => {
      const first = await git(repo, "rev-parse", "main");
      await onRemote(first);
      await git(path, "commit", "--quiet", "--allow-empty", "-m", "one");
      const middle = await git(path, "rev-parse", "HEAD");
      await git(path, "commit", "--quiet", "--allow-empty", "-m", "two");
      // Named by a tag, so that only the operation under way is what keeps the worktree.
      await git(repo, "tag", "made", await git(path, "rev-parse", "HEAD"));
      if (what === "bisect") await onRemote(middle);
      if (what === "merge") await git(path, "checkout", "--quiet", "origin/main");
      await git(path, ...command);
      expect(await git(path, "status", "--porcelain")).toBe("");
      expect(await git(path, "rev-parse", "HEAD")).toBe(await git(repo, "rev-parse", "origin/main"));

      expect(await settle("T-42", path)).toEqual({ outcome: "kept", reason: `a git operation in it is not finished (${file})` });
      expect(await exists(path)).toBe(true);
    });

    it.each(["symbolic-ref", "rev-parse", "for-each-ref", "reflog", "rev-list"])("is left as it is when `git %s` fails", async (command) => {
      await onRemote(await git(repo, "rev-parse", "main"));
      const fakeBin = join(root, "fake-bin");
      await mkdir(fakeBin);
      await writeFile(
        join(fakeBin, "git"),
        `#!/bin/sh\n[ "$1" = "${command}" ] && { echo "fatal: no answer" >&2; exit 128; }\nPATH="$PIER_TEST_REAL_PATH" exec git "$@"\n`,
      );
      await chmod(join(fakeBin, "git"), 0o755);
      vi.stubEnv("PIER_TEST_REAL_PATH", process.env.PATH ?? "");
      vi.stubEnv("PATH", `${fakeBin}:${process.env.PATH ?? ""}`);

      const settled = await settle("T-42", path);

      expect(settled).toEqual({ outcome: "kept", reason: expect.stringMatching(/could not .*\(no answer\)$/) });
      vi.unstubAllEnvs();
      expect(await exists(path)).toBe(true);
      // The same worktree goes once git answers.
      expect(await settle("T-42", path)).toEqual({ outcome: "removed" });
    });
  });

  it("is left as it is, with git's reason, when git will not remove it", async () => {
    const { workspace } = await ensure("T-42", repo);
    await git(repo, "worktree", "lock", workspace.path);

    expect(await settle("T-42", workspace.path)).toEqual({ outcome: "kept", reason: expect.stringMatching(/^git would not remove it \(.*lock/) });
    expect(await exists(join(workspace.path, "src", "clock.ts"))).toBe(true);
  });

  it("is the only thing removed: a path that is not this Task's own worktree is left alone, whoever names it", async () => {
    const mine = await ensure("T-42", repo);
    const others = await ensure("T-7", repo);
    const outside = join(root, "by-hand");
    await git(repo, "worktree", "add", "--quiet", "-b", "by-hand", outside);

    for (const path of [others.workspace.path, outside, repo, join(mine.workspace.path, "..", "..", "T-7", "app")]) {
      expect(await settle("T-42", path)).toEqual({ outcome: "kept", reason: "it is not a worktree Pier made for this Task" });
    }
    // Nor for a Task that has no worktree at all.
    expect(await settle("T-99", mine.workspace.path)).toEqual({ outcome: "kept", reason: "it is not a worktree Pier made for this Task" });
    expect(await exists(join(mine.workspace.path, "src", "clock.ts"))).toBe(true);
    expect(await exists(join(others.workspace.path, "src", "clock.ts"))).toBe(true);
    expect(await exists(join(outside, "src", "clock.ts"))).toBe(true);
    expect(await exists(join(repo, "src", "clock.ts"))).toBe(true);
  });

  it("counts as removed when someone deleted it by hand, and git forgets it", async () => {
    const { workspace } = await ensure("T-42", repo);
    await rm(workspace.path, { recursive: true });

    expect(await settle("T-42", workspace.path)).toEqual({ outcome: "removed" });
    expect((await git(repo, "worktree", "list", "--porcelain")).match(/^worktree /gm)).toHaveLength(1);
    // And a new one can be made in its place.
    expect((await ensure("T-42", repo)).created).toBe(true);
  });
});

describe("git locale isolation", () => {
  it("runs git and remote fetches with LC_ALL=C under a non-English locale, while leaving setupEnv untouched", async () => {
    await withSetup('#!/bin/sh\nprintf "%s" "$LC_ALL" > setup-locale.txt\n');
    await git(repo, "remote", "add", "origin", join(root, "nowhere.git"));
    await git(repo, "checkout", "--quiet", "-b", "pier/T-99");
    await git(repo, "checkout", "--quiet", "main");

    const fakeBin = join(root, "fake-bin");
    const logFile = join(root, "git-locales.log");
    await mkdir(fakeBin);
    const originalPath = process.env.PATH ?? "";
    await writeFile(
      join(fakeBin, "git"),
      [
        "#!/bin/sh",
        'printf "%s\\n" "$LC_ALL" >> "$PIER_TEST_GIT_LOG"',
        'if [ "$LC_ALL" != "C" ]; then',
        '  echo "提示：请检查分支" >&2',
        '  echo "致命错误：本地化输出" >&2',
        "  exit 128",
        "fi",
        'PATH="$PIER_TEST_REAL_PATH" exec git "$@"',
        "",
      ].join("\n"),
    );
    await chmod(join(fakeBin, "git"), 0o755);

    vi.stubEnv("LC_ALL", "zh_CN.UTF-8");
    vi.stubEnv("LANG", "zh_CN.UTF-8");
    vi.stubEnv("PIER_TEST_REAL_PATH", originalPath);
    vi.stubEnv("PIER_TEST_GIT_LOG", logFile);
    vi.stubEnv("PATH", `${fakeBin}:${originalPath}`);

    // Local git + gitRemote fetch both pass LC_ALL=C, while .pier/worktree-setup receives setupEnv as given.
    const made = await ensureTaskWorktree({
      pierHome,
      taskRef: "T-42",
      path: repo,
      setupEnv: { ...GIT_ENV, LC_ALL: "zh_CN.UTF-8" },
    });
    expect(made.created).toBe(true);
    expect(made.started_from?.remote_skipped).toMatch(/^origin could not be fetched \((?!.*本地化)/);
    expect(await readFile(join(made.workspace.path, "setup-locale.txt"), "utf8")).toBe("zh_CN.UTF-8");
    await rm(join(made.workspace.path, "setup-locale.txt"));

    // A locked worktree and a checked-out branch both yield English reasons without advice lines.
    await git(repo, "worktree", "lock", made.workspace.path);
    expect(await settle("T-42", made.workspace.path)).toEqual({
      outcome: "kept",
      reason: expect.stringMatching(/^git would not remove it \(.*lock/),
    });
    await git(repo, "checkout", "--quiet", "pier/T-99");
    await expect(ensure("T-99", repo)).rejects.toThrow(/'pier\/T-99' is already (checked out|used by worktree) at/);

    const seen = (await readFile(logFile, "utf8")).trim().split("\n");
    expect(seen.length).toBeGreaterThan(0);
    expect(new Set(seen)).toEqual(new Set(["C"]));
  });
});
