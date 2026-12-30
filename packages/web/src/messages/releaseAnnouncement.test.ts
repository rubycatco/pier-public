import { describe, expect, it } from "vitest";

import { parseReleaseAnnouncement, releaseCount } from "./releaseAnnouncement.ts";

const announcement = {
  kind: "event",
  by_server: true,
  content: "is live at 45ba7a1, with 4 new pull requests. From Tasks here: T-493 (PR #316), T-495 (PRs #318, #319).",
} as const;

describe("Home release announcements", () => {
  it("keeps the total for the whole build separate from the PRs for each Task here", () => {
    expect(parseReleaseAnnouncement(announcement)).toEqual({
      version: "45ba7a1",
      total: "4",
      tasks: [{ ref: "T-493", prs: "PR #316" }, { ref: "T-495", prs: "PRs #318, #319" }],
    });
  });

  it("recognizes a tagged release and the singular form", () => {
    const content = "is live at v1.4.0-rc.1 (abcdef0), with 1 new pull request. From Tasks here: T-1 (PR #2).";
    expect(parseReleaseAnnouncement({ ...announcement, content })).toEqual({
      version: "v1.4.0-rc.1 (abcdef0)",
      total: "1",
      tasks: [{ ref: "T-1", prs: "PR #2" }],
    });
  });

  it("reads another repository's deployment, which counts only the pull requests of Tasks here (T-1305)", () => {
    const content = "sees acme/shop live at 3b90c62 (production). From Tasks here: T-900 (PR #4800), T-901 (PRs #4801, #4802).";
    expect(parseReleaseAnnouncement({ ...announcement, content })).toEqual({
      version: "3b90c62",
      repo: "acme/shop",
      environment: "production",
      tasks: [{ ref: "T-900", prs: "PR #4800" }, { ref: "T-901", prs: "PRs #4801, #4802" }],
    });
    expect(parseReleaseAnnouncement({ ...announcement, content: "sees acme/shop live at 3b90c62 (production), with PR #4800 of this Task." })).toBeUndefined();
    expect(parseReleaseAnnouncement({ ...announcement, content: content + " And more." })).toBeUndefined();
  });

  it("counts all a build added, or the pull requests of Tasks here once each though two Tasks share one", () => {
    expect(releaseCount({ total: "1", tasks: [] })).toBe("1 PR");
    expect(releaseCount({ total: "4", tasks: [{ ref: "T-1", prs: "PR #2", title: undefined }] })).toBe("4 PRs");
    const shared = [{ ref: "T-900", prs: "PRs #4800, #4801", title: undefined }, { ref: "T-901", prs: "PR #4800", title: undefined }];
    expect(releaseCount({ tasks: shared })).toBe("2 PRs here");
    expect(releaseCount({ tasks: shared.slice(1) })).toBe("1 PR here");
  });

  it("leaves other messages and unrecognized details in full", () => {
    expect(parseReleaseAnnouncement({ kind: "event", content: announcement.content })).toBeUndefined();
    expect(parseReleaseAnnouncement({ ...announcement, kind: "chat" })).toBeUndefined();
    for (const content of [
      "is live at 45ba7a1, with PR #316 of this Task.",
      "The checks for PR #316 failed.",
      announcement.content.replace("T-495", "another Task"),
      announcement.content + " Also carries a migration.",
    ]) {
      expect(parseReleaseAnnouncement({ ...announcement, content })).toBeUndefined();
    }
  });
});
