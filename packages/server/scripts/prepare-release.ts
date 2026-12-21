import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { parseArgs } from "node:util";

import { githubRepoSchema, manifestSchema, type ReleaseManifest, type ReleasePullRequest } from "../src/release.ts";
import { decodeNotes, notesFromBody, type Notes } from "./prNotes.ts";

type MergedPr = { number: number; commit: string; body: string | null };

function output(command: string, args: string[], cwd = process.cwd()): string {
  return execFileSync(command, args, { cwd, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 }).trimEnd();
}
const git = (...args: string[]) => output("git", args);
const resolveCommit = (ref: string) => git("rev-parse", "--verify", "--end-of-options", ref + "^{commit}");

export function freezeRelease(
  commit: string, previousCommit: string | null, previous: ReleaseManifest | undefined,
  fetchPrs: () => MergedPr[], backfill: Record<string, string[]>, repo = process.cwd(), githubRepo?: string,
): ReleaseManifest {
  // The PRs a manifest carries on all come from one repository: Tasks are matched to them by it (T-110).
  if (githubRepo && previous?.repo && previous.repo.toLowerCase() !== githubRepo.toLowerCase()) {
    throw new Error("The previous release lists PRs of " + previous.repo + ", not of " + githubRepo + ".");
  }
  const source = githubRepo ? { repo: githubRepo } : previous?.repo ? { repo: previous.repo } : {};
  const inRepo = (...args: string[]) => output("git", args, repo);
  const tags = inRepo("tag", "--points-at", commit, "--sort=-version:refname").split("\n");
  const version = tags.find((tag) => /^v\d+\.\d+\.\d+(?:-[\w.-]+)?(?:\+[\w.-]+)?$/.test(tag)) ?? "0.0.0-" + commit;
  const build = { version, commit, built_at: new Date().toISOString() };
  if (previous && previousCommit === commit) return { ...previous, ...source, build, previous_commit: commit, added_pr_count: 0 };

  // Match GitHub's merge SHA (including squash or rebase merges) against local Git reachability.
  const history = inRepo("rev-list", "--reverse", "--topo-order", commit).split("\n");
  const added = new Set(previousCommit ? inRepo("rev-list", previousCommit + ".." + commit).split("\n") : history);
  const reachable = new Set(history);
  const frozen = new Map(previous?.pull_requests.map((pr) => [pr.commit, pr]));
  const byCommit = new Map(fetchPrs().map((pr) => [pr.commit, pr]));
  // Keep the original note order and text for every checkpoint handed on by the last deployment.
  const retained = previous?.pull_requests.filter((pr) => reachable.has(pr.commit)) ?? [];
  const newPrs: ReleasePullRequest[] = [];
  for (const sha of history) {
    const pr = byCommit.get(sha);
    if (!pr || frozen.has(sha)) continue;
    let notes: Notes;
    try {
      const legacyNotes = backfill["#" + pr.number + " " + sha];
      notes = legacyNotes ? decodeNotes(legacyNotes) : notesFromBody(pr.body ?? "");
    } catch (error) {
      throw new Error("PR #" + pr.number + ": " + (error as Error).message, { cause: error });
    }
    (added.has(sha) ? newPrs : retained).push({ number: pr.number, commit: sha, notes });
  }
  const forward = previousCommit !== null && reachable.has(previousCommit);
  const checkpoints = forward ? { ...previous?.checkpoints, [previousCommit]: retained.length } : {};
  return {
    build, ...source, previous_commit: previousCommit, added_pr_count: newPrs.length, checkpoints, pull_requests: [...retained, ...newPrs],
  };
}

export function markdown(release: ReleaseManifest) {
  const { build, previous_commit, added_pr_count, pull_requests } = release;
  const lines = [
    "# Pier " + build.version, "",
    "Commit: `" + build.commit + "`", "",
    "Previous deployment: " + (previous_commit ? "`" + previous_commit + "`" : "first deployment"), "",
    "Built: " + build.built_at, "",
    "Newly deployed pull requests: " + added_pr_count, "",
  ];
  for (const pr of pull_requests.slice(pull_requests.length - added_pr_count).toReversed()) {
    lines.push("## PR #" + pr.number, "");
    if (!pr.notes.length) lines.push("No user-visible changes.");
    for (const note of pr.notes) lines.push("- " + (note.audience ? "[agent] " : "") + note.text);
    lines.push("");
  }
  return lines.join("\n");
}

function main() {
  const { values } = parseArgs({ options: { commit: { type: "string", default: "HEAD" }, previous: { type: "string" }, out: { type: "string" } } });
  if (!values.out || !values.previous) throw new Error("Pass --out NEW_DIRECTORY and --previous first|DEPLOYED_SHA|/path/to/manifest.json.");
  if (git("rev-parse", "--is-shallow-repository") !== "false") throw new Error("Fetch the complete Git history and release tags first.");
  const commit = resolveCommit(values.commit);
  let previous: ReleaseManifest | undefined;
  let previousCommit: string | null = null;
  if (/^[0-9a-f]{7,40}$/.test(values.previous)) previousCommit = resolveCommit(values.previous);
  else if (values.previous !== "first") {
    previous = manifestSchema.parse(JSON.parse(readFileSync(values.previous, "utf8")));
    previousCommit = resolveCommit(previous.build.commit);
  }

  const backfill = JSON.parse(readFileSync(new URL("../../../release/backfill.json", import.meta.url), "utf8")) as Record<string, string[]>;
  // Named once and queried by that name, so the manifest records the repository its PRs really came from.
  const githubRepo = githubRepoSchema.parse(output("gh", ["repo", "view", "--json", "nameWithOwner", "--jq", ".nameWithOwner"]));
  const release = freezeRelease(commit, previousCommit, previous, () => output("gh", [
    "api", "--paginate", "repos/" + githubRepo + "/pulls?state=closed&base=main&per_page=100",
    "--jq", ".[] | select(.merged_at != null) | {number, commit: .merge_commit_sha, body} | @json",
  ]).split("\n").filter(Boolean).map((line) => JSON.parse(line) as MergedPr), backfill, process.cwd(), githubRepo);
  // Export the exact commit, including its Dockerfile. Local edits, credentials and earlier build outputs stay outside.
  const out = resolve(values.out);
  const tmp = mkdtempSync(join(dirname(out), "." + basename(out) + "-"));
  try {
    const tree = join(tmp, "source");
    mkdirSync(tree);
    const tar = join(tmp, "source.tar");
    git("archive", "--format=tar", "--output=" + tar, commit);
    execFileSync("tar", ["-xf", tar, "-C", tree]);
    const dest = join(tree, "release");
    mkdirSync(dest, { recursive: true });
    writeFileSync(join(dest, "manifest.json"), JSON.stringify(release, null, 2) + "\n");
    writeFileSync(join(dest, "CHANGELOG.md"), markdown(release));
    renameSync(tree, out);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
  console.log(out + " — " + commit + ", " + release.added_pr_count + " new PR(s).");
}

if (import.meta.main) main();
