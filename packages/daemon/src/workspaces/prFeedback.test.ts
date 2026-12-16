import { describe, expect, it } from "vitest";

import { daemonFrameSchema, parseWith } from "@pier/shared/core";
import { DAEMON_FRAME_MAX_BYTES, PR_FEEDBACK_BODY_MAX, PR_FEEDBACK_INLINE_MAX, type PrFeedbackDto, type TaskPrWatchFrame } from "@pier/shared/protocol";

import { feedbackOf, fitFeedback, FEEDBACK_MAX_BYTES, signatureOf, type FeedbackNode } from "./prFeedback.ts";
import { watchPullRequests } from "./prWatch.ts";
import type { Exec, Finished } from "./taskPrs.ts";

const HEAD = "6f5f4fcda4db89448210efc1062507ffba82c277";
const URL = "https://github.com/ada/keel/pull/7";

/** A comment written by the daemon's own account, as the query reads it. */
const mine = (id: number, body: string, extra: Partial<FeedbackNode> = {}): FeedbackNode => ({
  databaseId: id,
  url: `${URL}#issuecomment-${id}`,
  createdAt: "2026-12-10T12:00:00Z",
  viewerDidAuthor: true,
  author: { kind: "User", login: "ada" },
  editor: null,
  body,
  ...extra,
});
const review = (id: number, state: string, body: string, inline: FeedbackNode[] = [], totalCount = inline.length): FeedbackNode =>
  mine(id, body, { url: `${URL}#pullrequestreview-${id}`, state, submittedAt: "2026-12-10T12:05:00Z", comments: { totalCount, nodes: inline } });
const onLine = (id: number, body: string, extra: Partial<FeedbackNode> = {}): FeedbackNode =>
  mine(id, body, { url: `${URL}#discussion_r${id}`, path: "src/a.ts", line: 12, ...extra });

describe("a signature", () => {
  it("is a handle in backticks that ends the last line, after punctuation, a dash or nothing", () => {
    expect(signatureOf("Fixed in abc1234.\n\n`kit`\n")).toBe("kit");
    expect(signatureOf("Fixed in abc1234. `Kit`")).toBe("kit");
    expect(signatureOf("Fixed. — `@bob`")).toBe("bob");
    expect(signatureOf("Closing as planned.) `old-name`")).toBe("old-name");
    expect(signatureOf("请改成 `count`")).toBeUndefined();
    expect(signatureOf("Hand it to `kit`")).toBeUndefined();
    expect(signatureOf("`kit`\nAnd one more thing.")).toBeUndefined();
    expect(signatureOf("Use `a.b`.")).toBeUndefined();
  });
});

describe("the owner's feedback on a pull request", () => {
  it("is only what the daemon's own account wrote as a person, edited by no other, since the Task was made", () => {
    const comments = [
      mine(1, "Rename X to Y."),
      mine(2, "Someone else's.", { viewerDidAuthor: false }),
      mine(3, "Edited by another.", { editor: { login: "bob" } }),
      mine(4, "Edited by me.", { editor: { login: "ada" } }),
      mine(5, "A bot.", { author: { kind: "Bot", login: "ada" } }),
      mine(6, "Before the Task.", { createdAt: "2026-12-09T23:59:59Z" }),
      mine(7, "@codex review"),
      mine(8, "@codex review\n@codex security review\n"),
      mine(9, "   "),
      mine(10, "Done. `kit`"),
    ];
    const feedback = feedbackOf(comments, [], Date.parse("2026-12-10T00:00:00Z"));
    expect(feedback.map((each) => [each.id, each.body, each.signed])).toEqual([
      ["comment:1", "Rename X to Y.", undefined],
      ["comment:4", "Edited by me.", undefined],
      ["comment:10", "Done. `kit`", "kit"],
    ]);
    expect(feedback[0]).toEqual({ id: "comment:1", url: `${URL}#issuecomment-1`, author: "ada", action: "commented", created_at: "2026-12-10T12:00:00Z", body: "Rename X to Y." });
  });

  it("counts a review with its own inline comments, cut to size, and leaves out an empty one that only comments", () => {
    const long = "字".repeat(PR_FEEDBACK_BODY_MAX + 10);
    const reviews = [
      review(20, "CHANGES_REQUESTED", long, [onLine(21, "Why?"), onLine(22, "Not mine.", { viewerDidAuthor: false }), onLine(23, "x".repeat(PR_FEEDBACK_INLINE_MAX + 1), { line: null, originalLine: 9 })], 25),
      review(30, "COMMENTED", "", []),
      review(31, "APPROVED", ""),
      review(32, "COMMENTED", "", [onLine(33, "Fixed. `kit`")]),
      review(34, "DISMISSED", "Old."),
    ];
    const feedback = feedbackOf([], reviews, 0);
    expect(feedback.map((each) => [each.id, each.action])).toEqual([
      ["review:20", "changes_requested"],
      ["review:31", "approved"],
      ["review:32", "reviewed"],
    ]);
    const [first] = feedback;
    expect(first).toMatchObject({ body: "字".repeat(PR_FEEDBACK_BODY_MAX), cut: true, more: 22, created_at: "2026-12-10T12:05:00Z" });
    expect(first?.inline?.map((each) => [each.body.length, each.line, each.cut])).toEqual([
      [4, 12, undefined],
      [PR_FEEDBACK_INLINE_MAX, 9, true],
    ]);
    expect(feedback[2]?.inline?.[0]?.signed).toBe("kit");
  });

  it("does not cut a character in half", () => {
    const [one] = feedbackOf([mine(1, `${"a".repeat(PR_FEEDBACK_BODY_MAX - 1)}😀`)], [], 0);
    expect(one?.body).toBe("a".repeat(PR_FEEDBACK_BODY_MAX - 1));
    expect(one?.cut).toBe(true);
  });
});

