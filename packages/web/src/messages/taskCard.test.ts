import { describe, expect, it } from "vitest";

import { parseProjection, showsLiveStatus, summarizeProjectionDetail, taskCardWords } from "./taskCard.ts";

describe("the words of a Task's card", () => {
  it("are a headline alone when the Task was closed without a conclusion", () => {
    expect(taskCardWords("T-7 was canceled: Fix the build", "T-7")).toEqual({
      headline: "T-7 was canceled: Fix the build",
      detail: undefined,
      where: undefined,
    });
  });

  it("keep a conclusion whole, lines and Markdown and all", () => {
    const conclusion = "Fixed in `a1b2c3`:\n\n- the lockfile\n- the cache key\n\n```mermaid\nflowchart LR\n  A --> B\n```";
    expect(taskCardWords(`T-7 is done: Fix the build\n${conclusion}`, "T-7")).toEqual({
      headline: "T-7 is done: Fix the build",
      detail: conclusion,
      where: undefined,
    });
  });

  it("tell the question of a waiting Task from where to answer it", () => {
    expect(taskCardWords("T-7 waits for a person's answer: Fix the build\nWhich branch?\n- main\n- next\nIts conversation is T-7.", "T-7")).toEqual({
      headline: "T-7 waits for a person's answer: Fix the build",
      detail: "Which branch?\n- main\n- next",
      where: "Its conversation is T-7.",
    });
  });

  it("have no question when the Task waits without one", () => {
    expect(taskCardWords("T-7 waits for a person's approval: Fix the build\nIts conversation is T-7.", "T-7")).toEqual({
      headline: "T-7 waits for a person's approval: Fix the build",
      detail: undefined,
      where: "Its conversation is T-7.",
    });
  });

  it("leave a last line that only looks like it to its writer", () => {
    // A conclusion that ends by naming another Task's conversation, and a card that names no Task.
    expect(taskCardWords("T-7 is done: Fix the build\nIts conversation is T-8.", "T-7").detail).toBe("Its conversation is T-8.");
    expect(taskCardWords("T-7 is done: Fix the build\nIts conversation is T-7.", undefined).where).toBeUndefined();
  });

  it("parses structured action, status, title and plain-text preview for compact rows", () => {
    const parsed = parseProjection(
      "T-41 waits for a person's approval: Compact cards\n## Plan\n- Ship [PR #62](https://example.com)\n```mermaid\ngraph TD; A-->B\n```\nIts conversation is T-41.",
      "T-41",
    );
    expect(parsed).toMatchObject({
      ref: "T-41",
      action: "waits for approval",
      title: "Compact cards",
      projectedStatus: "waiting",
      projectedWaitingOn: "approval",
      preview: "Plan · Ship PR #62 [diagram]",
      where: "Its conversation is T-41.",
    });

    expect(parseProjection("T-9 is done: Clean up\nMerged `abc123`.", "T-9")).toMatchObject({
      ref: "T-9",
      action: "is done",
      title: "Clean up",
      projectedStatus: "done",
      preview: "Merged abc123.",
    });

    expect(summarizeProjectionDetail("![chart](/api/attachments/1/chart.png)")).toBe("[chart]");
  });
});

describe("the line a Task leaves where it came from when it is made", () => {
  it("reads as its number, its being made for whoever has it, and its title", () => {
    expect(parseProjection("T-178 was created for @scout: Show it: with its number", "T-178")).toMatchObject({
      ref: "T-178",
      action: "was created for @scout",
      title: "Show it: with its number",
      projectedStatus: "open",
      detail: undefined,
      preview: undefined,
    });
    expect(parseProjection("T-9 was created: Nobody has it yet", "T-9")).toMatchObject({
      ref: "T-9",
      action: "was created",
      title: "Nobody has it yet",
      projectedStatus: "open",
    });
  });

  it("adds how the Task stands now only once it has moved past todo or the backlog", () => {
    expect(showsLiveStatus("open", "todo", false)).toBe(false);
    expect(showsLiveStatus("open", "backlog", false)).toBe(false);
    expect(showsLiveStatus("open", "in_progress", false)).toBe(true);
    expect(showsLiveStatus("open", "done", false)).toBe(true);
    // A later report says how it went on.
    expect(showsLiveStatus("open", "done", true)).toBe(false);
    expect(showsLiveStatus("open", undefined, false)).toBe(false);
  });

  it("leaves the other reports as they were", () => {
    expect(showsLiveStatus("done", "done", false)).toBe(false);
    expect(showsLiveStatus("done", "todo", false)).toBe(true);
    expect(showsLiveStatus("waiting", "waiting", false)).toBe(true);
    expect(showsLiveStatus(undefined, "todo", false)).toBe(false);
  });
});
