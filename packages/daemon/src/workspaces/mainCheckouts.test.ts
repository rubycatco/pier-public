import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readdir, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { keptRepositories, type KeptRepository } from "../runtime/signalSandbox.ts";
import { catchUpMainCheckout, followMainCheckouts, runGit, type CaughtUp, type Git } from "./mainCheckouts.ts";
import { settleTaskWorktree } from "./taskWorktree.ts";
import { commitFile, git, makeRepository } from "./testing.ts";

let root: string;
/** The main checkout, on `main`, with `origin`, which someone else pushed to since. */
let repo: string;
let elsewhere: string;
let kept: KeptRepository;
/** Where the main checkout's `main` and HEAD start. */
let start: string;

beforeEach(async () => {
  // What the module runs git with is the process's environment: none of the machine's settings.
  vi.stubEnv("GIT_CONFIG_GLOBAL", "/dev/null");
  vi.stubEnv("GIT_CONFIG_SYSTEM", "/dev/null");
  // As git prints paths: with symbolic links resolved (on macOS the temporary directory is one).
  root = await realpath(await mkdtemp(join(tmpdir(), "pier-main-checkout-")));
  repo = await makeRepository(join(root, "app"));
  await git(root, "clone", "--quiet", "--bare", repo, join(root, "origin.git"));
  await git(repo, "remote", "add", "origin", join(root, "origin.git"));
  await git(repo, "fetch", "--quiet", "origin");
  elsewhere = join(root, "elsewhere");
  await git(root, "clone", "--quiet", join(root, "origin.git"), elsewhere);
  kept = { gitDir: join(repo, ".git"), bare: false, checkout: repo };
  start = await git(repo, "rev-parse", "HEAD");
});
afterEach(async () => {
  vi.unstubAllEnvs();
  await rm(root, { recursive: true, force: true });
});

/** Commits `file` elsewhere and pushes it to origin's `main`; resolves to the commit. */
async function pushed(file: string, content: string): Promise<string> {
  await mkdir(dirname(join(elsewhere, file)), { recursive: true });
  const tip = await commitFile(elsewhere, file, content);
  await git(elsewhere, "push", "--quiet", "origin", "main");
  return tip;
}

/** The same for a symbolic link. */
async function pushedLink(link: string, target: string): Promise<void> {
  await symlink(target, join(elsewhere, link));
  await git(elsewhere, "add", link);
  await git(elsewhere, "commit", "--quiet", "-m", `link ${link}`);
  await git(elsewhere, "push", "--quiet", "origin", "main");
}

/** All of the main checkout that a fast-forward would change, and how git sees it. */
async function lookAt(): Promise<Record<string, string>> {
  return {
    head: await git(repo, "rev-parse", "HEAD"),
    on: await git(repo, "symbolic-ref", "--quiet", "HEAD").catch(() => "no branch"),
    main: await git(repo, "rev-parse", "refs/heads/main"),
    index: createHash("sha256")
      .update(await readFile(join(repo, ".git", "index")))
      .digest("hex"),
    status: await git(repo, "status", "--porcelain"),
    readme: await readFile(join(repo, "README.md"), "utf8").catch(() => "none"),
  };
}

const catchUp = (options: Parameters<typeof catchUpMainCheckout>[1] = {}): Promise<CaughtUp> => catchUpMainCheckout(kept, options);
const moved = (to: string, finished = false): CaughtUp => ({ outcome: "moved", from: start, to, finished });
const lastMove = () => git(repo, "reflog", "-1", "--format=%gs", "HEAD");

/** git as the module runs it, but `before` runs first when it is asked for `command`, and `after` once it answered. */
const around =
  (command: string, before: () => Promise<unknown>, after: () => Promise<unknown> = async () => undefined): Git =>
  async (cwd, args, limits) => {
    const asked = args.includes(command);
    if (asked) await before();
    const finished = await runGit(cwd, args, limits);
    if (asked) await after();
    return finished;
  };

