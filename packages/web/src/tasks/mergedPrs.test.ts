import { describe, expect, it } from "vitest";

import type { TaskDto, TaskMergedPrDto } from "@pier/shared/protocol";

import { describeTaskMergedPrs, mergedPrName, mergedPrsChip, releaseLabel, summarizeUndeployedPrs } from "./mergedPrs.ts";

const pr = (
  number: number,
  options: { readonly repo?: string; readonly deployed?: boolean; readonly commitChar?: string } = {},
): TaskMergedPrDto => {
  const repo = options.repo ?? "rubycatco/pier";
  const merge_commit = (options.commitChar ?? "c").repeat(40);
  return {
    repo,
    number,
    url: `https://github.com/${repo}/pull/${number}`,
    merge_commit,
    ...(options.deployed === undefined ? {} : { deployed: options.deployed }),
  };
};

const doneTask = (number: number, merged_prs: readonly TaskMergedPrDto[], status: TaskDto["status"] = "done"): TaskDto => ({
  id: `00000000-0000-4000-8000-${String(number).padStart(12, "0")}`,
  ref: `T-${number}`,
  title: `Task ${number}`,
  status,
  waiting_on: null,
  waiting_note: null,
  waiting_for: null,
  waiting_for_kind: null,
  waiting_event_id: null,
  waiting_since: null,
  decisions: [],
  assignee: "max",
  created_by: "tao",
  home: null,
  workroom_conversation_id: `10000000-0000-4000-8000-${String(number).padStart(12, "0")}`,
  origin_message_id: null,
  labels: {},
  result: { summary: "Done." },
  depends_on: [],
  blocked: false,
  workspaces: [],
  merged_prs,
  created_at: "2026-12-08T10:00:00.000Z",
  updated_at: "2026-12-08T10:05:00.000Z",
});

