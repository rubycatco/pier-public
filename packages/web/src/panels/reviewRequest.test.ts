import { describe, expect, it } from "vitest";

import {
  eachPrLabels,
  mayStartReview,
  openPrs,
  planReference,
  repoOfPr,
  reviewBody,
  reviewingLabel,
  reviewsEachPr,
  taskRepos,
} from "./reviewRequest.ts";

describe("planReference", () => {
  it("reads a Doc, a message of this Task, or a bare message number", () => {
    expect(planReference("D-12", "T-42")).toEqual({ plan: "D-12" });
    expect(planReference(" d-12 ", "T-42")).toEqual({ plan: "D-12" });
    expect(planReference("T-42:5", "T-42")).toEqual({ plan: "T-42:5" });
    expect(planReference("t-42:5", "t-42")).toEqual({ plan: "T-42:5" });
    expect(planReference("5", "T-42")).toEqual({ plan: "T-42:5" });
    expect(planReference("[5]", "T-42")).toEqual({ plan: "T-42:5" });
  });

  it("says what is wanted for anything the server would refuse", () => {
    expect(planReference("", "T-42")).toEqual({ problem: "Name the plan: a Doc such as D-12, or a message of T-42 such as T-42:5." });
    expect(planReference("T-7:5", "T-42")).toEqual({
      problem: "Pier cannot review “T-7:5” as a plan: give a Doc such as D-12, or a message of T-42 such as T-42:5.",
    });
    expect("problem" in planReference("#general:12", "T-42")).toBe(true);
    expect("problem" in planReference("0", "T-42")).toBe(true);
  });
});

describe("openPrs", () => {
  it("lists each open pull request once by its whole name, highest number first", () => {
    expect(
      openPrs({
        watched_prs: [
          { pr: "example/app#7", last_event_at: "2026-12-19T10:00:00.000Z" },
          { pr: "example/app#81", last_event_at: "2026-12-19T10:00:00.000Z" },
          { pr: "example/app#81", last_event_at: "2026-12-19T11:00:00.000Z" },
          { pr: "example/api#81", last_event_at: "2026-12-19T11:00:00.000Z" },
          { pr: "not a pull request", last_event_at: "2026-12-19T11:00:00.000Z" },
        ],
      }),
    ).toEqual([
      { number: 81, label: "example/api#81" },
      { number: 81, label: "example/app#81" },
      { number: 7, label: "example/app#7" },
    ]);
    expect(openPrs({})).toEqual([]);
  });
});

const workspace = (repo_path: string) => ({ repo_path, path: `${repo_path}-wt`, branch: "pier/T-42" });

describe("taskRepos and repoOfPr", () => {
  it("lists each repository once by folder name, or by path when two share one", () => {
    expect(taskRepos({ workspaces: [] })).toEqual([]);
    expect(taskRepos({ workspaces: [workspace("/src/api"), workspace("/src/api"), workspace("/src/web/")] })).toEqual([
      { path: "/src/api", label: "api" },
      { path: "/src/web/", label: "web" },
    ]);
    expect(taskRepos({ workspaces: [workspace("/a/app"), workspace("/b/app")] })).toEqual([
      { path: "/a/app", label: "/a/app" },
      { path: "/b/app", label: "/b/app" },
    ]);
  });

  it("finds a pull request's repository by its name, only when one matches", () => {
    const repos = taskRepos({ workspaces: [workspace("/src/api"), workspace("/src/Web")] });
    expect(repoOfPr(repos, { number: 7, label: "example/web#7" })).toBe("/src/Web");
    expect(repoOfPr(repos, { number: 7, label: "example/docs#7" })).toBeUndefined();
    expect(repoOfPr(repos, undefined)).toBeUndefined();
    const twins = taskRepos({ workspaces: [workspace("/a/app"), workspace("/b/app")] });
    expect(repoOfPr(twins, { number: 7, label: "example/app#7" })).toBeUndefined();
  });

  it("guesses nothing when two owners' pull requests have repositories of the same name", () => {
    const repos = taskRepos({ workspaces: [workspace("/src/app"), workspace("/src/app-public")] });
    const alpha = { number: 81, label: "alpha/app#81" };
    const beta = { number: 81, label: "beta/app#81" };
    expect(repoOfPr(repos, beta, [alpha, beta])).toBeUndefined();
    expect(repoOfPr(repos, alpha, [alpha, beta])).toBeUndefined();
    expect(repoOfPr(repos, alpha, [alpha, { number: 3, label: "alpha/app#3" }])).toBe("/src/app");
  });
});