type TaskAnswer = TaskPrWatchFrame["tasks"][number];

/** A full review with 20 inline comments, every text as long as is carried. */
const fullReview = (id: number, at: string): PrFeedbackDto => ({
  id: `review:${id}`,
  url: `${URL}#pullrequestreview-${id}`,
  author: "ada",
  action: "changes_requested",
  created_at: at,
  body: "改".repeat(PR_FEEDBACK_BODY_MAX),
  inline: Array.from({ length: 20 }, (_, n) => ({ path: "src/a.ts", line: n + 1, url: `${URL}#discussion_r${id}${n}`, body: "行".repeat(PR_FEEDBACK_INLINE_MAX) })),
});
const bytesOf = (tasks: readonly TaskAnswer[]): number => Buffer.byteLength(JSON.stringify({ type: "task:pr_watch", request_id: "0f8fad5b-d9cb-469f-a165-70867728950e", tasks }));
const valid = (tasks: readonly TaskAnswer[]): boolean => parseWith(daemonFrameSchema, { type: "task:pr_watch", request_id: "r-1", tasks }).ok;

const at = (n: number) => new Date(Date.UTC(2026, 11, 10, 12, 0, n)).toISOString();
const ok = (stdout: string): Finished => ({ code: 0, stdout, stderr: "" });

const withFeedback = (count: number, checks = { signature: "pass", total: 3, failed: [] as string[] }): TaskAnswer[] => [
  {
    task_ref: "T-7",
    prs: [{ repo: "ada/keel", number: 7, url: URL, state: "open", head: HEAD, checks, feedback: Array.from({ length: count }, (_, n) => fullReview(n + 1, at(n))) }],
  },
];

describe("one frame", () => {
  it("carries the newest with their words, and the rest once what went is said, however much there is", () => {
    // Codex's case on #493: five Tasks with 30 full reviews each, far more than one frame's share.
    const all: TaskAnswer[] = Array.from({ length: 5 }, (_, t) => ({
      task_ref: `T-${t + 1}`,
      prs: [{ repo: "ada/keel", number: t + 1, url: URL, state: "open", head: HEAD, feedback: Array.from({ length: 30 }, (_none, n) => fullReview(t * 100 + n + 1, at(t * 30 + n))) }],
    }));
    const said = new Set<string>();
    let rounds = 0;
    while (said.size < 150 && rounds < 50) {
      rounds += 1;
      const toSay = all.map((task) => ({ ...task, prs: task.prs.map((pr) => ({ ...pr, feedback: pr.feedback!.filter((each) => !said.has(each.id)) })) }));
      const fitted = fitFeedback(toSay);
      expect(bytesOf(fitted) - bytesOf(fitFeedback([]))).toBeLessThanOrEqual(FEEDBACK_MAX_BYTES + 1_000);
      expect(valid(fitted)).toBe(true);
      const carried = fitted.flatMap((task) => task.prs.flatMap((pr) => pr.feedback ?? []));
      expect(carried.length).toBeGreaterThan(0);
      // Each goes with its words, the newest first.
      expect(carried.every((each) => each.body.length === PR_FEEDBACK_BODY_MAX && each.cut === undefined)).toBe(true);
      const newest = carried.map((each) => each.created_at).toSorted()[0]!;
      expect(toSay.flatMap((task) => task.prs[0]!.feedback!).every((each) => each.created_at < newest || carried.some((one) => one.id === each.id))).toBe(true);
      for (const each of carried) said.add(each.id);
    }
    expect(said.size).toBe(150);
    expect(rounds).toBeLessThan(25);
  });

  it("sends links only when not one piece fits with its words", () => {
    const tasks = withFeedback(3);
    const bare = bytesOf(fitFeedback(tasks.map((task) => ({ ...task, prs: task.prs.map(({ feedback: _f, ...pr }) => pr) }))));
    const fitted = fitFeedback(tasks, bare + 1_000 + 5_000);
    const feedback = fitted[0]!.prs[0]!.feedback!;
    expect(feedback.length).toBeGreaterThan(0);
    expect(feedback.every((each) => each.body === "" && each.cut === true)).toBe(true);
    expect(feedback.at(-1)?.id).toBe("review:3");
  });

  it("keeps the checks and Codex's reviews when the rest of the frame leaves little room", () => {
    // About 750,000 bytes of checks: what was read besides feedback.
    const failed = Array.from({ length: 100 }, (_, n) => `job ${n} ${"x".repeat(250)}`);
    const tasks: TaskAnswer[] = Array.from({ length: 28 }, (_, n) => ({
      task_ref: `T-${n + 1}`,
      prs: [{ repo: "ada/keel", number: n + 1, url: URL, state: "open", head: HEAD, checks: { signature: "fail-0123456789abcdef", total: 100, failed }, reviews: [{ kind: "code", status: "completed", findings: true }] }],
    }));
    tasks[0] = { ...tasks[0]!, prs: [{ ...tasks[0]!.prs[0]!, feedback: Array.from({ length: 30 }, (_, n) => fullReview(n + 1, at(n))) }] };
    const bare = bytesOf(fitFeedback(tasks.map((task) => ({ ...task, prs: task.prs.map(({ feedback: _f, ...pr }) => pr) }))));
    expect(bare).toBeGreaterThan(700_000);
    const fitted = fitFeedback(tasks);
    expect(bytesOf(fitted)).toBeLessThanOrEqual(DAEMON_FRAME_MAX_BYTES);
    expect(fitted.every((task) => task.prs[0]!.checks?.failed.length === 100 && task.prs[0]!.reviews?.length === 1)).toBe(true);
    expect(fitted[0]!.prs[0]!.feedback?.length).toBeGreaterThan(0);
    expect(valid(fitted)).toBe(true);

    // With no room at all, it goes without feedback.
    const none = fitFeedback(tasks, bare + 500);
    expect(none.every((task) => task.prs[0]!.feedback === undefined && task.prs[0]!.checks !== undefined)).toBe(true);
  });
});

