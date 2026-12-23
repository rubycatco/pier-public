import { describe, expect, it } from "vitest";

import {
  compactVersion,
  createReleaseTracker,
  sameBuild,
  formatBuildSummary,
  formatBuiltTimestamp,
  formatReleaseTip,
  formatVersionLabel,
  groupChangelogEntries,
  hasReleaseBuild,
  publicReleaseNotes,
  releaseFingerprint,
  shortCommit,
} from "./release.ts";

const SHA_A = "5436f5f3092672df83cc2b330fe26bfceabb33c6";
const SHA_B = "f30a7689061234567890abcdef1234567890abcd";

describe("release formatting", () => {
  it("shortens 40-character git commit SHAs and untagged 0.0.0-<sha> version strings", () => {
    expect(shortCommit(undefined)).toBeUndefined();
    expect(shortCommit("   ")).toBeUndefined();
    expect(shortCommit(SHA_A)).toBe("5436f5f");
    expect(shortCommit("abc1234")).toBe("abc1234");

    expect(compactVersion("v0.4.2")).toBe("v0.4.2");
    expect(compactVersion(`0.0.0-${SHA_A}`)).toBe("0.0.0-5436f5f");
    expect(compactVersion("v0.4.2-rc.1")).toBe("v0.4.2-rc.1");
  });

  it("formats version labels across loading, tagged releases, commit builds and source checkouts", () => {
    expect(formatVersionLabel(undefined)).toBe("Pier");
    expect(formatVersionLabel({})).toBe("Pier · dev");
    expect(formatVersionLabel({ version: "v0.4.2", commit: SHA_A })).toBe("Pier v0.4.2");
    expect(formatVersionLabel({ version: `0.0.0-${SHA_A}`, commit: SHA_A })).toBe("Pier 0.0.0-5436f5f");
    expect(formatVersionLabel({ commit: SHA_A })).toBe("Pier 5436f5f");
    expect(hasReleaseBuild(undefined)).toBe(false);
    expect(hasReleaseBuild({})).toBe(false);
    expect(hasReleaseBuild({ commit: SHA_A })).toBe(true);
  });

  it("labels built_at explicitly as Built time in both compact summaries and tooltips", () => {
    const now = new Date("2026-12-08T12:00:00.000Z");
    const summary = formatBuildSummary(
      { version: `0.0.0-${SHA_A}`, commit: SHA_A, built_at: "2026-12-07T11:56:24.000Z" },
      now,
    );
    expect(summary).toMatch(/^5436f5f · Built /);
    expect(summary).not.toMatch(/deployed/i);

    expect(formatBuildSummary({ commit: SHA_A }, now)).toBe("Commit 5436f5f");
    expect(formatBuildSummary({ built_at: "2026-12-07T11:56:24.000Z" }, now)).toMatch(/^Built /);
    expect(formatBuildSummary({}, now)).toBeUndefined();

    const tip = formatReleaseTip(
      { version: "v0.4.2", commit: SHA_A, built_at: "2026-12-07T11:56:24.000Z" },
      false,
      now,
    );
    expect(tip).toContain("Pier v0.4.2");
    expect(tip).toContain("Commit 5436f5f30926");
    expect(tip).toContain("Built ");
    expect(tip).toContain("View changelog");

    expect(formatBuiltTimestamp("not-a-date", now)).toEqual({ short: "not-a-date", full: "not-a-date" });
  });
});

describe("publicReleaseNotes", () => {
  it("links a server built from the published source to its notes, and no other", () => {
    expect(publicReleaseNotes({ version: "v0.31.0" })).toMatchObject({
      version: "v0.31.0",
      notes: "https://github.com/rubycatco/pier-public/releases/tag/v0.31.0",
    });
    // A deployed build has a changelog of its own, also when its commit carries a tag.
    expect(publicReleaseNotes({ version: "v0.31.0", commit: SHA_A })).toBeUndefined();
    expect(publicReleaseNotes({ version: `0.0.0-${SHA_A}` })).toBeUndefined();
    expect(publicReleaseNotes({})).toBeUndefined();
    expect(publicReleaseNotes(undefined)).toBeUndefined();
  });
});

