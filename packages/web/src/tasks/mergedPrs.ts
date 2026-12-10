/**
 * How a done Task's merged pull requests (T-108, T-109) are named on its card,
 * its page, and the server version summary.
 */

import type { TaskMergedPrDto, TaskStatus, TasksResponse } from "@pier/shared/protocol";

export type MergedPrChipTone = "neutral" | "sea";

export interface MergedPrsChip {
  readonly text: string;
  readonly title: string;
  readonly tone: MergedPrChipTone;
}

export interface MergedPrItemDisplay {
  readonly key: string;
  readonly name: string;
  readonly url: string;
  readonly title: string;
  /** Per-PR status suffix such as `" (on this server)"` when PRs on the Task do not all share one status. */
  readonly note: string;
}

export interface MergedPrListDisplay {
  readonly items: readonly MergedPrItemDisplay[];
  /** Group status such as `"On this server"` or `"Not listed in this build"` when every PR on the Task shares it. */
  readonly sharedStatus: string | null;
}

export interface UndeployedPrsSummary {
  readonly count: number;
  readonly capped: boolean;
  /** Compact badge next to the version label, such as `"3"` or `"12+"`. */
  readonly badge: string;
  /** Concise line under the sidebar version row, such as `"3 Task PRs not listed in this build"`. */
  readonly sidebarNote: string;
  /** Complete English sentence for ARIA labels, tooltips, and the release dialog. */
  readonly sentence: string;
}

/** `#117`, or `botiverse/oar#7` among pull requests of more than one repository. */
export function mergedPrName(pr: TaskMergedPrDto, all: readonly TaskMergedPrDto[]): string {
  const repos = new Set(all.map((each) => each.repo.toLowerCase()));
  return repos.size > 1 ? `${pr.repo}#${pr.number}` : `#${pr.number}`;
}

const inlineReleaseNote = (deployed: boolean | undefined, includeRelease: boolean): string => {
  if (!includeRelease || deployed === undefined) return "";
  return deployed ? " (on this server)" : " (not listed in this build)";
};

/**
 * What a card says of its merged pull requests: `#113 +1`, with release status on a `done` Task when the server's
 * manifest can judge it, and every pull request in full on hover; null when there are none.
 */
export function mergedPrsChip(
  prs: readonly TaskMergedPrDto[] | undefined,
  status: TaskStatus = "done",
): MergedPrsChip | null {
  const [first, ...rest] = prs ?? [];
  if (first === undefined) return null;
  const all = [first, ...rest];
  const includeRelease = status === "done";
  const base = `${mergedPrName(first, [first])}${rest.length === 0 ? "" : ` +${rest.length}`}`;
  const title = `Merged: ${all.map((pr) => `${pr.repo}#${pr.number}${inlineReleaseNote(pr.deployed, includeRelease)}`).join(", ")}`;
  if (!includeRelease) return { text: base, title, tone: "neutral" };

  const deployedCount = all.filter((pr) => pr.deployed === true).length;
  const unlistedCount = all.filter((pr) => pr.deployed === false).length;
  if (unlistedCount === all.length) {
    return { text: `${base} · Not listed in this build`, title, tone: "sea" };
  }
  if (unlistedCount > 0) {
    return { text: `${base} · ${unlistedCount} not listed in this build`, title, tone: "sea" };
  }
  // Mixed "on this server" + external-repo unknown PRs do not stamp "On this server" onto the whole group.
  if (deployedCount === all.length) {
    return { text: `${base} · On this server`, title, tone: "neutral" };
  }
  return { text: base, title, tone: "neutral" };
}

/** How a Task's page lists its merged pull requests and their server-manifest status. */
export function describeTaskMergedPrs(
  prs: readonly TaskMergedPrDto[] | undefined,
  status: TaskStatus = "done",
): MergedPrListDisplay | null {
  const all = prs ?? [];
  if (all.length === 0) return null;
  const includeRelease = status === "done";
  const allOnServer = includeRelease && all.every((pr) => pr.deployed === true);
  const allUnlisted = includeRelease && all.every((pr) => pr.deployed === false);
  const sharedStatus = allOnServer ? "On this server" : allUnlisted ? "Not listed in this build" : null;
  return {
    items: all.map((pr) => {
      const inline = inlineReleaseNote(pr.deployed, includeRelease);
      return {
        key: `${pr.repo}#${pr.number}`,
        name: mergedPrName(pr, all),
        url: pr.url,
        title: `${pr.repo}#${pr.number}, merged as ${pr.merge_commit.slice(0, 7)}${inline}`,
        note: sharedStatus === null ? inline : "",
      };
    }),
    sharedStatus,
  };
}

/**
 * Counts distinct merged pull requests on visible `done` Tasks that are not listed in the running server's build,
 * deduplicated by `(repo, number, merge_commit)`. Returns null when the server cannot track release PRs or when 0 remain.
 */
export function summarizeUndeployedPrs(
  response: Pick<TasksResponse, "tasks" | "truncated" | "release_tracked"> | undefined,
): UndeployedPrsSummary | null {
  if (response === undefined || response.release_tracked !== true) return null;
  const seen = new Set<string>();
  for (const task of response.tasks) {
    if (task.status !== "done") continue;
    for (const pr of task.merged_prs ?? []) {
      if (pr.deployed === false) {
        seen.add(`${pr.repo.toLowerCase()}#${pr.number}:${pr.merge_commit}`);
      }
    }
  }
  const count = seen.size;
  if (count === 0) return null;
  const capped = response.truncated;
  const badge = `${count}${capped ? "+" : ""}`;
  const noun = count === 1 && !capped ? "PR" : "PRs";
  const sidebarNote = `${badge} Task ${noun} not listed in this build`;
  const sentence = capped
    ? `At least ${count} merged Task pull requests are not listed in this server build.`
    : count === 1
      ? "1 merged Task pull request is not listed in this server build."
      : `${count} merged Task pull requests are not listed in this server build.`;
  return { count, capped, badge, sidebarNote, sentence };
}
