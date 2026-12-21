import { describe, expect, it, vi } from "vitest";

import { daemonFrameSchema, parseWith, serverFrameSchema } from "@pier/shared/core";
import type { ReleaseWatchRequestFrame } from "@pier/shared/protocol";

import { answerReleaseWatch, liveDeployment } from "./releaseWatch.ts";
import type { Exec, Finished } from "./taskPrs.ts";

const ok = (stdout: string): Finished => ({ code: 0, stdout, stderr: "" });
const sha = (digit: string): string => digit.repeat(40);
const OLD = sha("a");
const NEW = sha("b");
const M1 = sha("1");
const M2 = sha("2");
const M3 = sha("3");
const M4 = sha("4");

/** A deployment as GitHub's GraphQL lists it. */
const node = (id: number, commit: string, state: string, at = "2026-12-19T16:41:18Z") => ({ databaseId: id, commitOid: commit, latestStatus: { state, createdAt: at } });

/**
 * A `gh` that lists `deployments` (with `more` past them when asked) and answers compares from `inside`
 * (`base...head` → status), recording each call. A compare it has no answer for fails as GitHub's 404 does.
 */
function fakeGh(deployments: unknown[] | Error, inside: Record<string, string>, more = false): { exec: Exec; compares: string[]; queries: string[] } {
  const compares: string[] = [];
  const queries: string[] = [];
  const exec: Exec = async (_file, args) => {
    if (args[1] === "graphql") {
      queries.push(args.find((arg) => arg.startsWith("query=")) ?? "");
      if (deployments instanceof Error) return { code: 1, stdout: "", stderr: deployments.message };
      return ok(JSON.stringify({ data: { repository: { deployments: { nodes: deployments, pageInfo: { hasNextPage: more } } } } }));
    }
    const range = /compare\/([0-9a-f]+\.\.\.[0-9a-f]+)/.exec(args[1] ?? "")?.[1] ?? "";
    compares.push(range);
    const status = inside[range];
    return status === undefined ? { code: 1, stdout: "", stderr: "gh: Not Found (HTTP 404)" } : ok(JSON.stringify({ status }));
  };
  return { exec, compares, queries };
}

/** A request, as the server's frame schema lets it through. */
function request(repos: ReleaseWatchRequestFrame["repos"]): ReleaseWatchRequestFrame {
  const frame = { type: "release:watch_request", request_id: "r1", repos } as const;
  expect(parseWith(serverFrameSchema, frame).ok).toBe(true);
  return frame;
}

