import { readFileSync } from "node:fs";

import { z } from "zod";
import type { ChangelogResponse, TaskMergedPrDto } from "@pier/shared/protocol";

const sha = z.string().regex(/^[0-9a-f]{40}$/);
export const buildSchema = z.object({
  version: z.string().min(1), commit: sha, built_at: z.iso.datetime(),
});
const noteSchema = z.object({ text: z.string().min(1), audience: z.literal("agent").optional() });
export const entrySchema = noteSchema.extend({ pr: z.int().positive() });
const pullRequest = z.object({ number: z.int().positive(), commit: sha, notes: z.array(noteSchema) });

/** `owner/name` of a GitHub repository. */
export const githubRepoSchema = z.string().regex(/^[\w.-]+\/[\w.-]+$/);

export const manifestSchema = z.object({
  build: buildSchema,
  // The GitHub repository the pull requests were read from. Absent from manifests built before T-110.
  repo: githubRepoSchema.optional(),
  previous_commit: sha.nullable(),
  // The last added_pr_count PRs entered the deployed tree in this transition, including PRs with no notes.
  added_pr_count: z.int().nonnegative(),
  pull_requests: z.array(pullRequest),
  // Each offset excludes all PRs present at that successful deployment.
  checkpoints: z.record(sha, z.int().nonnegative()),
});
export type ReleaseManifest = z.infer<typeof manifestSchema>;
export type ReleasePullRequest = z.infer<typeof pullRequest>;

const runtimeManifestSchema = manifestSchema.extend({ build: buildSchema.partial() });
export type RuntimeRelease = z.infer<typeof runtimeManifestSchema>;

export function loadRelease(file = new URL("../../../release/manifest.json", import.meta.url)): RuntimeRelease | undefined {
  try {
    return runtimeManifestSchema.parse(JSON.parse(readFileSync(file, "utf8")));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}

export function readChangelog(
  release: RuntimeRelease | undefined, since?: string, audience?: "agent",
): ChangelogResponse {
  if (!release?.build.commit) return { continuous: false, entries: [] };
  const { commit } = release.build;
  if (since === commit) return { commit, continuous: true, entries: [] };
  const offset = since && Object.hasOwn(release.checkpoints, since) ? release.checkpoints[since] : undefined;
  const entries: ChangelogResponse["entries"] = [];
  for (let i = release.pull_requests.length - 1; i >= (offset ?? 0); i--) {
    const pr = release.pull_requests[i]!;
    for (const note of pr.notes) {
      if (audience && note.audience !== audience) continue;
      entries.push({ pr: pr.number, ...note });
      if (offset === undefined && entries.length === 50) return { commit, continuous: false, entries };
    }
  }
  return { commit, continuous: offset !== undefined, entries };
}

/**
 * Whether a Task's merged pull request is one the release lists: the same repository, number and merge commit.
 * A fork may carry the upstream's commits and reuse its numbers, so no one of these is enough alone. A release that
 * does not say its repository lists none.
 */
export function isReleasedPr(
  release: Pick<RuntimeRelease, "repo">,
  listed: ReleasePullRequest,
  merged: TaskMergedPrDto,
): boolean {
  return (
    release.repo !== undefined &&
    merged.repo.toLowerCase() === release.repo.toLowerCase() &&
    merged.number === listed.number &&
    merged.merge_commit === listed.commit
  );
}

/** The pull requests that entered the deployed tree with this release, in the order the manifest lists them. */
export function addedPullRequests(release: RuntimeRelease): ReleasePullRequest[] {
  return release.added_pr_count === 0 ? [] : release.pull_requests.slice(-release.added_pr_count);
}

/** Whether `release` carries both a build commit and the repository its `pull_requests` were read from. */
export function hasTrackedRelease(
  release: RuntimeRelease | undefined,
): release is RuntimeRelease & { readonly repo: string; readonly build: { readonly commit: string } } {
  return Boolean(release?.build.commit && release.repo);
}

/**
 * Precomputed lookup over `release.pull_requests` matching `isReleasedPr` in O(1) per pull request and providing a
 * JSON key map (`"${number}:${commit}" -> 1`) so SQL queries can filter Tasks before pagination.
 */
export interface ReleasePrLookup {
  readonly repoLower: string;
  readonly keys: ReadonlySet<string>;
  readonly keysJson: string;
}

const cachedLookups = new WeakMap<RuntimeRelease, ReleasePrLookup | null>();

export function releasePrLookupOf(release: RuntimeRelease | undefined): ReleasePrLookup | undefined {
  if (release === undefined) return undefined;
  const cached = cachedLookups.get(release);
  if (cached !== undefined) return cached ?? undefined;
  if (!hasTrackedRelease(release)) {
    cachedLookups.set(release, null);
    return undefined;
  }
  const keys = new Set<string>();
  const entries: [string, 1][] = [];
  for (const pr of release.pull_requests) {
    const key = `${pr.number}:${pr.commit}`;
    if (!keys.has(key)) {
      keys.add(key);
      entries.push([key, 1]);
    }
  }
  const lookup: ReleasePrLookup = {
    repoLower: release.repo.toLowerCase(),
    keys,
    keysJson: JSON.stringify(Object.fromEntries(entries)),
  };
  cachedLookups.set(release, lookup);
  return lookup;
}

/**
 * Annotates a Task's merged pull requests with `deployed` against `release` without mutating stored rows.
 * Omits `deployed` when `release` cannot judge (`!hasTrackedRelease(release)`) or for pull requests of other repositories.
 */
export function annotateMergedPrs(
  mergedPrs: readonly TaskMergedPrDto[],
  release: RuntimeRelease | undefined,
): TaskMergedPrDto[] {
  const lookup = releasePrLookupOf(release);
  return mergedPrs.map(({ repo, number, url, merge_commit }) => {
    if (lookup === undefined || repo.toLowerCase() !== lookup.repoLower) {
      return { repo, number, url, merge_commit };
    }
    return { repo, number, url, merge_commit, deployed: lookup.keys.has(`${number}:${merge_commit}`) };
  });
}
