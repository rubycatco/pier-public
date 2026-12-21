import { describe, expect, it } from "vitest";

import { daemonFrameSchema, parseWith, serverFrameSchema } from "@pier/shared/core";
import type { RepoPullsRequestFrame } from "@pier/shared/protocol";

import { answerRepoPulls, isMissing } from "./repoPulls.ts";
import type { Exec, Finished } from "./taskPrs.ts";

const ok = (stdout: string): Finished => ({ code: 0, stdout, stderr: "" });

/** A closed pull request as the daemon's `--jq` leaves it. `minutesAgo` is from 12:00 UTC on 2026-12-19. */
const listed = (number: number, minutesAgo: number, extra: Record<string, unknown> = {}) => {
  const at = new Date(Date.parse("2026-12-19T12:00:00.000Z") - minutesAgo * 60_000).toISOString();
  return { number, title: `Change ${number}`, author: "ada", merged: true, closed_at: at, updated_at: at, ...extra };
};

/** A `gh` that answers each page of each repository from `pages`, newest first, and records the pages asked for. */
function fakeGh(pages: Record<string, readonly (readonly unknown[] | Error)[]>): { exec: Exec; asked: string[] } {
  const asked: string[] = [];
  const exec: Exec = async (_file, args) => {
    const path = args[1] ?? "";
    asked.push(path);
    const repo = /^repos\/([^/]+\/[^/]+)\/pulls\?/.exec(path)?.[1] ?? "";
    const page = Number(/[?&]page=(\d+)/.exec(path)?.[1] ?? "0");
    const answer = pages[repo]?.[page - 1] ?? [];
    return answer instanceof Error ? { code: 1, stdout: "", stderr: answer.message } : ok(JSON.stringify(answer));
  };
  return { exec, asked };
}

const full = (from: number, minutesAgo: number) => Array.from({ length: 100 }, (_, at) => listed(from - at, minutesAgo + at / 100));

function request(repos: RepoPullsRequestFrame["repos"]): RepoPullsRequestFrame {
  const frame = { type: "repo:pulls_request", request_id: "r1", repos } as const;
  expect(parseWith(serverFrameSchema, frame).ok).toBe(true);
  return frame;
}

const SINCE = "2026-12-19T11:00:00.000Z";

describe("the pull requests closed in a followed repository", () => {
  it("lists those changed since the time asked for, newest first, and stops at the first older one", async () => {
    const { exec, asked } = fakeGh({ "acme/shop": [[listed(3, 5, { merged: false }), listed(2, 30, { title: "x".repeat(300) }), listed(1, 90)]] });
    const answer = await answerRepoPulls(request([{ repo: "acme/shop", since: SINCE }]), { exec });
    expect(parseWith(daemonFrameSchema, answer).ok).toBe(true);
    expect(asked).toEqual(["repos/acme/shop/pulls?state=closed&sort=updated&direction=desc&per_page=100&page=1"]);
    const [shop] = answer.repos;
    expect(shop).toMatchObject({ repo: "acme/shop", read: "all" });
    expect(shop?.pulls.map((each) => [each.number, each.merged])).toEqual([[3, false], [2, true]]);
    // A title is cut, and what GitHub listed of when it changed stays here.
    expect(shop?.pulls[1]?.title).toHaveLength(120);
    expect(shop?.pulls[0]).not.toHaveProperty("updated_at");
  });

  it("reads page after page while each is full and newer, and says where it stopped past the last one", async () => {
    const pages = Array.from({ length: 6 }, (_, at) => full(1000 - at * 100, at));
    const { exec, asked } = fakeGh({ "acme/shop": pages });
    const [shop] = (await answerRepoPulls(request([{ repo: "acme/shop", since: "2026-12-19T00:00:00.000Z" }]), { exec })).repos;
    expect(asked).toHaveLength(5);
    expect(shop?.read).toBe("cut");
    expect(shop?.pulls).toHaveLength(500);
    // Just after the last one listed: all changed then or later was listed.
    const last = pages[4]!.at(-1) as { updated_at: string };
    expect(shop?.cut_at).toBe(new Date(Date.parse(last.updated_at) + 1).toISOString());
  });

  it("says what a failed page leaves, and whether GitHub says the repository is not there", async () => {
    const { exec } = fakeGh({
      "acme/shop": [full(200, 1), new Error("gh: Something went wrong (HTTP 502)")],
      "acme/gone": [new Error("gh: Not Found (HTTP 404)")],
    });
    const answer = await answerRepoPulls(request([{ repo: "acme/shop", since: "2026-12-19T00:00:00.000Z" }, { repo: "acme/gone", since: SINCE }]), { exec });
    expect(answer.repos[0]).toMatchObject({ repo: "acme/shop", read: "partial", error: "gh said: gh: Something went wrong (HTTP 502)" });
    expect(answer.repos[0]?.pulls).toHaveLength(100);
    expect(answer.repos[0]).not.toHaveProperty("missing");
    expect(answer.repos[1]).toMatchObject({ repo: "acme/gone", read: "partial", pulls: [], missing: true });
  });

  it("takes a rate limit for a failure that passes, and any other 403 or a 404 for a repository it cannot read", () => {
    expect(isMissing("gh said: gh: Not Found (HTTP 404)")).toBe(true);
    expect(isMissing("gh said: gh: Resource not accessible by integration (HTTP 403)")).toBe(true);
    expect(isMissing("gh said: gh: API rate limit exceeded for user ID 1. (HTTP 403)")).toBe(false);
    expect(isMissing("gh said: gh: You have exceeded a secondary rate limit. (HTTP 403)")).toBe(false);
    expect(isMissing("gh did not run or did not finish: timed out")).toBe(false);
  });

  it("keeps the answer within a frame: a repository that does not fit is cut where it stopped, the next one not read", async () => {
    const { exec } = fakeGh({ "acme/shop": [full(200, 1), full(100, 2)], "acme/blog": [[listed(9, 1)]] });
    const one = Buffer.byteLength(JSON.stringify({ number: 200, title: "Change 200", author: "ada", merged: true, closed_at: listed(200, 1).closed_at })) + 1;
    const answer = await answerRepoPulls(
      request([{ repo: "acme/shop", since: "2026-12-19T00:00:00.000Z" }, { repo: "acme/blog", since: SINCE }]),
      { exec, budgetBytes: one * 150 },
    );
    expect(answer.repos[0]?.read).toBe("cut");
    expect(answer.repos[0]?.pulls.length).toBeGreaterThan(140);
    expect(answer.repos[0]?.pulls.length).toBeLessThan(151);
    expect(answer.repos[1]).toMatchObject({ repo: "acme/blog", read: "partial", pulls: [], error: "there was no room left in the answer" });
  });

  it("stops reading once its time is up, and says so", async () => {
    const { exec } = fakeGh({ "acme/shop": [full(200, 1)] });
    const [shop] = (await answerRepoPulls(request([{ repo: "acme/shop", since: SINCE }]), { exec, deadlineMs: 0 })).repos;
    expect(shop).toMatchObject({ read: "partial", pulls: [], error: "there was no time left to read it" });
  });
});
