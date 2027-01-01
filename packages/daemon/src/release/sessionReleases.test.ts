import { mkdtemp, readdir, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { sessionReleases, type SessionReleases } from "./sessionReleases.ts";
import { fakeVersions } from "./testing.ts";

const A = "a".repeat(40);
const B = "b".repeat(40);
const C = "c".repeat(40);
const D = "d".repeat(40);
const RUN = "5e000000-0000-4000-8000-000000000001";

let directory: string;
beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), "pier-releases-"));
});
afterEach(async () => {
  await rm(directory, { recursive: true, force: true });
});

/** Tells the session what the block for it says, as a turn that has the input does. */
async function tell(releases: SessionReleases, sessionId: string, fresh = false): Promise<string> {
  const block = await releases.blockFor(sessionId, { fresh, runId: RUN });
  releases.markSeen(sessionId, sessionId, block);
  await releases.settled();
  return block.text;
}

describe("the versions a session is told", () => {
  it("are told once, then not again while they stay, also to a later daemon that reads them from disk", async () => {
    const fake = fakeVersions({ version: "v1.1.0", commit: A });
    const releases = sessionReleases(directory, fake.versions);

    expect(await tell(releases, "s1", true)).toMatch(/^<pier-version>\nPier server v1\.1\.0 \(aaaaaaa\)/);
    expect(await tell(releases, "s1")).toBe("");
    expect(await tell(sessionReleases(directory, fake.versions), "s1")).toBe("");
    expect(fake.asked).toEqual([]);
  });

  it("are kept for this user alone", async () => {
    const own = join(directory, "releases");
    await tell(sessionReleases(own, fakeVersions({ version: "v1.1.0", commit: A }).versions), "s1", true);

    const [file] = await readdir(own);
    expect([(await stat(own)).mode & 0o777, (await stat(join(own, file!))).mode & 0o777]).toEqual([0o700, 0o600]);
  });

  it("are told whole to a session from before they were kept", async () => {
    const releases = sessionReleases(directory, fakeVersions({ version: "v1.1.0", commit: A }).versions);

    expect(await tell(releases, "older session")).toMatch(/^<pier-version>\n/);
  });

  it("are told to each of two sessions from its own deployment to the same new one, with all of its difference", async () => {
    const fake = fakeVersions({ version: "v1.0.0", commit: A });
    const releases = sessionReleases(directory, fake.versions);
    await tell(releases, "from A", true);
    fake.server = { version: "v1.1.0", commit: B };
    await tell(releases, "from B", true);
    fake.server = { version: "v1.2.0", commit: C };
    fake.changelog(A, C, [{ pr: 3, text: "Three." }, { pr: 2, text: "Two." }]);
    fake.changelog(B, C, [{ pr: 3, text: "Three." }]);

    const fromA = await tell(releases, "from A");
    const fromB = await tell(releases, "from B");

    expect(fromA).toContain("Before: Pier server v1.0.0 (aaaaaaa)");
    expect(fromA).toContain("[#3]\n  │ Three.\n[#2]\n  │ Two.\n");
    expect(fromB).toContain("Before: Pier server v1.1.0 (bbbbbbb)");
    expect(fromB).toContain("[#3]\n  │ Three.\n</pier-version-update>");
    expect(fake.asked).toEqual([`${A}>${C}`, `${B}>${C}`]);
  });

  it("are not told, and not recorded, while the server's version or changelog cannot be had; later they are", async () => {
    const fake = fakeVersions(undefined);
    const releases = sessionReleases(directory, fake.versions);
    expect(await tell(releases, "s1", true)).toBe("");

    fake.server = { version: "v1.0.0", commit: A };
    expect(await tell(releases, "s1")).toMatch(/^<pier-version>\n/);

    fake.server = { version: "v1.1.0", commit: B };
    expect(await tell(releases, "s1")).toBe("");
    fake.changelog(A, B, [{ pr: 1, text: "One." }]);
    expect(await tell(releases, "s1")).toContain("[#1]\n  │ One.");
  });

  it("leave the changelog where it was told up to when the server names only its version", async () => {
    const fake = fakeVersions({ version: "v1.0.0", commit: A });
    const releases = sessionReleases(directory, fake.versions);
    await tell(releases, "s1", true);

    fake.server = { version: "v1.1.0" };
    expect(await tell(releases, "s1")).toBe(`<pier-version-update>
Pier server v1.1.0 · daemon and CLI 0.1.0
Before: Pier server v1.0.0 (aaaaaaa) · daemon and CLI 0.1.0
</pier-version-update>`);

    fake.server = { version: "v1.2.0", commit: C };
    fake.changelog(A, C, [{ pr: 5, text: "Five." }]);
    expect(await tell(releases, "s1")).toContain("[#5]\n  │ Five.");
  });

  it("say the server's version was not known before, once it is", async () => {
    const fake = fakeVersions(null);
    const releases = sessionReleases(directory, fake.versions);
    await tell(releases, "s1", true);

    fake.server = { version: "v1.0.0", commit: A };
    expect(await tell(releases, "s1")).toBe(`<pier-version-update>
Pier server v1.0.0 (aaaaaaa) · daemon and CLI 0.1.0
Before: Pier server version unknown · daemon and CLI 0.1.0
</pier-version-update>`);
    expect(fake.asked).toEqual([]);
  });

  it("keep what the session knew of the server when it names no release, and tell the daemon's alone", async () => {
    const fake = fakeVersions(null);
    const releases = sessionReleases(directory, fake.versions);

    expect(await tell(releases, "s1", true)).toContain("Pier server version unknown · daemon and CLI 0.1.0");
    expect(await tell(releases, "s1")).toBe("");
  });

  it("are carried over to the new id a runtime gives a session it continues, also when nothing was told", async () => {
    const releases = sessionReleases(directory, fakeVersions({ version: "v1.0.0", commit: A }).versions);
    await tell(releases, "old id", true);

    const block = await releases.blockFor("old id", { runId: RUN });
    releases.markSeen("old id", "new id", block);
    await releases.settled();

    expect(block.text).toBe("");
    expect(await tell(releases, "new id")).toBe("");
  });

  it("are told once it is known whether this daemon is from an earlier deployment, not before, and once only", async () => {
    const fake = fakeVersions({ version: "v1.2.0", commit: C }, { version: `0.1.0+${A.slice(0, 12)}`, sha: A });
    fake.pending(A, C);
    const releases = sessionReleases(directory, fake.versions);

    expect(await tell(releases, "s1", true)).toBe("");
    fake.changelog(A, C, [{ pr: 9, text: "pier wake." }]);
    expect(await tell(releases, "s1")).toContain("earlier deployment of the server");
    expect(await tell(releases, "s1")).toBe("");
  });

  it("are not held back by a changelog still to come for another session's starting point", async () => {
    const fake = fakeVersions({ version: "v1.0.0", commit: A });
    const releases = sessionReleases(directory, fake.versions);
    await tell(releases, "s1", true);
    fake.server = { version: "v1.1.0", commit: B };
    fake.pending(A, B);

    expect(await tell(releases, "s1")).toBe("");
    expect(await tell(releases, "s2", true)).toMatch(/^<pier-version>\nPier server v1\.1\.0/);
    fake.changelog(A, B, [{ pr: 1, text: "One." }]);
    expect(await tell(releases, "s1")).toContain("[#1]\n  │ One.");
  });

  it("say when this daemon is from an earlier deployment of the server, and only when that is known", async () => {
    const fake = fakeVersions({ version: "v1.2.0", commit: C }, { version: `0.1.0+${A.slice(0, 12)}`, sha: A });
    fake.changelog(A, C, [{ pr: 9, text: "pier wake." }]);
    const behind = await tell(sessionReleases(directory, fake.versions), "s1", true);
    // A checkout's commit, which the server has no record of.
    const other = fakeVersions({ version: "v1.2.0", commit: C }, { version: "0.0.0", sha: D });
    other.changelog(D, C, [{ pr: 9, text: "pier wake." }], false);
    const unknown = await tell(sessionReleases(directory, other.versions), "s2", true);

    expect(behind).toContain("earlier deployment of the server");
    expect(unknown).not.toContain("earlier deployment");
  });
});