describe("the deployment taken as live", () => {
  it("is the newest whose latest status is success, passing over those queued, failed or replaced", async () => {
    const { exec } = fakeGh([node(9, NEW, "IN_PROGRESS"), node(8, OLD, "FAILURE"), node(7, OLD, "SUCCESS", "2026-12-19T15:02:39Z"), node(6, M1, "INACTIVE")], {});
    expect(await liveDeployment(exec, "/", "acme/shop")).toEqual({ id: 7, commit: OLD, live_at: "2026-12-19T15:02:39.000Z" });
    expect(await liveDeployment(fakeGh([node(6, M1, "INACTIVE")], {}).exec, "/", "acme/shop")).toBeNull();
    expect(await liveDeployment(fakeGh([], {}).exec, "/", "acme/shop")).toBeNull();
  });

  it("is the one marked success last, though another was created after it", async () => {
    const { exec } = fakeGh([node(8, NEW, "SUCCESS", "2026-12-19T11:30:00Z"), node(7, OLD, "SUCCESS", "2026-12-19T11:40:00Z")], {});
    expect(await liveDeployment(exec, "/", "acme/shop")).toEqual({ id: 7, commit: OLD, live_at: "2026-12-19T11:40:00.000Z" });
  });

  it("is the one marked success last of the newest 100, however many failed ones were created after both", async () => {
    // T-1305:34: with 18, 19 or 20 newer failures, the two successes once fell on one page or across two.
    for (const count of [18, 19, 20]) {
      const failed = Array.from({ length: count }, (_, n) => node(100 - n, NEW, "FAILURE"));
      const { exec, queries } = fakeGh([...failed, node(8, M1, "SUCCESS", "2026-12-19T11:30:00Z"), node(7, OLD, "SUCCESS", "2026-12-19T11:40:00Z")], {});
      // oxlint-disable-next-line no-await-in-loop -- one case after the other.
      expect(await liveDeployment(exec, "/", "acme/shop")).toEqual({ id: 7, commit: OLD, live_at: "2026-12-19T11:40:00.000Z" });
      expect(queries).toHaveLength(1);
      expect(queries[0]).toContain("first: 100");
    }
  });

  it("says none only when the repository has no more, and does not say none when it stops looking", async () => {
    const failed = Array.from({ length: 100 }, (_, n) => node(200 - n, NEW, "FAILURE"));
    expect(await liveDeployment(fakeGh(failed, {}).exec, "/", "acme/shop")).toBeNull();
    const more = fakeGh(failed, {}, true);
    await expect(liveDeployment(more.exec, "/", "acme/shop")).rejects.toThrow("none of the newest 100 deployments is marked success");
    const answer = await answerReleaseWatch(request([{ repo: "acme/shop", known: { id: 7, commit: OLD }, commits: [{ commit: M1, live: false }] }]), { exec: more.exec, cwd: "/" });
    expect(answer.repos).toEqual([{ repo: "acme/shop", commits: [], error: "none of the newest 100 deployments is marked success" }]);
    expect(more.compares).toEqual([]);
  });
});

