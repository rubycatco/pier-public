import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { expect, it } from "vitest";
import { freezeRelease, markdown, notesFromBody } from "../packages/server/scripts/prepare-release.ts";
import { annotateMergedPrs, isReleasedPr, readChangelog, type ReleaseManifest, type RuntimeRelease } from "../packages/server/src/release.ts";

it("freezes only explicit PR notes and keeps audience labels on individual bullets", () => {
  expect(notesFromBody("## User-visible changes\r\n<!-- help -->\r\n- Open the window.\r\n- [agent] Read\r\n  the guide.\r\n## Tests\r\n- Private notes")).toEqual([
    { text: "Open the window." }, { text: "Read the guide.", audience: "agent" },
  ]);
  expect(notesFromBody("## User-visible changes\n- 无")).toEqual([]);
  expect(() => notesFromBody("## Summary\nA title")).toThrow(/heading/);
  expect(() => notesFromBody("## User-visible changes\n<!-- placeholder -->\n## Tests")).toThrow(/explicitly/);
  expect(() => notesFromBody("## User-visible changes\n-   ")).toThrow();
  expect(() => notesFromBody("## User-visible changes\nNone\n- A change.")).toThrow();
});

it("checks the original and corrected release-note sections from PRs #86 and #87 in CI", () => {
  const script = fileURLToPath(new URL("../packages/server/scripts/check-pr-notes.ts", import.meta.url));
  const check = (number: number, body: string | null) => spawnSync(process.execPath, [script], {
    input: JSON.stringify({ number, body }), encoding: "utf8",
  });
  const heading = "## User-visible changes\n\n";
  const pushNote = "- Signing out stops reminders for that installation. Other signed-in devices retain their subscriptions.";
  const reviewQuestion = "Please confirm **Hide content** as the initial selection.";
  const summary = "## Why\n\nAgents did not know which Pier they run on, and a session that went on across a deployment never learned of new commands such as `pier wake` or `pier task answer`.";
  const versionNote = "- [agent] Sessions show the Pier server and local daemon/CLI versions. When a session resumes after an update, it reports version changes and the agent-facing release notes available since its previous version.";

  for (const [number, body, reason] of [
    [86, heading + pushNote + "\n\n" + reviewQuestion, "Write one bullet per change"],
    [87, summary, "Missing the User-visible changes heading"],
    [87, null, "Missing the User-visible changes heading"],
    [87, heading + "<!-- Write one bullet per change. -->", "Write user-visible changes or explicitly write None"],
  ] as const) {
    const result = check(number, body);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain(`PR #${number}: ${reason}`);
    expect(result.stderr).toContain("## User-visible changes");
    expect(result.stderr).toContain("'None' on its own line");
  }
  expect(check(86, heading + pushNote + "\n\n---\n\n" + reviewQuestion).status).toBe(0);
  expect(check(87, heading + versionNote + "\n\n---\n\n" + summary).status).toBe(0);
  expect(check(121, heading + "None").status).toBe(0);
});