describe("reviewBody", () => {
  const two = taskRepos({ workspaces: [workspace("/src/api"), workspace("/src/site")] });
  const one = taskRepos({ workspaces: [workspace("/src/api")] });
  const site81 = { number: 81, label: "example/site#81" };
  const api81 = { number: 81, label: "example/api#81" };

  it("sends what the form shows as chosen, with the form's key", () => {
    expect(reviewBody({ subject: "code" }, { prs: [], repos: one }, "k")).toEqual({ idempotency_key: "k" });
    expect(reviewBody({ subject: "pr", pr: "example/site#81" }, { prs: [site81], repos: one }, "k")).toEqual({ pr: 81, idempotency_key: "k" });
    expect(reviewBody({ subject: "plan", plan: "D-12", repo: "/src/api" }, { prs: [], repos: two }, "k")).toEqual({ plan: "D-12", idempotency_key: "k" });
  });

  it("names the repository the form shows, never a guess in its place", () => {
    const prs = [api81, site81];
    expect(reviewBody({ subject: "pr", pr: "example/site#81", repo: "/src/site" }, { prs, repos: two }, "k")).toEqual({
      pr: 81,
      repo: "/src/site",
      idempotency_key: "k",
    });
    // The reader may name another repository than the pull request's name suggests.
    expect(reviewBody({ subject: "pr", pr: "example/site#81", repo: "/src/api" }, { prs, repos: two }, "k")).toEqual({
      pr: 81,
      repo: "/src/api",
      idempotency_key: "k",
    });
    expect(reviewBody({ subject: "code", repo: "/src/site" }, { prs, repos: two }, "k")).toEqual({ repo: "/src/site", idempotency_key: "k" });
  });

  it("sends nothing while the form shows no open pull request, repository or plan, rather than another subject", () => {
    expect(reviewBody({ subject: "pr" }, { prs: [site81], repos: two }, "k")).toBeUndefined();
    expect(reviewBody({ subject: "pr", pr: "example/gone#3" }, { prs: [site81], repos: two }, "k")).toBeUndefined();
    expect(reviewBody({ subject: "pr", pr: "example/site#81" }, { prs: [site81], repos: two }, "k")).toBeUndefined();
    expect(reviewBody({ subject: "code" }, { prs: [], repos: two }, "k")).toBeUndefined();
    expect(reviewBody({ subject: "code", repo: "/src/gone" }, { prs: [], repos: two }, "k")).toBeUndefined();
    expect(reviewBody({ subject: "code" }, { prs: [], repos: [] }, "k")).toBeUndefined();
    expect(reviewBody({ subject: "plan" }, { prs: [], repos: one }, "k")).toBeUndefined();
  });
});

describe("review=pr", () => {
  it("reads and writes the label", () => {
    expect(reviewsEachPr({ labels: { review: "pr" } })).toBe(true);
    expect(reviewsEachPr({ labels: {} })).toBe(false);
    expect(eachPrLabels(true)).toEqual({ review: "pr" });
    expect(eachPrLabels(false)).toEqual({ review: null });
  });
});

describe("mayStartReview and reviewingLabel", () => {
  it("offers a review until the Task is closed", () => {
    expect(mayStartReview({ status: "waiting" })).toBe(true);
    expect(mayStartReview({ status: "done" })).toBe(false);
    expect(mayStartReview({ status: "canceled" })).toBe(false);
  });

  it("names the reviewing family", () => {
    expect(reviewingLabel({ runtime: "codex", trigger: "manual" })).toBe("Reviewing (Codex)…");
    expect(reviewingLabel({ runtime: "claude", trigger: "pr" })).toBe("Reviewing the new pull request (Claude)…");
  });
});
