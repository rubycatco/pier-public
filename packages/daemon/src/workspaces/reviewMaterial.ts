/**
 * Read-only extraction of immutable git commits and bounded static diffs for `pier task review` and `review=pr`
 * (`task:review_material_request` -> `task:review_material`, T-1229).
 *
 * Reads directly from git's object store with `--no-ext-diff --no-textconv`, without checking out a detached worktree
 * or executing any repository hook, diff driver, or test script.
 */

import { realpath } from "node:fs/promises";
import { resolve } from "node:path";

import {
  PANEL_LIMITS,
  type TaskReviewMaterialFrame,
  type TaskReviewMaterialRequestFrame,
} from "@pier/shared/protocol";

import { execProgram, githubRepoOf, PR_READ_TIMEOUT_MS, type Exec } from "./taskPrs.ts";

const COMMIT_SHA = /^[0-9a-f]{40,64}$/i;

export const firstLine = (text: string): string =>
  text
    .trim()
    .split("\n")
    .find((line) => line.trim() !== "")
    ?.trim() ?? "";

/**
 * Normalizes a remote URL into a cross-machine repository key: `owner/name` (lowercase) for GitHub remotes so it
 * matches `PrStatusDto.repo.toLowerCase()`, `<host>/<path>` for other git hosts, or undefined when unparseable.
 */
export function repoKeyFromRemoteUrl(remoteUrl: string): string | undefined {
  const trimmed = remoteUrl.trim();
  if (trimmed === "") return undefined;
  const gh = githubRepoOf(trimmed);
  if (gh !== undefined) return gh.toLowerCase();
  const ssh = /^(?:ssh:\/\/)?git@([^:/\s]+)[:/]([^\s]+?)(?:\.git)?\/?$/i.exec(trimmed);
  if (ssh !== null) return `${ssh[1]!.toLowerCase()}/${ssh[2]!.replace(/^\/+/, "").toLowerCase()}`;
  const https = /^https?:\/\/(?:[^@/]+@)?([^/\s]+)\/([^\s]+?)(?:\.git)?\/?$/i.exec(trimmed);
  if (https !== null) return `${https[1]!.toLowerCase()}/${https[2]!.replace(/^\/+/, "").toLowerCase()}`;
  return undefined;
}

export async function resolveRepoKey(exec: Exec, repoPath: string): Promise<string> {
  const origin = await exec("git", ["remote", "get-url", "origin"], { cwd: repoPath, timeout: PR_READ_TIMEOUT_MS });
  if (origin.code === 0) {
    const parsed = repoKeyFromRemoteUrl(origin.stdout);
    if (parsed !== undefined) return parsed;
  }
  const canonical = await realpath(repoPath).catch(() => resolve(repoPath));
  return canonical;
}

export async function revParseCommit(exec: Exec, cwd: string, spec: string): Promise<string | undefined> {
  const done = await exec("git", ["rev-parse", "--verify", "--quiet", `${spec}^{commit}`], {
    cwd,
    timeout: PR_READ_TIMEOUT_MS,
  });
  const sha = done.stdout.trim().toLowerCase();
  return done.code === 0 && COMMIT_SHA.test(sha) ? sha : undefined;
}