it("tracks deployed SHAs across tags, failed candidates, redeployments, rollbacks and divergent trees", () => {
  const repo = mkdtempSync(join(tmpdir(), "pier-release-"));
  const git = (...args: string[]) => execFileSync("git", args, { cwd: repo, encoding: "utf8" }).trim();
  try {
    git("init", "--quiet", "-b", "main");
    git("config", "user.email", "test@example.invalid");
    git("config", "user.name", "Test");
    const commit = (message: string) => {
      git("-c", "commit.gpgsign=false", "commit", "--quiet", "--allow-empty", "-m", message);
      return git("rev-parse", "HEAD");
    };
    const a = commit("A");
    git("tag", "v1.0.0");
    const b = commit("B");
    const c = commit("C");
    const d = commit("D");
    git("checkout", "--quiet", "-b", "divergent", a);
    const e = commit("E");
    const prs = [a, b, c, d, e].map((sha, idx) => ({
      number: idx + 1, commit: sha, body: "## User-visible changes\n" + (idx === 2 ? "None" : "- [agent] Note " + idx),
    }));
    const freeze = (sha: string, previous?: ReleaseManifest) =>
      freezeRelease(sha, previous?.build.commit ?? null, previous, () => prs, {}, repo);
    const first = freeze(a);
    expect(first.build.version).toBe("v1.0.0");
    expect(first.added_pr_count).toBe(1);
    const failedCandidate = freeze(b, first);
    expect(failedCandidate.added_pr_count).toBe(1);
    prs[0]!.body = "edited after deployment";
    const success = freeze(c, first);
    expect(success.build.version).toBe("0.0.0-" + c);
    expect(success.added_pr_count).toBe(2);
    expect(success.pull_requests.map((pr) => pr.number)).toEqual([1, 2, 3]);
    expect(markdown(success)).toContain("No user-visible changes.");
    expect(markdown(success)).not.toContain("## PR #1");
    expect(readChangelog(success, a)).toMatchObject({ continuous: true, entries: [{ pr: 2 }] });
    expect(readChangelog(success, b).continuous).toBe(false);
    const again = freeze(c, success);
    expect(again.added_pr_count).toBe(0);
    expect(markdown(again)).not.toContain("## PR");
    const next = freeze(d, again);
    expect(readChangelog(next, a).entries.map((note) => note.pr)).toEqual([4, 2]);
    const back = freeze(b, next);
    expect(back.previous_commit).toBe(d);
    expect(back.added_pr_count).toBe(0);
    expect(readChangelog(back, d)).toMatchObject({ commit: b, continuous: false, entries: [{ pr: 2 }, { pr: 1 }] });
    expect(readChangelog(back, b)).toEqual({ commit: b, continuous: true, entries: [] });
    const branch = freeze(e, next);
    expect(branch.added_pr_count).toBe(1);
    expect(branch.pull_requests.map((pr) => pr.number)).toEqual([1, 5]);
    expect(readChangelog(branch, d).continuous).toBe(false);
    expect(readChangelog(freeze(d, back), b).entries.map((note) => note.pr)).toEqual([4]);
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

it("records the repository its pull requests were read from, keeps it on a redeployment, and refuses another", () => {
  const repo = mkdtempSync(join(tmpdir(), "pier-release-"));
  const git = (...args: string[]) => execFileSync("git", args, { cwd: repo, encoding: "utf8" }).trim();
  try {
    git("init", "--quiet", "-b", "main");
    git("-c", "user.email=test@example.invalid", "-c", "user.name=Test", "-c", "commit.gpgsign=false", "commit", "--quiet", "--allow-empty", "-m", "A");
    const a = git("rev-parse", "HEAD");
    const prs = () => [{ number: 1, commit: a, body: "## User-visible changes\nNone" }];
    const first = freezeRelease(a, null, undefined, prs, {}, repo, "rubycatco/pier");
    expect(first.repo).toBe("rubycatco/pier");
    expect(freezeRelease(a, a, first, prs, {}, repo).repo).toBe("rubycatco/pier");
    expect(freezeRelease(a, a, first, prs, {}, repo, "RubyCatCo/Pier").added_pr_count).toBe(0);
    expect(() => freezeRelease(a, a, first, prs, {}, repo, "someone/pier")).toThrow(/rubycatco\/pier, not of someone\/pier/);
    // A manifest from before repositories were recorded says none.
    expect(freezeRelease(a, null, undefined, prs, {}, repo).repo).toBeUndefined();
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

it("matches a Task's merged pull requests by repository, number, and full merge commit, and omits unknown ones", () => {
  const sha1 = "1".repeat(40);
  const sha2 = "2".repeat(40);
  const listed = { number: 118, commit: sha1, notes: [] };
  const release: RuntimeRelease = {
    build: { version: `0.0.0-${sha1}`, commit: sha1, built_at: "2026-12-08T10:00:00.000Z" },
    repo: "rubycatco/pier",
    previous_commit: null,
    added_pr_count: 1,
    pull_requests: [listed],
    checkpoints: {},
  };

  const exact = { repo: "RubyCatCo/Pier", number: 118, url: "https://github.com/rubycatco/pier/pull/118", merge_commit: sha1 };
  const wrongNumber = { ...exact, number: 119 };
  const wrongCommit = { ...exact, merge_commit: sha2 };
  const fork = { ...exact, repo: "someone/pier" };
  const external = { repo: "rubycatco/web-fly", number: 118, url: "https://github.com/rubycatco/web-fly/pull/118", merge_commit: sha1 };

  expect(isReleasedPr(release, listed, exact)).toBe(true);
  expect(isReleasedPr(release, listed, wrongNumber)).toBe(false);
  expect(isReleasedPr(release, listed, wrongCommit)).toBe(false);
  expect(isReleasedPr(release, listed, fork)).toBe(false);
  expect(isReleasedPr({ repo: undefined }, listed, exact)).toBe(false);

  // No manifest or an older manifest without repo: leave deployed omitted instead of marking as unlisted.
  expect(annotateMergedPrs([exact, external], undefined)).toEqual([exact, external]);
  expect(annotateMergedPrs([exact, external], { ...release, repo: undefined })).toEqual([exact, external]);

  // Tracked manifest: annotate Pier PRs as true/false and leave external or fork repos omitted.
  expect(annotateMergedPrs([exact, wrongCommit, wrongNumber, fork, external], release)).toEqual([
    { ...exact, deployed: true },
    { ...wrongCommit, deployed: false },
    { ...wrongNumber, deployed: false },
    fork,
    external,
  ]);
});
