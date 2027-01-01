import { describe, expect, it } from "vitest";

import { daemonFrameSchema, parseWith, serverFrameSchema } from "@pier/shared/core";
import { DAEMON_FRAME_MAX_BYTES, REPO_ITEMS_LIST_MAX, REPO_ITEMS_MAX_NUMBERS, REPO_ITEMS_MAX_REPOS, type RepoItemsFrame, type RepoItemsRequestFrame } from "@pier/shared/protocol";

import { answerRepoItems } from "./repoItems.ts";
import type { Exec, Finished } from "./taskPrs.ts";

const pull = (number: number, extra: Record<string, unknown> = {}) => ({
  kind: "PullRequest",
  number,
  title: `Change ${number}`,
  state: "OPEN",
  isDraft: false,
  authorAssociation: "MEMBER",
  author: { login: "ada" },
  labels: { nodes: [{ name: "bug" }] },
  createdAt: "2026-12-30T10:00:00Z",
  updatedAt: "2026-12-31T10:00:00Z",
  closedAt: null,
  commits: { nodes: [{ commit: { statusCheckRollup: { state: "SUCCESS" } } }] },
  ...extra,
});

const issue = (number: number, extra: Record<string, unknown> = {}) => {
  const { isDraft: _draft, commits: _commits, ...rest } = pull(number);
  return { ...rest, kind: "Issue", ...extra };
};

/** The checks on a pull request's head, as GitHub sums them up. */
const checks = (state: string | null) => ({ commits: { nodes: [{ commit: { statusCheckRollup: state === null ? null : { state } } }] } });

/** What GitHub says of a number it does not know, beside the rest of its answer. */
const notThere = (number: number) => ({
  type: "NOT_FOUND",
  path: ["repository", `n${number}`],
  message: `Could not resolve to an issue or pull request with the number of ${number}.`,
});

const isFinished = (answer: Record<string, unknown> | Finished): answer is Finished => typeof answer.stdout === "string";

/** A `gh` that prints each repository's answer, ending with 1 when it has errors, as the real one does. */
function fakeGh(answers: Record<string, Record<string, unknown> | Finished>): { exec: Exec; asked: (readonly string[])[] } {
  const asked: (readonly string[])[] = [];
  const exec: Exec = async (_file, args) => {
    asked.push(args);
    const field = (key: string): string => args.find((arg) => arg.startsWith(`${key}=`))?.slice(key.length + 1) ?? "";
    const answer = answers[`${field("owner")}/${field("name")}`]!;
    if (isFinished(answer)) return answer;
    const errors = (answer.errors ?? []) as { readonly message: string }[];
    return { code: errors.length === 0 ? 0 : 1, stdout: JSON.stringify(answer), stderr: errors.map((each) => `gh: ${each.message}\n`).join("") };
  };
  return { exec, asked };
}

const repository = (fields: Record<string, unknown>, errors?: readonly unknown[]) => ({
  data: { repository: { visibility: "PRIVATE", ...fields } },
  ...(errors === undefined ? {} : { errors }),
});

async function ask(repos: RepoItemsRequestFrame["repos"], exec: Exec, options: { readonly budgetBytes?: number } = {}): Promise<RepoItemsFrame["repos"]> {
  const frame = { type: "repo:items_request", request_id: "r1", repos } as const;
  expect(parseWith(serverFrameSchema, frame).ok).toBe(true);
  const answer = await answerRepoItems(frame, { exec, ...options });
  expect(parseWith(daemonFrameSchema, answer).ok).toBe(true);
  return answer.repos;
}