describe("answering what is live", () => {
  it("places, in a deployment already known, only the commits not known in it", async () => {
    const { exec, compares } = fakeGh([node(7, OLD, "SUCCESS")], { [`${M2}...${OLD}`]: "ahead" });
    const answer = await answerReleaseWatch(
      request([{ repo: "acme/shop", known: { id: 7, commit: OLD }, commits: [{ commit: M1, live: false }, { commit: M2 }, { commit: M3 }] }]),
      { exec, cwd: "/" },
    );
    expect(compares).toEqual([`${M2}...${OLD}`, `${M3}...${OLD}`]);
    // M3's compare failed: it is left unplaced, never said not live.
    expect(answer.repos).toEqual([{ repo: "acme/shop", deployment: { id: 7, commit: OLD, live_at: "2026-12-19T16:41:18.000Z" }, commits: [{ commit: M2, live: true }, { commit: M3 }] }]);
    expect(parseWith(daemonFrameSchema, answer).ok).toBe(true);
  });

  it("places every commit in a new deployment, keeps what the old one had when it is in the new one, and asks of the old one only for one new to it", async () => {
    const { exec, compares } = fakeGh([node(8, NEW, "SUCCESS")], {
      [`${OLD}...${NEW}`]: "ahead",
      [`${M2}...${NEW}`]: "ahead",
      [`${M2}...${OLD}`]: "behind",
      [`${M3}...${NEW}`]: "diverged",
      [`${M4}...${NEW}`]: "identical",
      [`${M4}...${OLD}`]: "ahead",
    });
    const answer = await answerReleaseWatch(
      request([{ repo: "acme/shop", known: { id: 7, commit: OLD }, commits: [{ commit: M1, live: true }, { commit: M2, live: false }, { commit: M3 }, { commit: M4 }] }]),
      { exec, cwd: "/" },
    );
    // M1 was in the old one, which is in the new one: not asked again. M2 was known not in the old one: not asked of it.
    expect(compares).toEqual([`${OLD}...${NEW}`, `${M2}...${NEW}`, `${M3}...${NEW}`, `${M4}...${NEW}`, `${M4}...${OLD}`]);
    expect(answer.repos[0]).toEqual({
      repo: "acme/shop",
      deployment: { id: 8, commit: NEW, live_at: "2026-12-19T16:41:18.000Z" },
      forward: true,
      commits: [{ commit: M1, live: true }, { commit: M2, live: true }, { commit: M3, live: false }, { commit: M4, live: true, was: true }],
    });
  });

  it("after a rollback, places again what the old one had", async () => {
    const { exec, compares } = fakeGh([node(9, OLD, "SUCCESS")], { [`${NEW}...${OLD}`]: "behind", [`${M1}...${OLD}`]: "behind" });
    const answer = await answerReleaseWatch(request([{ repo: "acme/shop", known: { id: 8, commit: NEW }, commits: [{ commit: M1, live: true }] }]), { exec, cwd: "/" });
    expect(compares).toEqual([`${NEW}...${OLD}`, `${M1}...${OLD}`]);
    expect(answer.repos[0]).toMatchObject({ forward: false, commits: [{ commit: M1, live: false }] });
  });

  it("says a repository it cannot read, or one with no deployment, and goes on with the rest", async () => {
    const failing = fakeGh(new Error("GraphQL: Could not resolve to a Repository"), {});
    const none = fakeGh([], {});
    const unreadable = await answerReleaseWatch(request([{ repo: "acme/gone", commits: [{ commit: M1 }] }]), { exec: failing.exec, cwd: "/" });
    expect(unreadable.repos).toEqual([{ repo: "acme/gone", commits: [], error: "gh said: GraphQL: Could not resolve to a Repository" }]);
    const empty = await answerReleaseWatch(request([{ repo: "acme/none", commits: [{ commit: M1 }] }, { repo: "acme/other", commits: [] }]), { exec: none.exec, cwd: "/" });
    expect(empty.repos).toEqual([{ repo: "acme/none", deployment: null, commits: [] }, { repo: "acme/other", deployment: null, commits: [] }]);
    expect(none.compares).toEqual([]);
  });

  it("leaves unplaced what there is no time left for", async () => {
    const { exec, compares } = fakeGh([node(7, OLD, "SUCCESS")], { [`${M1}...${OLD}`]: "ahead" });
    const answer = await answerReleaseWatch(request([{ repo: "acme/shop", commits: [{ commit: M1 }] }]), { exec, cwd: "/", deadlineMs: -1 });
    expect(answer.repos).toEqual([{ repo: "acme/shop", commits: [], error: "there was no time left to read it" }]);
    expect(compares).toEqual([]);
  });

  it("gives each read only the time left before the deadline, so a slow GitHub cannot keep the answer past it", async () => {
    vi.useFakeTimers();
    try {
      // Each compare takes 200 ms, as `execFile` does it: killed, with no exit code, when its timeout comes first.
      const timeouts: Record<string, number> = {};
      const exec: Exec = async (_file, args, { timeout }) => {
        if (args[1] === "graphql") return ok(JSON.stringify({ data: { repository: { deployments: { nodes: [node(8, NEW, "SUCCESS")] } } } }));
        const range = /compare\/([0-9a-f]+\.\.\.[0-9a-f]+)/.exec(args[1] ?? "")?.[1] ?? "";
        timeouts[range] = timeout;
        const slow = range !== `${OLD}...${NEW}`;
        await new Promise((resolve) => setTimeout(resolve, slow ? Math.min(200, timeout) : 0));
        return slow && timeout < 200 ? { code: null, stdout: "", stderr: "" } : ok(JSON.stringify({ status: "ahead" }));
      };
      const answering = answerReleaseWatch(request([{ repo: "acme/shop", known: { id: 7, commit: OLD }, commits: [{ commit: M1 }] }]), { exec, cwd: "/", deadlineMs: 250 });
      await vi.advanceTimersByTimeAsync(1_000);
      const answer = await answering;
      // In the new one, read in time; whether it was in the old one, given the 50 ms left, cut off and left unknown.
      expect(answer.repos[0]?.commits).toEqual([{ commit: M1, live: true }]);
      expect(timeouts[`${M1}...${NEW}`]).toBe(250);
      expect(timeouts[`${M1}...${OLD}`]).toBe(50);
    } finally {
      vi.useRealTimers();
    }
  });
});