describe("a done Task's merged pull requests", () => {
  it("are one chip on its card: bare when the server has no manifest or for external repos, and annotated when known", () => {
    expect(mergedPrsChip(undefined)).toBeNull();
    expect(mergedPrsChip([])).toBeNull();

    // No manifest or external repository: nothing added, never misreported as unlisted.
    expect(mergedPrsChip([pr(117)])).toEqual({
      text: "#117",
      title: "Merged: rubycatco/pier#117",
      tone: "neutral",
    });
    expect(mergedPrsChip([pr(12, { repo: "rubycatco/web-fly" })])).toEqual({
      text: "#12",
      title: "Merged: rubycatco/web-fly#12",
      tone: "neutral",
    });

    // All live.
    expect(mergedPrsChip([pr(113, { deployed: true }), pr(117, { deployed: true })])).toEqual({
      text: "#113 +1 · Live",
      title: "Merged: rubycatco/pier#113 (live), rubycatco/pier#117 (live)",
      tone: "neutral",
    });

    // None live yet.
    expect(mergedPrsChip([pr(118, { deployed: false })])).toEqual({
      text: "#118 · Not live yet",
      title: "Merged: rubycatco/pier#118 (not live yet)",
      tone: "sea",
    });

    // Partial deployment: one listed, one not yet.
    expect(mergedPrsChip([pr(114, { deployed: true }), pr(119, { deployed: false })])).toEqual({
      text: "#114 +1 · 1 not live yet",
      title: "Merged: rubycatco/pier#114 (live), rubycatco/pier#119 (not live yet)",
      tone: "sea",
    });

    // Mixed live + external-repo unknown PR: never stamps "Live" onto the whole group.
    expect(mergedPrsChip([pr(7, { repo: "botiverse/oar" }), pr(117, { deployed: true })])).toEqual({
      text: "#7 +1",
      title: "Merged: botiverse/oar#7, rubycatco/pier#117 (live)",
      tone: "neutral",
    });

    // Reopened Task keeps its merged PR badge bare until it becomes done again.
    expect(mergedPrsChip([pr(118, { deployed: false })], "in_progress")).toEqual({
      text: "#118",
      title: "Merged: rubycatco/pier#118",
      tone: "neutral",
    });
  });

  it("name their repository only when there is more than one", () => {
    const one = [pr(113), pr(117)];
    expect(one.map((each) => mergedPrName(each, one))).toEqual(["#113", "#117"]);
    const two = [pr(7, { repo: "botiverse/oar" }), pr(117)];
    expect(two.map((each) => mergedPrName(each, two))).toEqual(["botiverse/oar#7", "rubycatco/pier#117"]);
  });

  it("describes Task page PR lists with a shared suffix when uniform and per-PR notes when mixed", () => {
    expect(describeTaskMergedPrs([])).toBeNull();
    expect(describeTaskMergedPrs([pr(117)])).toMatchObject({
      sharedStatus: null,
      items: [{ name: "#117", note: "" }],
    });
    expect(describeTaskMergedPrs([pr(113, { deployed: true }), pr(117, { deployed: true })])).toMatchObject({
      sharedStatus: "Live",
      items: [
        { name: "#113", note: "" },
        { name: "#117", note: "" },
      ],
    });
    expect(describeTaskMergedPrs([pr(114, { deployed: true }), pr(119, { deployed: false })])).toMatchObject({
      sharedStatus: null,
      items: [
        { name: "#114", note: " (live)" },
        { name: "#119", note: " (not live yet)" },
      ],
    });
    expect(describeTaskMergedPrs([pr(7, { repo: "botiverse/oar" }), pr(117, { deployed: true })])).toMatchObject({
      sharedStatus: null,
      items: [
        { name: "botiverse/oar#7", note: "" },
        { name: "rubycatco/pier#117", note: " (live)" },
      ],
    });
  });

  it("deduplicates undeployed PRs across visible done Tasks and omits the summary when 0 or untracked", () => {
    expect(summarizeUndeployedPrs(undefined)).toBeNull();
    expect(summarizeUndeployedPrs({ tasks: [doneTask(1, [pr(118, { deployed: false })])], truncated: false, release_tracked: false })).toBeNull();
    expect(summarizeUndeployedPrs({ tasks: [], truncated: false, release_tracked: true })).toBeNull();

    // Two visible done Tasks sharing the same undeployed PR: two cards, count 1.
    const shared = pr(118, { deployed: false, commitChar: "d" });
    expect(
      summarizeUndeployedPrs({
        tasks: [
          doneTask(10, [shared]),
          doneTask(11, [{ ...shared, repo: "RubyCatCo/Pier" }, pr(113, { deployed: true }), pr(7, { repo: "botiverse/oar" })]),
        ],
        truncated: false,
        release_tracked: true,
      }),
    ).toEqual({
      count: 1,
      capped: false,
      badge: "1",
      sidebarNote: "1 Task PR not live yet",
      sentence: "1 merged Task pull request is not live yet.",
    });

    // Truncated query marks the count as a lower bound.
    expect(
      summarizeUndeployedPrs({
        tasks: [doneTask(10, [pr(118, { deployed: false, commitChar: "a" }), pr(119, { deployed: false, commitChar: "b" })])],
        truncated: true,
        release_tracked: true,
      }),
    ).toEqual({
      count: 2,
      capped: true,
      badge: "2+",
      sidebarNote: "2+ Task PRs not live yet",
      sentence: "At least 2 merged Task pull requests are not live yet.",
    });
  });
});

describe("release labels", () => {
  it("only calls the whole Task live when the build lists every recorded PR", () => {
    const [merged, live, absent] = [pr(1), pr(1, { deployed: true }), pr(2, { deployed: false })];
    const label = (...prs: TaskMergedPrDto[]) => releaseLabel(doneTask(41, prs));
    expect(releaseLabel(undefined)).toBeUndefined();
    expect(label()).toBeUndefined();
    expect(label(merged)).toBeUndefined();
    expect(label(live, merged)).toBeUndefined();
    expect(label(live)).toBe("Live");
    expect(label(absent)).toBe("Not live yet");
    expect(label(absent, live)).toBe("1 PR not live yet");
    expect(label(absent, merged)).toBe("1 PR not live yet");
    expect(releaseLabel(doneTask(41, [live], "todo"))).toBeUndefined();
  });
});