export async function resolveBaseTarget(
  exec: Exec,
  repoPath: string,
  requestedBaseRef: string | undefined,
): Promise<{ readonly refName: string; readonly commit: string } | undefined> {
  const candidates: { ref: string; display: string }[] = [];
  if (requestedBaseRef !== undefined && requestedBaseRef.trim() !== "") {
    const clean = requestedBaseRef.trim().replace(/^refs\/heads\//, "");
    candidates.push(
      { ref: `refs/remotes/origin/${clean}`, display: clean },
      { ref: `refs/heads/${clean}`, display: clean },
      { ref: clean, display: clean },
    );
  } else {
    const sym = await exec("git", ["symbolic-ref", "--quiet", "refs/remotes/origin/HEAD"], {
      cwd: repoPath,
      timeout: PR_READ_TIMEOUT_MS,
    });
    if (sym.code === 0 && sym.stdout.trim() !== "") {
      const target = sym.stdout.trim();
      const short = target.replace(/^refs\/remotes\/origin\//, "");
      candidates.push({ ref: target, display: short });
    }
    candidates.push(
      { ref: "refs/remotes/origin/main", display: "main" },
      { ref: "refs/remotes/origin/master", display: "master" },
      { ref: "refs/heads/main", display: "main" },
      { ref: "refs/heads/master", display: "master" },
      { ref: "HEAD", display: "HEAD" },
    );
  }

  for (const candidate of candidates) {
    // oxlint-disable-next-line no-await-in-loop -- Candidates are ordered fallbacks; stop at the first ref present.
    const commit = await revParseCommit(exec, repoPath, candidate.ref);
    if (commit !== undefined) return { refName: candidate.display, commit };
  }
  return undefined;
}

function clipDiff(raw: string, maxChars: number): { readonly text: string; readonly truncated: boolean } {
  if (raw.length <= maxChars) return { text: raw, truncated: false };
  const bound = Math.max(0, maxChars);
  const markerOf = (keptChars: number): string => `\n\n... [diff truncated at ${keptChars} of ${raw.length} characters]`;
  const provisional = markerOf(bound);
  if (bound <= provisional.length) {
    return { text: provisional.slice(0, bound), truncated: true };
  }
  let keep = bound - provisional.length;
  keep = bound - markerOf(keep).length;
  while (keep > 0 && keep + markerOf(keep).length > bound) {
    keep -= 1;
  }
  if (keep > 0) {
    const lastUnit = raw.charCodeAt(keep - 1);
    if (lastUnit >= 0xd800 && lastUnit <= 0xdbff) keep -= 1;
  }
  return {
    text: `${raw.slice(0, keep)}${markerOf(keep)}`,
    truncated: true,
  };
}

export async function extractReviewMaterial(
  request: Omit<TaskReviewMaterialRequestFrame, "type" | "request_id">,
  exec: Exec = execProgram,
): Promise<Omit<TaskReviewMaterialFrame, "type" | "request_id">> {
  const checkRepo = await exec("git", ["rev-parse", "--git-dir"], {
    cwd: request.repo_path,
    timeout: PR_READ_TIMEOUT_MS,
  });
  if (checkRepo.code !== 0) {
    return {
      outcome: "invalid_repo",
      reason: `Cannot read git repository at ${request.repo_path}: ${firstLine(checkRepo.stderr) || "not a git repository"}.`,
    };
  }

  const repoKey = await resolveRepoKey(exec, request.repo_path);

  let headCommit: string | undefined;
  if (request.commit === undefined) {
    const status = await exec("git", ["status", "--porcelain", "--untracked-files=normal"], {
      cwd: request.worktree_path,
      timeout: PR_READ_TIMEOUT_MS,
    });
    if (status.code !== 0) {
      return {
        outcome: "invalid_repo",
        repo_key: repoKey,
        reason: `Cannot inspect Task worktree at ${request.worktree_path}: ${firstLine(status.stderr) || "worktree missing"}.`,
      };
    }
    if (status.stdout.trim() !== "") {
      return {
        outcome: "dirty_worktree",
        repo_key: repoKey,
        reason: "The Task's worktree has uncommitted changes. Commit them first so the review pins an immutable SHA, or pass --plan to review a plan.",
      };
    }
    headCommit = await revParseCommit(exec, request.worktree_path, "HEAD");
  } else {
    headCommit =
      (await revParseCommit(exec, request.repo_path, request.commit)) ??
      (await revParseCommit(exec, request.worktree_path, request.commit));
  }

  if (headCommit === undefined) {
    return {
      outcome: "missing_commit",
      repo_key: repoKey,
      reason:
        request.commit === undefined
          ? `Cannot resolve HEAD in ${request.worktree_path}.`
          : `Commit "${request.commit}" is not present in ${repoKey} on this runner.`,
    };
  }

  const baseTarget = await resolveBaseTarget(exec, request.repo_path, request.base_ref);
  if (baseTarget === undefined) {
    return {
      outcome: "invalid_repo",
      repo_key: repoKey,
      reason: `Cannot resolve a base branch${request.base_ref === undefined ? "" : ` (${request.base_ref})`} in ${repoKey}.`,
    };
  }

  const mergeBase = await exec("git", ["merge-base", headCommit, baseTarget.commit], {
    cwd: request.repo_path,
    timeout: PR_READ_TIMEOUT_MS,
  });
  const baseCommit = mergeBase.code === 0 ? mergeBase.stdout.trim().toLowerCase() : undefined;
  if (baseCommit === undefined || !COMMIT_SHA.test(baseCommit)) {
    return {
      outcome: "invalid_repo",
      repo_key: repoKey,
      reason: `Cannot compute merge-base between ${headCommit.slice(0, 10)} and ${baseTarget.refName}: ${firstLine(mergeBase.stderr) || "unrelated histories"}.`,
    };
  }

  if (baseCommit === headCommit) {
    return {
      outcome: "no_commits",
      repo_key: repoKey,
      base_ref: baseTarget.refName,
      base_commit: baseCommit,
      head_commit: headCommit,
      reason: `HEAD (${headCommit.slice(0, 10)}) has no commits ahead of ${baseTarget.refName}. Commit your changes first, or pass --plan to review a plan.`,
    };
  }

  const fullDiffRun = await exec(
    "git",
    ["diff", "--no-ext-diff", "--no-textconv", "--no-color", `${baseCommit}..${headCommit}`],
    { cwd: request.repo_path, timeout: PR_READ_TIMEOUT_MS },
  );
  if (fullDiffRun.code !== 0) {
    return {
      outcome: "invalid_repo",
      repo_key: repoKey,
      reason: `git diff failed for ${baseCommit.slice(0, 10)}..${headCommit.slice(0, 10)}: ${firstLine(fullDiffRun.stderr) || "unknown error"}.`,
    };
  }
  const fullDiff = clipDiff(fullDiffRun.stdout, PANEL_LIMITS.diffLength);

  let incrementalDiff: { readonly text: string; readonly truncated: boolean } | undefined;
  if (
    request.prior_commit !== undefined &&
    request.prior_commit !== baseCommit &&
    request.prior_commit !== headCommit &&
    (await revParseCommit(exec, request.repo_path, request.prior_commit)) === request.prior_commit
  ) {
    const incRun = await exec(
      "git",
      ["diff", "--no-ext-diff", "--no-textconv", "--no-color", `${request.prior_commit}..${headCommit}`],
      { cwd: request.repo_path, timeout: PR_READ_TIMEOUT_MS },
    );
    if (incRun.code === 0) {
      incrementalDiff = clipDiff(incRun.stdout, PANEL_LIMITS.incrementalDiffLength);
    }
  }

  return {
    outcome: "ok",
    repo_key: repoKey,
    base_ref: baseTarget.refName,
    base_commit: baseCommit,
    head_commit: headCommit,
    diff: fullDiff.text,
    diff_truncated: fullDiff.truncated,
    ...(incrementalDiff === undefined
      ? {}
      : {
          incremental_diff: incrementalDiff.text,
          incremental_truncated: incrementalDiff.truncated,
        }),
  };
}
