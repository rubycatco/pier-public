import { readFileSync } from "node:fs";

import { z } from "zod";
import type { ChangelogResponse, PrStatusDto, TaskMergedPrDto } from "@pier/shared/protocol";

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
  merged: Pick<TaskMergedPrDto, "repo" | "number" | "merge_commit">,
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

/** A merged pull request's key among what is live: its number and merge commit. */
export const prKey = (number: number, mergeCommit: string): string => `${number}:${mergeCommit}`;

/** What Pier knows is live of one repository (T-1305). */
export interface RepoLive {
  /**
   * `true` for the server's own build, whose manifest lists every pull request merged into it: one not listed is not
   * live. Otherwise only what was placed is known (tasks/releaseWatch.ts): `false` is not live, one not listed is not known.
   */
  readonly complete: boolean;
  /** By `prKey`. */
  readonly prs: ReadonlyMap<string, boolean>;
}

/** What Pier knows is live, by repository in lower case. */
export type LiveReleases = ReadonlyMap<string, RepoLive>;

const NOTHING_LIVE: LiveReleases = new Map();
const ownLives = new WeakMap<RuntimeRelease, LiveReleases>();

/** The server's own build, when it says its commit and repository: every pull request its manifest lists is live. */
export function liveReleasesOf(release: RuntimeRelease | undefined): LiveReleases {
  if (!hasTrackedRelease(release)) return NOTHING_LIVE;
  const cached = ownLives.get(release);
  if (cached !== undefined) return cached;
  const live: LiveReleases = new Map([[release.repo.toLowerCase(), { complete: true, prs: new Map(release.pull_requests.map((pr) => [prKey(pr.number, pr.commit), true])) }]]);
  ownLives.set(release, live);
  return live;
}

/** What is live: the server's own build, and what was read of other repositories, which never stands for its own. */
export interface LiveReleaseState {
  current(): LiveReleases;
  /** What is now known of other repositories, by repository in lower case. */
  setOthers(others: ReadonlyMap<string, ReadonlyMap<string, boolean>>): void;
}

export function createLiveReleases(release: RuntimeRelease | undefined): LiveReleaseState {
  const own = liveReleasesOf(release);
  let current = own;
  return {
    current: () => current,
    setOthers(others) {
      const all = new Map(own);
      for (const [repo, prs] of others) if (!own.has(repo)) all.set(repo, { complete: false, prs });
      current = all;
    },
  };
}

/** Whether a merged pull request is live, as `live` knows: undefined when it cannot tell. */
export function isLive(live: LiveReleases | undefined, pr: Pick<TaskMergedPrDto, "repo" | "number" | "merge_commit">): boolean | undefined {
  const repo = live?.get(pr.repo.toLowerCase());
  if (repo === undefined) return undefined;
  const known = repo.prs.get(prKey(pr.number, pr.merge_commit));
  return repo.complete ? known === true : known;
}

/**
 * Whether Pier can be expected to say when a pull request just seen merged goes live (T-1549): in a repository whose
 * releases it sees, with a merge commit to look for there, and not live already. Expected, not certain: a deployment
 * of another repository may be missed, or hold a commit that could not be placed (tasks/releaseWatch.ts).
 */
export function expectsToSeeLive(live: LiveReleases | undefined, pr: Pick<PrStatusDto, "repo" | "number" | "head" | "merge_commit">): boolean {
  if (live?.has(pr.repo.toLowerCase()) !== true || pr.merge_commit === undefined || pr.merge_commit === pr.head) return false;
  return isLive(live, { repo: pr.repo, number: pr.number, merge_commit: pr.merge_commit }) !== true;
}

/**
 * Annotates a Task's merged pull requests with `deployed` against what is live, without mutating stored rows. Omits
 * `deployed` where that cannot tell (`isLive`), and for one seen merged `while_open` that is not live: its commit may
 * be a head, not the merge.
 */
export function annotateMergedPrs(mergedPrs: readonly TaskMergedPrDto[], live: LiveReleases | undefined): TaskMergedPrDto[] {
  return mergedPrs.map(({ repo, number, url, merge_commit, while_open }) => {
    const pr = { repo, number, url, merge_commit, ...(while_open ? { while_open } : {}) };
    const deployed = isLive(live, pr);
    return deployed === undefined || (while_open && !deployed) ? pr : { ...pr, deployed };
  });
}

/**
 * The pull requests a Task shows as merged: those recorded with it, then those its workroom saw merged while it was
 * not done (`owner/name#n` to the commit the event names), each pull request once.
 */
export function mergedPrsOf(
  recorded: readonly TaskMergedPrDto[],
  seen: ReadonlyMap<string, string> | undefined,
  live: LiveReleases | undefined,
): TaskMergedPrDto[] {
  const have = new Set(recorded.map((pr) => `${pr.repo.toLowerCase()}#${pr.number}`));
  const more: TaskMergedPrDto[] = [];
  for (const [name, commit] of seen ?? []) {
    const match = /^([^/\s]+\/[^#\s]+)#(\d+)$/.exec(name);
    if (match === null || have.has(name.toLowerCase())) continue;
    const [, repo = "", number = ""] = match;
    have.add(name.toLowerCase());
    more.push({ repo, number: Number(number), url: `https://github.com/${repo}/pull/${number}`, merge_commit: commit, while_open: true });
  }
  return annotateMergedPrs([...recorded, ...more], live);
}