describe("createReleaseTracker", () => {
  it("flags a stale page when the server moves to a new commit, rebuild, or rollback", () => {
    const tracker = createReleaseTracker();
    const first = { version: `0.0.0-${SHA_A}`, commit: SHA_A, built_at: "2026-12-07T10:00:00.000Z" };
    const second = { version: `0.0.0-${SHA_B}`, commit: SHA_B, built_at: "2026-12-07T11:00:00.000Z" };
    const rebuiltFirst = { version: "v0.1.0", commit: SHA_A, built_at: "2026-12-07T12:00:00.000Z" };

    expect(tracker.observe(undefined)).toEqual({ baseline: undefined, stale: false });
    expect(tracker.observe(first)).toEqual({ baseline: first, stale: false });
    expect(tracker.observe(first)).toEqual({ baseline: first, stale: false });

    // A transient undefined while offline does not clear the baseline or claim staleness.
    expect(tracker.observe(undefined)).toEqual({ baseline: first, stale: false });

    // Forward deployment to a new commit.
    expect(tracker.observe(second)).toEqual({ baseline: first, stale: true });

    // Rebuilding/tagging the original commit with new metadata also differs from baseline.
    expect(tracker.observe(rebuiltFirst)).toEqual({ baseline: first, stale: true });
  });

  it("flags a page built from another commit than the server from the first answer on (T-579)", () => {
    const first = { version: `0.0.0-${SHA_A}`, commit: SHA_A, built_at: "2026-12-07T10:00:00.000Z" };
    const second = { version: `0.0.0-${SHA_B}`, commit: SHA_B, built_at: "2026-12-07T11:00:00.000Z" };

    // A cached page from build A meets a server already running B.
    const cached = createReleaseTracker(SHA_A);
    expect(cached.observe(second)).toEqual({ baseline: second, stale: true });
    expect(cached.observe(second)).toMatchObject({ stale: true });

    // The page matches the server, abbreviated or not; a later deploy still flags it.
    const fresh = createReleaseTracker(SHA_A.slice(0, 7));
    expect(fresh.observe(first)).toEqual({ baseline: first, stale: false });
    expect(fresh.observe(second)).toMatchObject({ stale: true });

    // A server without a commit falls back to comparing with the first answer.
    const noServerCommit = createReleaseTracker(SHA_A);
    expect(noServerCommit.observe({ version: "v0.1.0" })).toMatchObject({ stale: false });
    expect(sameBuild(SHA_A, SHA_A.slice(0, 7).toUpperCase())).toBe(true);
    expect(sameBuild(SHA_A, SHA_B)).toBe(false);
  });

  it("flags a page of another published version, whose source names no commit (T-1733)", () => {
    const cached = createReleaseTracker("v0.31.0");
    expect(cached.observe({ version: "v0.31.1" })).toMatchObject({ stale: true });

    const fresh = createReleaseTracker("v0.31.1");
    expect(fresh.observe({ version: "v0.31.1" })).toMatchObject({ stale: false });
    expect(fresh.observe({ version: "v0.31.10" })).toMatchObject({ stale: true });
    // The same server, now deployed with a manifest of its own.
    expect(fresh.observe({ version: `0.0.0-${SHA_A}`, commit: SHA_A })).toMatchObject({ stale: true });
    // One that names no version cannot be compared with the page, only with what it said first.
    expect(createReleaseTracker("v0.31.0").observe({})).toMatchObject({ stale: false });
  });

  it("does not nag when an unversioned local source server restarts without a release manifest", () => {
    const tracker = createReleaseTracker();
    expect(releaseFingerprint({})).toBeUndefined();

    expect(tracker.observe({})).toEqual({
      baseline: { version: undefined, commit: undefined, built_at: undefined },
      stale: false,
    });
    expect(tracker.observe({})).toMatchObject({ stale: false });

    // Moving from an unversioned checkout to a packaged release does flag staleness.
    expect(tracker.observe({ version: "v0.1.0", commit: SHA_A, built_at: "2026-12-07T10:00:00.000Z" })).toMatchObject({
      stale: true,
    });
  });
});

describe("groupChangelogEntries", () => {
  it("combines consecutive notes from the same pull request in server order", () => {
    expect(groupChangelogEntries([])).toEqual([]);
    expect(
      groupChangelogEntries([
        { pr: 72, text: "Publish the server version and deployment changelog." },
        { pr: 72, text: "Read deployed release notes from GET /api/changelog.", audience: "agent" },
        { pr: 70, text: "Discover an instance's API version anonymously.", audience: "agent" },
        { pr: 68, text: "Keep the last runtime usage reading until Refresh." },
      ]),
    ).toEqual([
      {
        pr: 72,
        notes: [
          { text: "Publish the server version and deployment changelog." },
          { text: "Read deployed release notes from GET /api/changelog.", audience: "agent" },
        ],
      },
      {
        pr: 70,
        notes: [{ text: "Discover an instance's API version anonymously.", audience: "agent" }],
      },
      {
        pr: 68,
        notes: [{ text: "Keep the last runtime usage reading until Refresh." }],
      },
    ]);
  });
});
