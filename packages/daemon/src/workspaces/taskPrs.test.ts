import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import { pullRequestLinks } from "@pier/shared/protocol";

import { branchOf, execProgram, githubRepoOf, mergedPullRequests, namesTask, openPullRequests, ReadError, readPullRequests, type Exec, type Finished } from "./taskPrs.ts";
import { makeRepository } from "./testing.ts";

const ok = (stdout: string): Finished => ({ code: 0, stdout, stderr: "" });
const commit = (body: string) => ({ messageHeadline: "Change something", messageBody: body });
const pr = (number: number, headRefName: string, commits: { messageHeadline: string; messageBody: string }[] = [], extra: Record<string, unknown> = {}) => ({
  number,
  url: `https://github.com/rubycatco/pier/pull/${number}`,
  state: "OPEN",
  isDraft: false,
  mergeable: "MERGEABLE",
  headRefName,
  headRefOid: `oid${number}`,
  isCrossRepository: false,
  commits,
  ...extra,
});

/** `git` and `gh` as a machine with `~/space/pier` and a logged-in `gh` would answer, and what was run. */
function machine({
  remote = "git@github.com:rubycatco/pier.git",
  refs = "abc123\tfeat/at-completion\tfeat/at-completion",
  open = [] as unknown[],
  viewed = {} as Record<string, unknown>,
  gh,
  pageSize = Number.POSITIVE_INFINITY,
}: { remote?: string; refs?: string; open?: unknown[]; viewed?: Record<string, unknown>; gh?: Finished; pageSize?: number } = {}) {
  const ran: string[] = [];
  const exec: Exec = async (file, args) => {
    ran.push([file, ...args].join(" "));
    if (file === "git" && args[0] === "remote") return remote === "" ? { code: 2, stdout: "", stderr: "error: No such remote 'origin'" } : ok(`${remote}\n`);
    if (file === "git" && args[0] === "for-each-ref") return ok(refs === "" ? "" : `${refs}\n`);
    if (gh !== undefined) return gh;
    if (args[0] === "api") {
      // Pages of `pageSize`, each cursor the index of the page's last one.
      const after = args.find((arg) => arg.startsWith("after="));
      const from = after === undefined ? 0 : Number(after.slice("after=".length)) + 1;
      const page = (open as ReturnType<typeof pr>[]).slice(from, from + pageSize);
      const nodes = page.map(({ commits, state: _state, ...rest }) => ({
        ...rest,
        commits: { nodes: commits.map((each) => ({ commit: { message: `${each.messageHeadline}\n\n${each.messageBody}` } })) },
      }));
      const hasNextPage = from + pageSize < open.length;
      return ok(JSON.stringify({ data: { repository: { pullRequests: { pageInfo: { hasNextPage, endCursor: hasNextPage ? String(from + pageSize - 1) : null }, nodes } } } }));
    }
    if (args[1] === "view") return ok(JSON.stringify(viewed[args[2]!]));
    throw new Error(`unexpected ${file} ${args.join(" ")}`);
  };
  return { exec, ran };
}

const request = (links: string[] = []) => ({ task_ref: "T-12", workspaces: [{ repo_path: "/Users/luo/space/pier", branch: "pier/T-12" }], links });

/** A repository directory that is gone. */
const gone: Exec = async (file, args) =>
  file === "git" && args[0] === "remote" ? { code: 128, stdout: "", stderr: "fatal: cannot change to '/Users/luo/space/pier': No such file or directory\n" } : ok("[]");
/** git that does not finish reading the branch. */
const slow: Exec = async (file, args) => (file === "git" && args[0] === "for-each-ref" ? { code: null, stdout: "", stderr: "" } : ok("git@github.com:rubycatco/pier.git\n"));