/** A machine whose Task branches have one open pull request, read while a push moved its head, with these comments. */
const oneOpen = (comments: FeedbackNode[]): Exec => {
  const node = {
    number: 7,
    url: URL,
    state: "OPEN",
    updatedAt: "2026-12-10T12:00:00Z",
    headRefName: "pier/T-1",
    headRefOid: HEAD,
    baseRefName: "main",
    isCrossRepository: false,
    mergeCommit: null,
    commits: { nodes: [{ commit: { message: "Pier-Task: T-2" } }] },
  };
  return async (file, args) => {
    if (file === "git" && args[0] === "remote") return ok("git@github.com:ada/keel.git\n");
    if (file === "git") return ok(`${HEAD}\t\t\n`);
    const query = args.find((arg) => arg.startsWith("query="))!;
    if (query.includes("pullRequests(")) return ok(JSON.stringify({ data: { repository: { pullRequests: { pageInfo: { hasNextPage: false }, nodes: [node] } } } }));
    // The checks are another commit's; the words are still on the pull request.
    const details = { number: 7, headRefOid: "9e4db6079d0a1b2c3d4e5f60718293a4b5c6d7e8", commits: { nodes: [] }, comments: { nodes: comments }, reviews: { nodes: [] }, people: { nodes: [] } };
    return ok(JSON.stringify({ data: { repository: { pr0: details } } }));
  };
};
const keelTask = (ref: string, since: string, said?: string[]) => ({
  task_ref: ref,
  since,
  workspaces: [{ repo_path: "/Users/alice/space/keel", branch: `pier/${ref}` }],
  ...(said === undefined ? {} : { said_feedback: said }),
});

describe("a reading", () => {
  it("carries the owner's feedback on an open pull request since each Task was made, whatever its head", async () => {
    const exec = oneOpen([mine(1, "Old words.", { createdAt: "2026-12-10T08:00:00Z" }), mine(2, "New words.")]);
    const answer = await watchPullRequests({ tasks: [keelTask("T-1", "2026-12-10T00:00:00Z"), keelTask("T-2", "2026-12-10T10:00:00Z")] }, exec);
    expect(answer.map((task) => task.prs.map((pr) => [pr.checks, pr.feedback?.map((each) => each.id)]))).toEqual([
      [[undefined, ["comment:1", "comment:2"]]],
      [[undefined, ["comment:2"]]],
    ]);
    expect(valid(answer)).toBe(true);
  });

  it("leaves out what the server said it has said, and what an agent it names signed", async () => {
    const exec = oneOpen([mine(1, "Said already."), mine(2, "Fixed. `kit`"), mine(3, "Fixed. `bob`"), mine(4, "Still to say.")]);
    const answer = await watchPullRequests({ tasks: [keelTask("T-1", "2026-12-10T00:00:00Z", ["comment:1"])], signers: ["kit"] }, exec);
    expect(answer[0]?.prs[0]?.feedback?.map((each) => each.id)).toEqual(["comment:3", "comment:4"]);
  });
});
