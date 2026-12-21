import { execFile } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { extractReviewMaterial, repoKeyFromRemoteUrl } from "./reviewMaterial.ts";

const execFileAsync = promisify(execFile);
// Fixtures write `repo_key: REPO`: gitleaks reads a `*key` field set to a long lowercase string literal as an API key.
const REPO = "rubycatco/pier";

async function git(cwd: string, args: readonly string[]): Promise<string> {
  const { stdout } = await execFileAsync("git", [...args], {
    cwd,
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "Test",
      GIT_AUTHOR_EMAIL: "test@example.com",
      GIT_COMMITTER_NAME: "Test",
      GIT_COMMITTER_EMAIL: "test@example.com",
    },
  });
  return stdout.trim();
}

describe("reviewMaterial git extraction", () => {
  let scratch = "";
  let repoDir = "";
  let worktreeDir = "";
  let mainBaseSha = "";

  beforeEach(async () => {
    scratch = await mkdtemp(join(tmpdir(), "pier-review-mat-"));
    repoDir = join(scratch, "repo");
    worktreeDir = join(scratch, "wt");

    await execFileAsync("git", ["init", "-b", "main", repoDir]);
    await git(repoDir, ["remote", "add", "origin", "git@github.com:RubyCatCo/Pier.git"]);
    await writeFile(join(repoDir, "app.ts"), "export const x = 1;\n");
    await git(repoDir, ["add", "app.ts"]);
    await git(repoDir, ["commit", "-m", "initial"]);
    mainBaseSha = await git(repoDir, ["rev-parse", "HEAD"]);
    await git(repoDir, ["update-ref", "refs/remotes/origin/main", mainBaseSha]);
    await git(repoDir, ["worktree", "add", "-b", "pier/T-42", worktreeDir, "main"]);
  });

  afterEach(async () => {
    if (scratch !== "") await rm(scratch, { recursive: true, force: true });
  });

  it("normalizes GitHub and non-GitHub remote URLs into lowercase cross-machine repository keys", () => {
    expect(repoKeyFromRemoteUrl("git@github.com:RubyCatCo/Pier.git")).toBe("rubycatco/pier");
    expect(repoKeyFromRemoteUrl("https://github.com/RubyCatCo/Pier.git")).toBe("rubycatco/pier");
    expect(repoKeyFromRemoteUrl("ssh://git@gitlab.example.com/Team/Service.git")).toBe("gitlab.example.com/team/service");
  });

  it("refuses when HEAD has zero commits ahead of base, or when the worktree has uncommitted or untracked files", async () => {
    const noCommits = await extractReviewMaterial({
      task_ref: "T-42",
      repo_path: repoDir,
      worktree_path: worktreeDir,
      branch: "pier/T-42",
    });
    expect(noCommits.outcome).toBe("no_commits");
    expect(noCommits.repo_key).toBe(REPO);

    await writeFile(join(worktreeDir, "app.ts"), "export const x = 2;\n");
    await git(worktreeDir, ["add", "app.ts"]);
    await git(worktreeDir, ["commit", "-m", "change x"]);
    const committedSha = await git(worktreeDir, ["rev-parse", "HEAD"]);

    // Untracked file makes bare worktree review refuse so uncommitted files cannot be silently omitted.
    await writeFile(join(worktreeDir, "untracked.ts"), "export const y = 3;\n");
    const dirty = await extractReviewMaterial({
      task_ref: "T-42",
      repo_path: repoDir,
      worktree_path: worktreeDir,
      branch: "pier/T-42",
    });
    expect(dirty.outcome).toBe("dirty_worktree");

    // Explicit --commit still reviews the immutable commit object even while the worktree is dirty.
    const pinned = await extractReviewMaterial({
      task_ref: "T-42",
      repo_path: repoDir,
      worktree_path: worktreeDir,
      branch: "pier/T-42",
      commit: committedSha,
    });
    expect(pinned).toMatchObject({
      outcome: "ok",
      repo_key: REPO,
      base_ref: "main",
      base_commit: mainBaseSha,
      head_commit: committedSha,
      diff_truncated: false,
    });
    expect(pinned.diff).toContain("-export const x = 1;");
    expect(pinned.diff).toContain("+export const x = 2;");
    expect(pinned.diff).not.toContain("untracked");
  });

  it("locks diff base to PR base_ref rather than origin/main and computes incremental prior..head diff", async () => {
    // Advance release/1.0 ahead of main, then branch work off release/1.0.
    await writeFile(join(worktreeDir, "release.ts"), "export const rel = '1.0';\n");
    await git(worktreeDir, ["add", "release.ts"]);
    await git(worktreeDir, ["commit", "-m", "release branch commit"]);
    const releaseSha = await git(worktreeDir, ["rev-parse", "HEAD"]);
    await git(repoDir, ["update-ref", "refs/remotes/origin/release/1.0", releaseSha]);

    await writeFile(join(worktreeDir, "fix1.ts"), "export const fix1 = true;\n");
    await git(worktreeDir, ["add", "fix1.ts"]);
    await git(worktreeDir, ["commit", "-m", "round 1 fix"]);
    const round1Sha = await git(worktreeDir, ["rev-parse", "HEAD"]);

    await writeFile(join(worktreeDir, "fix2.ts"), "export const fix2 = true;\n");
    await git(worktreeDir, ["add", "fix2.ts"]);
    await git(worktreeDir, ["commit", "-m", "round 2 fix"]);
    const round2Sha = await git(worktreeDir, ["rev-parse", "HEAD"]);

    const extracted = await extractReviewMaterial({
      task_ref: "T-42",
      repo_path: repoDir,
      worktree_path: worktreeDir,
      branch: "pier/T-42",
      base_ref: "release/1.0",
      prior_commit: round1Sha,
    });
    expect(extracted).toMatchObject({
      outcome: "ok",
      repo_key: REPO,
      base_ref: "release/1.0",
      base_commit: releaseSha,
      head_commit: round2Sha,
      diff_truncated: false,
    });
    // Full diff vs release/1.0 includes fix1 and fix2, NOT release.ts itself.
    expect(extracted.diff).toContain("fix1.ts");
    expect(extracted.diff).toContain("fix2.ts");
    expect(extracted.diff).not.toContain("release.ts");
    // Incremental diff prior..head includes only fix2.ts.
    expect(extracted.incremental_diff).toContain("fix2.ts");
    expect(extracted.incremental_diff).not.toContain("fix1.ts");
  });
});