describe("the main checkout of a repository kept from Runs, moved on (T-1258)", () => {
  it("is moved on to origin's default branch, fetched first, when it is on that branch with nothing changed and only behind", async () => {
    await writeFile(join(repo, "notes.txt"), "not tracked\n");
    const tip = await pushed("README.md", "from elsewhere\n");

    expect(await catchUp()).toEqual(moved(tip));
    expect(await lookAt()).toMatchObject({ head: tip, on: "refs/heads/main", main: tip, status: "?? notes.txt", readme: "from elsewhere\n" });
    expect(await lastMove()).toBe(`merge ${tip}: Fast-forward`);
    expect(await catchUp()).toEqual({ outcome: "left", why: "it is where origin's default branch is" });
  });

  it("is moved on, not squashed, when the owner set the branch to merge with --squash", async () => {
    await git(repo, "config", "branch.main.mergeOptions", "--squash");
    const tip = await pushed("README.md", "from elsewhere\n");

    expect(await catchUp()).toEqual(moved(tip));
    expect(await lookAt()).toMatchObject({ head: tip, on: "refs/heads/main", main: tip, status: "" });
  });

  const leaving: readonly (readonly [string, () => Promise<unknown>])[] = [
    ["without a remote called origin", () => git(repo, "remote", "rename", "origin", "upstream")],
    ["when origin cannot be reached", () => git(repo, "remote", "set-url", "origin", join(root, "gone.git"))],
    ["when its copy of origin's default branch does not come to where origin says", () => git(repo, "config", "remote.origin.fetch", "+refs/heads/none:refs/remotes/origin/none")],
    [
      "when origin's default branch is another",
      async () => {
        await git(join(root, "origin.git"), "branch", "trunk", "main");
        await git(join(root, "origin.git"), "symbolic-ref", "HEAD", "refs/heads/trunk");
      },
    ],
    ["on no branch", () => git(repo, "checkout", "--quiet", "--detach")],
    ["on another branch", () => git(repo, "checkout", "--quiet", "-b", "feature")],
    ["with a tracked file changed", () => writeFile(join(repo, "src", "clock.ts"), "export const now = () => 0;\n")],
    ["with a change staged", () => writeFile(join(repo, "new.txt"), "staged\n").then(() => git(repo, "add", "new.txt"))],
    ...["index.lock", "HEAD.lock", "refs/heads/main.lock", "packed-refs.lock", "MERGE_HEAD", "rebase-merge"].map(
      (name) => [`while git holds or works with ${name}`, () => (name === "rebase-merge" ? mkdir(join(repo, ".git", name)) : writeFile(join(repo, ".git", name), ""))] as const,
    ),
    ["with a commit origin has not", () => commitFile(repo, "local.txt", "mine\n")],
    ["when moving on would change .pier/worktree-setup", () => pushed(".pier/worktree-setup", "#!/bin/sh\necho set up\n")],
    ["when moving on would put a link in place of .pier", () => pushedLink(".pier", "src")],
    ["when moving on would bring .Pier/worktree-setup", () => pushed(".Pier/worktree-setup", "#!/bin/sh\necho set up\n")],
  ];
  for (const [situation, arrange] of leaving) {
    it(`is left as it is ${situation}`, async () => {
      await pushed("README.md", "from elsewhere\n");
      await arrange();
      const before = await lookAt();

      expect(await catchUp()).toMatchObject({ outcome: "left" });
      expect(await lookAt()).toEqual(before);
    });
  }

  it("is left as it is when moving on would overwrite an ignored file, which keeps what it had", async () => {
    await mkdir(join(elsewhere, "node_modules"));
    await writeFile(join(elsewhere, "node_modules", "tool.js"), "theirs\n");
    await git(elsewhere, "add", "--force", "node_modules/tool.js");
    await git(elsewhere, "commit", "--quiet", "-m", "vendor a tool");
    await git(elsewhere, "push", "--quiet", "origin", "main");
    await mkdir(join(repo, "node_modules"));
    await writeFile(join(repo, "node_modules", "tool.js"), "mine\n");
    const before = await lookAt();

    expect(await catchUp()).toMatchObject({ outcome: "failed", why: expect.stringContaining("would be overwritten") });
    expect(await lookAt()).toEqual(before);
    expect(await readFile(join(repo, "node_modules", "tool.js"), "utf8")).toBe("mine\n");
  });

  it("is looked at again just before the merge, and left when it moved to another branch meanwhile", async () => {
    await pushed("README.md", "from elsewhere\n");
    const wrapped = around("merge-base", () => runGit(repo, ["checkout", "--quiet", "-b", "other"]));

    expect(await catchUp({ git: wrapped })).toEqual({ outcome: "left", why: "it moved while it was looked at" });
    expect(await lookAt()).toMatchObject({ head: start, on: "refs/heads/other", main: start, status: "" });
  });

  it("is finished when git stopped before moving the branch, whose lock someone held that moment: that branch alone is moved", async () => {
    const tip = await pushed("README.md", "from elsewhere\n");
    const lock = join(repo, ".git", "refs", "heads", "main.lock");
    const wrapped = around(
      "merge",
      () => writeFile(lock, ""),
      () => rm(lock),
    );

    expect(await catchUp({ git: wrapped })).toEqual(moved(tip, true));
    expect(await lookAt()).toMatchObject({ head: tip, on: "refs/heads/main", main: tip, status: "", readme: "from elsewhere\n" });
    expect(await lastMove()).toBe(`merge ${tip}: Fast-forward`);
  });

  it("moves, finishing, the branch git stopped on, never another that HEAD went to that moment", async () => {
    const tip = await pushed("README.md", "from elsewhere\n");
    const lock = join(repo, ".git", "refs", "heads", "main.lock");
    const wrapped = around("merge", () => writeFile(lock, ""), () => rm(lock));
    const switching: Git = (cwd, args, limits) =>
      args.includes("update-ref") ? runGit(repo, ["branch", "other"]).then(() => runGit(repo, ["symbolic-ref", "HEAD", "refs/heads/other"])).then(() => wrapped(cwd, args, limits)) : wrapped(cwd, args, limits);

    expect(await catchUp({ git: switching })).toEqual(moved(tip, true));
    expect(await lookAt()).toMatchObject({ head: start, on: "refs/heads/other", main: tip });
  });

  const meanwhile: readonly (readonly [string, () => Promise<unknown>, string])[] = [
    ["is on another branch at the same commit", () => runGit(repo, ["branch", "other"]).then(() => runGit(repo, ["symbolic-ref", "HEAD", "refs/heads/other"])), "refs/heads/other"],
    ["is on no branch", () => runGit(repo, ["update-ref", "--no-deref", "HEAD", "HEAD"]), "no branch"],
  ];
  for (const [situation, arrange, on] of meanwhile) {
    it(`is not finished when git stopped before moving the branch and HEAD ${situation} by then: what git left stays`, async () => {
      const tip = await pushed("README.md", "from elsewhere\n");
      const lock = join(repo, ".git", "refs", "heads", "main.lock");
      const wrapped = around(
        "merge",
        () => writeFile(lock, ""),
        () => rm(lock).then(arrange),
      );

      expect(await catchUp({ git: wrapped })).toMatchObject({ outcome: "failed", why: expect.stringContaining("HEAD is not where it was") });
      expect(await lookAt()).toMatchObject({ head: start, on, main: start, readme: "from elsewhere\n" });
      // The index and files are the new commit's, as git left them; nothing reset them.
      expect((await runGit(repo, ["diff", "--cached", "--quiet", tip])).code).toBe(0);
    });
  }

  it("ends at origin's tip, moved once, when two move it at the same time, with no lock left behind", async () => {
    const tip = await pushed("README.md", "from elsewhere\n");
    await git(repo, "fetch", "--quiet", "origin");

    const both = await Promise.all([catchUp(), catchUp()]);
    expect(both.some((done) => done.outcome === "moved")).toBe(true);
    expect(await lookAt()).toMatchObject({ head: tip, on: "refs/heads/main", main: tip, status: "" });
    expect((await git(repo, "reflog", "--format=%gs", "HEAD")).split("\n").filter((line) => line.endsWith("Fast-forward"))).toHaveLength(1);
    expect((await readdir(join(repo, ".git"), { recursive: true })).filter((name) => name.endsWith(".lock"))).toEqual([]);
  });

  it("is left when the repository is bare or its checkout is not known", async () => {
    expect(await catchUpMainCheckout({ gitDir: join(root, "origin.git"), bare: true })).toMatchObject({ outcome: "left" });
    expect(await catchUpMainCheckout({ gitDir: join(repo, ".git"), bare: false })).toMatchObject({ outcome: "left" });
  });

  it("is left when the checkout named is not that repository's main checkout", async () => {
    await pushed("README.md", "from elsewhere\n");
    const other = await makeRepository(join(root, "other"));

    expect(await catchUpMainCheckout({ ...kept, checkout: other })).toEqual({ outcome: "left", why: "it is no longer the repository's main checkout" });
    expect(await git(repo, "rev-parse", "HEAD")).toBe(start);
  });
});

