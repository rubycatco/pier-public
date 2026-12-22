/**
 * How a done Task's merged pull requests (T-108, T-109) are named on its card,
 * its page, and the server version summary.
 */

import type { TaskDto, TaskMergedPrDto, TaskStatus, TasksResponse } from "@pier/shared/protocol";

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
  /** Per-PR status suffix such as `" (live)"` when PRs on the Task do not all share one status. */
  readonly note: string;
}

export interface MergedPrListDisplay {
  readonly items: readonly MergedPrItemDisplay[];
  /** Group status such as `"Live"` or `"Not live yet"` when every PR on the Task shares it. */
  readonly sharedStatus: string | null;
}

export interface UndeployedPrsSummary {
  readonly count: number;
  readonly capped: boolean;
  /** Compact badge next to the version label, such as `"3"` or `"12+"`. */
  readonly badge: string;
  /** Concise line under the sidebar version row, such as `"3 Task PRs not live yet"`. */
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
  return deployed ? " (live)" : " (not live yet)";
};

/** An untracked PR supplies no evidence for either release label. */
export function mergedPrRelease(prs: readonly TaskMergedPrDto[]) {
  const unlistedCount = prs.filter((pr) => pr.deployed === false).length;
  return {
    allOnServer: prs.length > 0 && prs.every((pr) => pr.deployed === true),
    allUnlisted: prs.length > 0 && unlistedCount === prs.length,
    unlistedCount,
  };
}

/** A merged PR from an untracked repository tells us nothing about the current build. */
export function releaseLabel(task: TaskDto | undefined): string | undefined {
  if (task?.status !== "done" || !task.merged_prs?.length) return undefined;
  const { allOnServer, allUnlisted, unlistedCount } = mergedPrRelease(task.merged_prs);
  if (allOnServer) return "Live";
  if (allUnlisted) return "Not live yet";
  if (unlistedCount > 0) return `${unlistedCount} ${unlistedCount === 1 ? "PR" : "PRs"} not live yet`;
  return undefined;
}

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

  const { allOnServer, allUnlisted, unlistedCount } = mergedPrRelease(all);
  if (allUnlisted) {
    return { text: `${base} · Not live yet`, title, tone: "sea" };
  }
  if (unlistedCount > 0) {
    return { text: `${base} · ${unlistedCount} not live yet`, title, tone: "sea" };
  }
  // Mixed live + external-repo unknown PRs do not stamp "Live" onto the whole group.
  if (allOnServer) {
    return { text: `${base} · Live`, title, tone: "neutral" };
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
  const { allOnServer, allUnlisted } = mergedPrRelease(includeRelease ? all : []);
  const sharedStatus = allOnServer ? "Live" : allUnlisted ? "Not live yet" : null;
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
  const sidebarNote = `${badge} Task ${noun} not live yet`;
  const sentence = capped
    ? `At least ${count} merged Task pull requests are not live yet.`
    : count === 1
      ? "1 merged Task pull request is not live yet."
      : `${count} merged Task pull requests are not live yet.`;
  return { count, capped, badge, sidebarNote, sentence };
}