describe("pull requests and issues as they stand", () => {
  it("reads those asked by number in one question, whichever they are, each once", async () => {
    const { exec, asked } = fakeGh({
      "acme/shop": repository({
        n994: pull(994, { state: "MERGED", closedAt: "2026-12-31T09:00:00Z" }),
        n12: issue(12, { state: "CLOSED", closedAt: "2026-12-31T08:00:00Z", author: null, authorAssociation: "NONE" }),
      }),
    });
    const [shop] = await ask([{ repo: "acme/shop", numbers: [994, 12, 994] }], exec);
    expect(asked).toHaveLength(1);
    expect(asked[0]!.filter((arg) => arg.includes("n994:"))).toHaveLength(1);
    expect(shop).toEqual({
      repo: "acme/shop",
      public: false,
      absent: [],
      items: [
        {
          number: 994, kind: "pull", state: "merged", title: "Change 994", author: "ada", association: "MEMBER", labels: ["bug"],
          created_at: "2026-12-30T10:00:00.000Z", updated_at: "2026-12-31T10:00:00.000Z", closed_at: "2026-12-31T09:00:00.000Z",
        },
        {
          number: 12, kind: "issue", state: "closed", title: "Change 12", author: "ghost", association: "NONE", labels: ["bug"],
          created_at: "2026-12-30T10:00:00.000Z", updated_at: "2026-12-31T10:00:00.000Z", closed_at: "2026-12-31T08:00:00.000Z",
        },
      ],
    });
  });

  it("keeps the rest when a number is not there, though gh ends with 1", async () => {
    const { exec } = fakeGh({ "acme/shop": repository({ n994: pull(994), n99999: null }, [notThere(99999)]) });
    const [shop] = await ask([{ repo: "acme/shop", numbers: [994, 99999] }], exec);
    expect(shop?.items.map((item) => item.number)).toEqual([994]);
    expect(shop?.absent).toEqual([99999]);
    expect(shop).not.toHaveProperty("error");
  });

  it("does not take a number GitHub failed on for one that is not there", async () => {
    const failed = { type: "INTERNAL", path: ["repository", "n7"], message: "Something went wrong" };
    const { exec } = fakeGh({ "acme/shop": repository({ n994: pull(994), n7: null }, [failed]) });
    const [shop] = await ask([{ repo: "acme/shop", numbers: [994, 7] }], exec);
    expect(shop).toMatchObject({ absent: [], error: "Something went wrong" });
    expect(shop?.items).toHaveLength(1);
    expect(shop).not.toHaveProperty("missing");
  });

  it("takes only GitHub's word on the number itself for its not being there, not on a part of it", async () => {
    // A part that may be null leaves the rest of the pull request there; one that may not takes it whole along.
    const author = { type: "NOT_FOUND", path: ["repository", "n7", "author"], message: "Could not resolve to a User." };
    const commit = { type: "NOT_FOUND", path: ["repository", "n8", "commits", "nodes", 0, "commit"], message: "Could not resolve to a Commit." };
    const { exec } = fakeGh({
      "acme/part": repository({ n994: pull(994), n7: pull(7, { author: null }) }, [author]),
      "acme/whole": repository({ n994: pull(994), n8: null, n99999: null }, [notThere(99999), commit]),
    });
    const [part, whole] = await ask([{ repo: "acme/part", numbers: [994, 7] }, { repo: "acme/whole", numbers: [994, 8, 99999] }], exec);
    expect(part?.items.map((item) => item.number)).toEqual([994, 7]);
    expect(part).toMatchObject({ absent: [], error: author.message });
    expect(whole?.items.map((item) => item.number)).toEqual([994]);
    expect(whole).toMatchObject({ absent: [99999], error: commit.message });
  });

  it("leaves one unread whose state it does not know, or that is not in the answer", async () => {
    const { exec } = fakeGh({ "acme/shop": repository({ n994: pull(994), n7: pull(7, { state: "QUEUED" }), n8: issue(8, { state: "MERGED" }), n9: null }) });
    const [shop] = await ask([{ repo: "acme/shop", numbers: [994, 7, 8, 9, 10] }], exec);
    expect(shop?.items.map((item) => item.number)).toEqual([994]);
    expect(shop).toMatchObject({ absent: [], error: "GitHub did not answer as asked" });
  });

  it("tells a repository that is not there from a failure that passes, each beside the others' answers", async () => {
    const gone = { type: "NOT_FOUND", path: ["repository"], message: "Could not resolve to a Repository with the name 'acme/gone'." };
    const { exec } = fakeGh({
      "acme/shop": repository({ n994: pull(994) }),
      "acme/gone": { data: { repository: null }, errors: [gone] },
      "acme/busy": { errors: [{ type: "RATE_LIMITED", message: "API rate limit exceeded for user ID 1." }] },
      "acme/down": { code: 1, stdout: "<html>Bad gateway</html>", stderr: "gh: HTTP 502\n" },
      "acme/slow": { code: null, stdout: '{"data":{"repo', stderr: "" },
    });
    const numbers = [994];
    const answers = await ask(["shop", "gone", "busy", "down", "slow"].map((name) => ({ repo: `acme/${name}`, numbers })), exec);
    expect(answers.map(({ repo, items, absent, error, missing }) => [repo, items.length, absent.length, error, missing])).toEqual([
      ["acme/shop", 1, 0, undefined, undefined],
      ["acme/gone", 0, 0, gone.message, true],
      ["acme/busy", 0, 0, "API rate limit exceeded for user ID 1.", undefined],
      ["acme/down", 0, 0, "gh said: gh: HTTP 502", undefined],
      ["acme/slow", 0, 0, "gh did not run or did not finish", undefined],
    ]);
  });

  it("says how the checks of an open one stand, and nothing of them once it is closed", async () => {
    const { exec } = fakeGh({
      "acme/shop": repository({
        n101: pull(101, checks("FAILURE")),
        n102: pull(102, { ...checks("PENDING"), isDraft: true }),
        n103: pull(103, checks(null)),
        n104: pull(104, { ...checks("FAILURE"), state: "CLOSED" }),
      }),
    });
    const [shop] = await ask([{ repo: "acme/shop", numbers: [101, 102, 103, 104] }], exec);
    expect(shop?.items.map(({ state, checks: stand }) => [state, stand])).toEqual([
      ["open", "failed"],
      ["draft", "running"],
      ["open", undefined],
      ["closed", undefined],
    ]);
  });

  it("lists what is open when asked, and whether anyone can read the repository", async () => {
    const { exec, asked } = fakeGh({
      "acme/shop": repository({
        visibility: "PUBLIC",
        openPulls: { totalCount: 1, nodes: [pull(9)] },
        openIssues: { totalCount: 140, nodes: [issue(8), null] },
      }),
      "acme/spec": repository({ n3: issue(3) }),
    });
    const [shop, spec] = await ask([{ repo: "acme/shop", numbers: [], open: true }, { repo: "acme/spec", numbers: [3] }], exec);
    expect(shop?.public).toBe(true);
    expect(shop?.open_pulls?.items.map((item) => item.number)).toEqual([9]);
    expect(shop?.open_issues).toMatchObject({ total: 140, items: [{ number: 8, kind: "issue" }] });
    expect(shop).not.toHaveProperty("error");
    expect(spec).not.toHaveProperty("open_pulls");
    expect(asked.map((args) => args.some((arg) => arg.includes("openPulls:")))).toEqual([true, false]);
  });

  it("asks nothing of a repository of which nothing is wanted, and never for a body or a comment", async () => {
    const { exec, asked } = fakeGh({ "acme/shop": repository({ n994: pull(994) }) });
    const [none] = await ask([{ repo: "acme/none", numbers: [] }, { repo: "acme/shop", numbers: [994], open: true }], exec);
    expect(none).toEqual({ repo: "acme/none", items: [], absent: [] });
    expect(asked).toHaveLength(1);
    expect(asked[0]!.join(" ")).not.toMatch(/\bbody|\bcomments/i);
    // A repository may be named as a number is: `-F` would send one.
    expect(asked[0]).not.toContain("-F");
  });

  it("fits in a frame at its largest, what was asked by number first", async () => {
    const title = "票".repeat(300);
    const labels = { nodes: Array.from({ length: 12 }, () => ({ name: "签".repeat(60) })) };
    const numbers = Array.from({ length: REPO_ITEMS_MAX_NUMBERS }, (_, at) => at + 1);
    const nodes = Array.from({ length: REPO_ITEMS_LIST_MAX }, (_, at) => pull(1000 + at, { title, labels }));
    const largest = repository({
      ...Object.fromEntries(numbers.map((number) => [`n${number}`, pull(number, { title, labels })])),
      openPulls: { totalCount: 500, nodes },
      openIssues: { totalCount: 500, nodes: nodes.map((node) => ({ ...node, kind: "Issue" })) },
    });
    const names = Array.from({ length: REPO_ITEMS_MAX_REPOS }, (_, at) => `acme/r${at}`);
    const { exec } = fakeGh(Object.fromEntries(names.map((name) => [name, largest])));
    const answers = await ask(names.map((repo) => ({ repo, numbers, open: true })), exec);
    expect(Buffer.byteLength(JSON.stringify(answers))).toBeLessThan(DAEMON_FRAME_MAX_BYTES);
    expect(answers[0]?.items).toHaveLength(REPO_ITEMS_MAX_NUMBERS);
    expect(answers.at(-1)).toMatchObject({ items: [], error: "there was no room left in the answer" });

    const [cut] = await ask([{ repo: "acme/r0", numbers: [], open: true }], exec, { budgetBytes: 20_000 });
    expect(cut?.open_pulls?.total).toBe(500);
    expect(cut?.open_pulls?.items.length).toBeGreaterThan(0);
    expect(cut?.open_pulls?.items.length).toBeLessThan(REPO_ITEMS_LIST_MAX);
  });
});