describe("following the main checkouts kept from Runs (T-1258)", () => {
  let pierHome: string;
  let worktree: string;
  beforeEach(async () => {
    pierHome = join(root, "pier");
    worktree = join(pierHome, "worktrees", "T-1", "app");
    await git(repo, "worktree", "add", "--quiet", "-b", "pier/T-1", worktree);
  });
  const settle = () => settleTaskWorktree({ pierHome, taskRef: "T-1", repoPath: repo, path: worktree });

  it("moves them on as the daemon starts, and a repository again once its last Task worktree is settled", async () => {
    const first = await pushed("README.md", "first\n");
    const follow = followMainCheckouts({ pierHome, sandboxed: true });
    await vi.waitFor(async () => expect(await git(repo, "rev-parse", "HEAD")).toBe(first), { timeout: 10_000 });

    const second = await pushed("README.md", "second\n");
    expect(await follow.settling(worktree, settle)).toEqual({ outcome: "removed" });
    // The repository has no Task worktree left, so no round would find it any more.
    expect(await keptRepositories(pierHome)).toEqual([]);
    await vi.waitFor(async () => expect(await git(repo, "rev-parse", "HEAD")).toBe(second), { timeout: 10_000 });
    await follow.close();
  });

  it("checks a settled worktree's repository after the check under way, not instead of it, and nothing once closed", async () => {
    const checked: KeptRepository[] = [];
    const first = Promise.withResolvers<CaughtUp>();
    const scripted = async (repository: KeptRepository): Promise<CaughtUp> => {
      checked.push(repository);
      return checked.length === 1 ? first.promise : { outcome: "left", why: "test" };
    };
    const follow = followMainCheckouts({ pierHome, sandboxed: true, catchUp: scripted });
    await vi.waitFor(() => expect(checked).toHaveLength(1));

    await follow.settling(worktree, settle);
    expect(checked).toHaveLength(1);
    first.resolve({ outcome: "left", why: "test" });
    await vi.waitFor(() => expect(checked).toEqual([kept, kept]));

    await follow.close();
    await git(repo, "worktree", "add", "--quiet", "-b", "pier/T-2", join(pierHome, "worktrees", "T-2", "app"));
    expect(await follow.settling(join(pierHome, "worktrees", "T-2", "app"), async () => "settled")).toBe("settled");
    expect(checked).toHaveLength(2);
  });

  it("waits, closing, for a check under way, and stops asking remotes", async () => {
    const asked = Promise.withResolvers<AbortSignal>();
    const finish = Promise.withResolvers<CaughtUp>();
    const follow = followMainCheckouts({
      pierHome,
      sandboxed: true,
      catchUp: (_repository, options) => {
        asked.resolve(options?.signal ?? new AbortController().signal);
        return finish.promise;
      },
    });
    const signal = await asked.promise;
    let closed = false;
    const closing = follow.close().then(() => (closed = true));

    expect(signal.aborted).toBe(true);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(closed).toBe(false);
    finish.resolve({ outcome: "left", why: "test" });
    await closing;
  });

  it("does nothing where Runs have no sandbox", async () => {
    const scripted = vi.fn();
    const follow = followMainCheckouts({ pierHome, sandboxed: false, catchUp: scripted });

    expect(await follow.settling(worktree, settle)).toEqual({ outcome: "removed" });
    await follow.close();
    expect(scripted).not.toHaveBeenCalled();
  });
});