describe("a Task's open pull requests", () => {
  it("are those whose head is its branch or where the branch is pushed, or whose commits name the Task", async () => {
    const { exec, ran } = machine({
      open: [
        pr(33, "pier/T-12"),
        pr(55, "feat/agent-usage", [commit("Reads usage.\n\nCo-Authored-By: Claude\nPier-Task: T-12")]),
        pr(56, "feat/at-completion"),
        pr(57, "pier/T-120", [commit("Pier-Task: T-120")]),
        pr(58, "feat/other", [commit("Mentions T-12 in passing.\n\nPier-Task: T-17")]),
        pr(59, "feat/same-commit", [], { headRefOid: "abc123", isDraft: true, mergeable: null }),
      ],
    });
    const found = await openPullRequests(request(), exec);
    expect(found.error).toBeUndefined();
    expect(found.open_prs.map((each) => [each.number, each.matched_by])).toEqual([
      [33, "branch"],
      [55, "trailer"],
      [56, "branch"],
      [59, "commit"],
    ]);
    expect(found.open_prs[3]).toEqual({
      repo: "rubycatco/pier",
      number: 59,
      url: "https://github.com/rubycatco/pier/pull/59",
      draft: true,
      mergeable: null,
      head_ref: "feat/same-commit",
      matched_by: "commit",
    });
    // Asked of the repository's own GitHub remote, open ones only.
    const asked = ran.filter((line) => line.startsWith("gh"));
    expect(asked).toHaveLength(1);
    expect(asked[0]).toMatch(/^gh api graphql -f query=.*pullRequests\(states: OPEN.* -F owner=rubycatco -F name=pier$/s);
  });

  it("are read page by page, so one far down a busy repository's list is found too", async () => {
    const others = Array.from({ length: 120 }, (_, index) => pr(100 + index, `feat/other-${index}`));
    const { exec, ran } = machine({ open: [...others, pr(33, "pier/T-12")], pageSize: 50 });
    expect((await openPullRequests(request(), exec)).open_prs.map((each) => each.number)).toEqual([33]);
    expect(ran.filter((line) => line.startsWith("gh")).map((line) => /after=(\d+)/.exec(line)?.[1] ?? "first")).toEqual(["first", "49", "99"]);

    // More than are read: not known, rather than none.
    const busy = machine({ open: Array.from({ length: 1_001 }, (_, index) => pr(100 + index, `feat/other-${index}`)), pageSize: 50 });
    expect((await openPullRequests(request(), busy.exec)).error).toBe("rubycatco/pier has more than 1000 open pull requests, more than are read");
  });

  it("are not claimed by name when they come from a fork, or when their head is named as their base", async () => {
    // A branch that tracks origin/main, as one made from it with tracking on would.
    const { exec } = machine({
      refs: "abc123\tmain\t",
      open: [pr(60, "main", [], { baseRefName: "main", isCrossRepository: true }), pr(61, "pier/T-12", [], { isCrossRepository: true }), pr(62, "main", [], { baseRefName: "main" })],
    });
    expect((await openPullRequests(request(), exec)).open_prs).toEqual([]);
  });

  it("are not claimed by a commit naming the Task when someone else opened them from a fork, and are when the owner did", async () => {
    const naming = [commit("Pier-Task: T-12")];
    const { exec, ran } = machine({
      open: [
        pr(63, "fix/theirs", naming, { isCrossRepository: true, viewerDidAuthor: false }),
        pr(64, "fix/ours", naming, { isCrossRepository: true, viewerDidAuthor: true }),
        // In the repository itself only those who can push to it have a branch, whoever they are.
        pr(65, "fix/colleague", naming, { viewerDidAuthor: false }),
        // Not said is not the owner's; and one at the very commit of the Task's branch is the Task's all the same.
        pr(66, "fix/unsaid", naming, { isCrossRepository: true }),
        pr(67, "fix/same-commit", naming, { isCrossRepository: true, viewerDidAuthor: false, headRefOid: "abc123" }),
      ],
    });
    const found = await openPullRequests(request(), exec);
    expect(found.open_prs.map((each) => [each.number, each.matched_by])).toEqual([
      [64, "trailer"],
      [65, "trailer"],
      [67, "commit"],
    ]);
    expect(ran.find((line) => line.startsWith("gh api"))).toContain(" viewerDidAuthor ");
  });

  it("include a pull request linked from another repository only when it is the Task's, and only while it is open", async () => {
    const theirs = "https://github.com/botiverse/oar/pull/7";
    const mine = "https://github.com/botiverse/oar/pull/8";
    const merged = "https://github.com/botiverse/oar/pull/9";
    const { exec, ran } = machine({
      viewed: {
        [theirs]: pr(7, "fix/other", [commit("Fix.")]),
        // From a fork, as pull requests to others' repositories are.
        [mine]: { ...pr(8, "fix/mine", [commit("Fix.\n\nPier-Task: T-12")], { isCrossRepository: true }), url: mine },
        [merged]: { ...pr(9, "fix/old", [commit("Pier-Task: T-12")]), state: "MERGED" },
      },
    });
    const found = await openPullRequests(request([`Done. Upstream: ${theirs}, ${mine} and ${merged}; here ${"https://github.com/rubycatco/pier/pull/33"}`]), exec);
    expect(found.open_prs.map((each) => `${each.repo}#${each.number}`)).toEqual(["botiverse/oar#8"]);
    // A link into the Task's own repository was answered by reading its open pull requests.
    expect(ran.some((line) => line.includes("pull/33"))).toBe(false);
  });

  it("are none for a repository that is not on GitHub, and GitHub is not asked", async () => {
    const { exec, ran } = machine({ remote: "" });
    expect(await openPullRequests(request(), exec)).toEqual({ open_prs: [] });
    const gitlab = machine({ remote: "https://gitlab.com/rubycatco/pier.git" });
    expect(await openPullRequests(request(), gitlab.exec)).toEqual({ open_prs: [] });
    expect([...ran, ...gitlab.ran].some((line) => line.startsWith("gh"))).toBe(false);
  });

  it("cannot be read when git cannot read the repository, which is not the same as having none", async () => {
    expect(await openPullRequests(request(), gone)).toEqual({
      open_prs: [],
      error: "git could not read /Users/luo/space/pier's remote: fatal: cannot change to '/Users/luo/space/pier': No such file or directory",
    });
    expect((await openPullRequests(request(), slow)).error).toBe("git could not read the branch pier/T-12 in /Users/luo/space/pier: it did not finish");
  });

  it("cannot be read when gh fails, and say why", async () => {
    const { exec } = machine({ gh: { code: 4, stdout: "", stderr: "To get started with GitHub CLI, please run:  gh auth login\n" } });
    expect(await openPullRequests(request(), exec)).toEqual({ open_prs: [], error: "gh said: To get started with GitHub CLI, please run:  gh auth login" });
    const missing = machine({ gh: { code: null, stdout: "", stderr: "spawn gh ENOENT" } });
    expect((await openPullRequests(request(), missing.exec)).error).toBe("gh did not run or did not finish: spawn gh ENOENT");
  });
});

const MERGE = (n: number) => String(n).padStart(4, "0").padEnd(40, "c");
/** A merged pull request as GitHub lists it, changed at `minute` past nine on 12-08. */
const merged = (number: number, headRefName: string, minute: number, messages: string[] = [], extra: Record<string, unknown> = {}) => ({
  number,
  url: `https://github.com/rubycatco/pier/pull/${number}`,
  updatedAt: `2026-12-08T09:${String(minute).padStart(2, "0")}:00Z`,
  mergeCommit: { oid: MERGE(number) },
  headRefName,
  headRefOid: `oid${number}`,
  baseRefName: "main",
  isCrossRepository: false,
  commits: { nodes: messages.map((message) => ({ commit: { message } })) },
  ...extra,
});
const SINCE = "2026-12-08T09:30:00.000Z";
/** A pull request as `gh pr view` says it. */
const view = (number: number, url: string, state: string, message: string) => ({ ...merged(number, "fix/x", 1), url, state, commits: [commit(message)] });
const requestSince = (links: string[] = []) => ({ ...request(links), since: SINCE });

/** GitHub with no open pull requests, and merged ones most recently changed first, a page of `pageSize` at a time. */
function mergedMachine({
  refs = "abc123\tfeat/at-completion\tfeat/at-completion",
  changed = [] as unknown[],
  viewed = {} as Record<string, unknown>,
  pageSize = 50,
  stall = false,
}: { refs?: string; changed?: unknown[]; viewed?: Record<string, unknown>; pageSize?: number; stall?: boolean } = {}) {
  const ran: string[] = [];
  const exec: Exec = async (file, args) => {
    ran.push([file, ...args].join(" "));
    if (file === "git" && args[0] === "remote") return ok("git@github.com:rubycatco/pier.git\n");
    if (file === "git" && args[0] === "for-each-ref") return ok(`${refs}\n`);
    const query = args.find((arg) => arg.startsWith("query=")) ?? "";
    if (file === "gh" && query.includes("states: OPEN")) return ok(JSON.stringify({ data: { repository: { pullRequests: { pageInfo: { hasNextPage: false }, nodes: [] } } } }));
    if (stall) return new Promise<Finished>(() => {});
    if (file === "gh" && query.includes("states: MERGED")) {
      const after = args.find((arg) => arg.startsWith("after="));
      const from = after === undefined ? 0 : Number(after.slice("after=".length)) + 1;
      const hasNextPage = from + pageSize < changed.length;
      const pullRequests = { pageInfo: { hasNextPage, endCursor: hasNextPage ? String(from + pageSize - 1) : null }, nodes: changed.slice(from, from + pageSize) };
      return ok(JSON.stringify({ data: { repository: { pullRequests } } }));
    }
    if (file === "gh" && args[1] === "view") return ok(JSON.stringify(viewed[args[2]!]));
    throw new Error(`unexpected ${file} ${args.join(" ")}`);
  };
  return { exec, ran };
}

describe("a Task's merged pull requests", () => {
  it("are not one someone else opened from a fork, also when the conclusion links to it; one linked in another repository is", async () => {
    const naming = "Pier-Task: T-12";
    const theirs = "https://github.com/rubycatco/pier/pull/50";
    const upstream = "https://github.com/botiverse/oar/pull/8";
    const { exec, ran } = mergedMachine({
      changed: [
        merged(50, "fix/theirs", 59, [naming], { isCrossRepository: true, viewerDidAuthor: false }),
        merged(51, "fix/ours", 58, [naming], { isCrossRepository: true, viewerDidAuthor: true }),
      ],
      // `gh pr view` does not say whose it is.
      viewed: {
        [theirs]: { ...view(50, theirs, "MERGED", naming), isCrossRepository: true },
        [upstream]: { ...view(8, upstream, "MERGED", naming), isCrossRepository: true },
      },
    });
    const found = await mergedPullRequests(requestSince([`Merged ${theirs} and ${upstream}.`]), exec);
    expect(found.merged_error).toBeUndefined();
    expect(found.merged_prs.map((each) => `${each.repo}#${each.number}`)).toEqual(["botiverse/oar#8", "rubycatco/pier#51"]);
    expect(ran.filter((line) => line.startsWith("gh pr view"))).toHaveLength(2);
    expect(ran.find((line) => line.startsWith("gh api") && line.includes("states: MERGED"))).toContain(" viewerDidAuthor ");
  });

  it("are those merged since it was made whose head is its branch or commit, or whose own commits name it", async () => {
    const { exec, ran } = mergedMachine({
      changed: [
        merged(40, "pier/T-12", 59),
        // Squashed or merged into a release branch: what counts is its own commits, not the default branch's.
        merged(41, "feat/rename-channel", 58, ["Rename channels.\n\nCo-Authored-By: x\nPier-Task: T-12"], { baseRefName: "release/1" }),
        merged(42, "feat/same-commit", 57, [], { headRefOid: "abc123" }),
        merged(43, "feat/at-completion", 56, [], { isCrossRepository: true }),
        merged(44, "pier/T-120", 55, ["Pier-Task: T-120"]),
        merged(45, "pier/T-12", 54, [], { mergeCommit: null }),
        merged(46, "feat/other", 31, ["Mentions T-12.\n\nPier-Task: T-17"]),
        // Changed before T-12 was made: neither it nor any after it is looked at.
        merged(47, "pier/T-12", 29),
        merged(48, "pier/T-12", 28),
      ],
    });
    const found = await mergedPullRequests(requestSince(), exec);
    expect(found).toEqual({
      merged_prs: [
        { repo: "rubycatco/pier", number: 40, url: "https://github.com/rubycatco/pier/pull/40", merge_commit: MERGE(40) },
        expect.objectContaining({ number: 41 }),
        expect.objectContaining({ number: 42 }),
      ],
    });
    const asked = ran.filter((line) => line.startsWith("gh"));
    expect(asked).toHaveLength(1);
    expect(asked[0]).toMatch(/pullRequests\(states: MERGED.*orderBy: \{field: UPDATED_AT, direction: DESC\}/s);
  });

  it("are read page by page until one changed before the Task, and say so when there are more than are read", async () => {
    const others = Array.from({ length: 120 }, (_, index) => merged(100 + index, `feat/other-${index}`, 59));
    const { exec, ran } = mergedMachine({ changed: [...others, merged(40, "pier/T-12", 45), merged(41, "pier/T-12", 1)], pageSize: 50 });
    expect((await mergedPullRequests(requestSince(), exec)).merged_prs.map((each) => each.number)).toEqual([40]);
    expect(ran.filter((line) => line.startsWith("gh"))).toHaveLength(3);

    const busy = mergedMachine({ changed: Array.from({ length: 501 }, (_, index) => merged(100 + index, `feat/other-${index}`, 59)), pageSize: 50 });
    expect((await mergedPullRequests(requestSince(), busy.exec)).merged_error).toBe(
      "more than 500 of rubycatco/pier's merged pull requests changed since T-12 was made, more than are read",
    );
  });

  it("are answered a hundred at most, saying how many more there were, so the answer stays one the server reads", async () => {
    const { exec } = mergedMachine({ changed: Array.from({ length: 120 }, (_, index) => merged(100 + index, "pier/T-12", 59)), pageSize: 50 });
    const found = await mergedPullRequests(requestSince(), exec);
    expect(found.merged_prs).toHaveLength(100);
    expect(found.merged_prs.at(-1)?.number).toBe(199);
    expect(found.merged_error).toBe("120 were found, more than the 100 an answer carries");
  });

  it("include a linked one that is the Task's, in its own repository too, also when merged before it was made", async () => {
    const theirs = "https://github.com/botiverse/oar/pull/7";
    const mine = "https://github.com/botiverse/oar/pull/8";
    const open = "https://github.com/botiverse/oar/pull/9";
    const early = "https://github.com/rubycatco/pier/pull/30";
    const { exec } = mergedMachine({
      viewed: {
        [theirs]: view(7, theirs, "MERGED", "Fix."),
        [mine]: view(8, mine, "MERGED", "Fix.\n\nPier-Task: T-12"),
        [open]: { ...view(9, open, "OPEN", "Pier-Task: T-12"), mergeCommit: null },
        [early]: view(30, early, "MERGED", "Pier-Task: T-12"),
      },
    });
    const found = await mergedPullRequests(requestSince([`Upstream: ${theirs}, ${mine}, ${open}; earlier ${early}`]), exec);
    expect(found.merged_prs.map((each) => `${each.repo}#${each.number}`)).toEqual(["botiverse/oar#8", "rubycatco/pier#30"]);
  });

  it("are looked for only by link when the server does not say when the Task was made", async () => {
    const { exec, ran } = mergedMachine({ changed: [merged(40, "pier/T-12", 59)] });
    expect(await mergedPullRequests(request(), exec)).toEqual({ merged_prs: [] });
    expect(ran.some((line) => line.includes("states: MERGED"))).toBe(false);
  });

  it("do not hold the answer back: open ones read quickly are answered when merged ones never come", async () => {
    const { exec } = mergedMachine({ stall: true });
    // The merged ones never come here, so that there is an answer at all is the bound.
    expect(await readPullRequests(requestSince(), exec, 50)).toEqual({ open_prs: [], merged_prs: [], merged_error: "reading them took longer than 0 s" });
  });

  it("cannot be read when gh fails, and the open ones say so too", async () => {
    const { exec } = machine({ gh: { code: 4, stdout: "", stderr: "To get started with GitHub CLI, please run:  gh auth login\n" } });
    expect(await readPullRequests(requestSince(), exec)).toEqual({
      open_prs: [],
      error: "gh said: To get started with GitHub CLI, please run:  gh auth login",
      merged_prs: [],
      merged_error: "gh said: To get started with GitHub CLI, please run:  gh auth login",
    });
  });
});

describe("reading what names a pull request", () => {
  it("finds GitHub's owner and name in the remote's URL", () => {
    for (const url of [
      "git@github.com:rubycatco/pier.git",
      "https://github.com/rubycatco/pier.git",
      "https://github.com/rubycatco/pier",
      "https://token@github.com/rubycatco/pier.git",
      "ssh://git@github.com/rubycatco/pier.git",
    ]) {
      expect(githubRepoOf(url), url).toBe("rubycatco/pier");
    }
    expect(githubRepoOf("git@gitlab.com:rubycatco/pier.git")).toBeUndefined();
  });

  it("finds pull request links once each", () => {
    expect(pullRequestLinks("PR https://github.com/rubycatco/pier/pull/33, again https://github.com/rubycatco/pier/pull/33#issuecomment-1 and issue https://github.com/rubycatco/pier/issues/4")).toEqual([
      { repo: "rubycatco/pier", number: 33, url: "https://github.com/rubycatco/pier/pull/33" },
    ]);
  });

  it("reads the Pier-Task trailer by whole Task", () => {
    expect(namesTask("Fix.\n\nCo-Authored-By: x\nPier-Task: T-12", "T-12")).toBe(true);
    expect(namesTask("pier-task: t-12", "T-12")).toBe(true);
    expect(namesTask("Pier-Task: T-11, T-12", "T-12")).toBe(true);
    expect(namesTask("Pier-Task: T-120", "T-12")).toBe(false);
    expect(namesTask("Follows Pier-Task: T-12 in prose", "T-12")).toBe(false);
  });
});

const unexpectedExit2: Exec = async () => ({ code: 2, stdout: "", stderr: "error: unknown option `bad'" });

describe("git locale isolation in execProgram and branchOf", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("pins LC_ALL=C for git while keeping gh on the daemon's locale, so missing origin is recognized under a non-English locale", async () => {
    const root = await mkdtemp(join(tmpdir(), "pier-task-prs-"));
    try {
      const repo = await makeRepository(join(root, "app"));
      const fakeBin = join(root, "fake-bin");
      const logFile = join(root, "git-locales.log");
      await mkdir(fakeBin);
      const originalPath = process.env.PATH ?? "";
      await writeFile(
        join(fakeBin, "git"),
        [
          "#!/bin/sh",
          'printf "%s\\n" "$LC_ALL" >> "$PIER_TEST_GIT_LOG"',
          'if [ "$LC_ALL" != "C" ]; then',
          '  echo "错误：没有此远程仓库 \'origin\'" >&2',
          "  exit 2",
          "fi",
          'PATH="$PIER_TEST_REAL_PATH" exec git "$@"',
          "",
        ].join("\n"),
      );
      await chmod(join(fakeBin, "git"), 0o755);
      await writeFile(join(fakeBin, "gh"), '#!/bin/sh\nprintf \'{"lcAll":"%s"}\' "$LC_ALL"\n');
      await chmod(join(fakeBin, "gh"), 0o755);

      vi.stubEnv("LC_ALL", "zh_CN.UTF-8");
      vi.stubEnv("LANG", "zh_CN.UTF-8");
      vi.stubEnv("PIER_TEST_REAL_PATH", originalPath);
      vi.stubEnv("PIER_TEST_GIT_LOG", logFile);
      vi.stubEnv("PATH", `${fakeBin}:${originalPath}`);

      expect(await branchOf(execProgram, repo, "pier/T-12")).toBeUndefined();
      expect((await readFile(logFile, "utf8")).trim().split("\n")).toEqual(["C"]);
      const ghResult = await execProgram("gh", ["--version"], { cwd: repo, timeout: 5_000 });
      expect(ghResult.code).toBe(0);
      expect(JSON.parse(ghResult.stdout)).toEqual({ lcAll: "zh_CN.UTF-8" });
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("still throws ReadError when git remote exits 2 for another reason", async () => {
    await expect(branchOf(unexpectedExit2, "/tmp/repo", "pier/T-12")).rejects.toThrow(ReadError);
  });
});
