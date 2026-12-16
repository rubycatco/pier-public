/**
 * The timeline folds Pier server's pull request events into one row that says where each pull request stands (T-706).
 * The page reads them back from their text, so what the server says now, and what it said before, must both read.
 */
import { describe, expect, it } from "vitest";

import type { PrStatusDto } from "../packages/shared/src/protocol/index.ts";
import { resultsOf } from "../packages/server/src/tasks/prWatch.ts";
import { describePrStates, parsePrEvent, prStates } from "../packages/web/src/messages/prEvents.ts";

const HEAD = "28beb42aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const MERGE = "3dfaefbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
const pr = (overrides: Partial<PrStatusDto> = {}): PrStatusDto => ({ repo: "acme/app", number: 425, url: "https://github.com/acme/app/pull/425", state: "open", head: HEAD, ...overrides });
const before = (keys: string[]) => ({ asked_at: "2026-12-14T13:00:00.000Z", marks: keys.map((key) => ({ pr: "acme/app#425", key, head: HEAD, asked_at: "2026-12-14T12:00:00.000Z" })) });
const said = (status: PrStatusDto, keys: string[] = ["watching"]) => resultsOf(status, "T-7", before(keys)).map((each) => each.content);

describe("what the server says of a pull request", () => {
  it("reads back on the page, each kind of it", () => {
    const words = [
      ...said(pr(), []),
      ...said(pr({ checks: { signature: "pass", total: 4, failed: [] } })),
      ...said(pr({ checks: { signature: "fail-1", total: 4, failed: ["check (failure)", "e2e (timed_out)"] } })),
      ...said(pr({ reviews: [{ kind: "code", status: "completed", findings: false }, { kind: "security", status: "completed", findings: null }] })),
      ...said(pr({ reviews: [{ kind: "code", status: "completed", findings: true }] })),
      ...said(pr({ state: "merged", merge_commit: MERGE })),
      ...said(pr({ state: "closed" })),
    ];
    expect(words.map((each) => parsePrEvent(each))).toEqual([
      { kind: "watch", pr: "acme/app#425" },
      { kind: "checks", pr: "acme/app#425", head: "28beb42", pass: true, count: 4 },
      { kind: "checks", pr: "acme/app#425", head: "28beb42", pass: false, failed: "check, e2e (timed out)" },
      { kind: "review", pr: "acme/app#425", head: "28beb42", review: "code", outcome: "found nothing", found: false },
      { kind: "review", pr: "acme/app#425", head: "28beb42", review: "security", outcome: "done", found: false },
      { kind: "review", pr: "acme/app#425", head: "28beb42", review: "code", outcome: "found something", found: true },
      { kind: "merged", pr: "acme/app#425", commit: "3dfaefb" },
      { kind: "closed", pr: "acme/app#425", head: "28beb42" },
    ]);
  });

  it("reads back as it was said before, too", () => {
    expect([
      "watches acme/app#425 (https://github.com/acme/app/pull/425) for T-7: when its checks finish, Codex reviews it, or it is merged or closed, it is said here and whoever has the Task is woken. No pier wake is needed for these.",
      "sees the checks on acme/app#425 pass at 269f8cc: all 4 checks GitHub listed at the time. Checks not created by then are not counted: before merging, make sure the required ones are among them.",
      "sees the checks on acme/app#425 pass again at 269f8cc, after failing: the 1 check GitHub listed at the time. Checks not created by then are not counted.",
      "sees the checks on acme/app#425 fail at 5d7c009: check (failure).",
      "sees Codex's security review of acme/app#425 at 5d7c009: it is done.",
      "sees acme/app#425 merged as 3dfaefb. If that was all of T-7's work, close it: pier task done T-7 \"…\"",
      "sees acme/app#425 closed without being merged, at 5d7c009.",
      "is live at 45ba7a1, with 4 new pull requests.",
    ].map((each) => parsePrEvent(each)?.kind)).toEqual(["watch", "checks", "checks", "checks", "review", "merged", "closed", undefined]);
  });
});

const states = (contents: string[], shown: string[] = []) =>
  describePrStates(prStates(contents.map((each) => parsePrEvent(each)!), { before: shown.map((each) => parsePrEvent(each)!) }));

describe("a run of pull request events in the timeline", () => {
  const pass = "acme/app#425: checks pass at 269f8cc (4/4).";
  const merged = "acme/app#425 merged as 3dfaefb. If that was all of T-7's work: pier task done T-7 \"…\"";

  it("says the checks of an older head with it, Codex finding something, and the end", () => {
    expect(states([pass, "acme/app#425: Codex code review at 28beb42 found something, read it with gh pr view 425 --comments."])).toBe(
      "PR #425 · checks 4/4 ✓ @269f8cc · Codex: code found something",
    );
    expect(prStates([parsePrEvent("acme/app#425: Codex code review at 28beb42 found something, read it.")!])[0]?.parts[0]?.tone).toBe("bad");
    expect(states([pass, merged])).toBe("PR #425 · checks 4/4 ✓ · merged 3dfaefb");
    expect(states([pass, "acme/app#425 closed without merging, at 269f8cc.", "watches acme/app#425 for T-7 (https://example.com): …"])).toBe("PR #425 · checks 4/4 ✓");
    expect(states([pass, "acme/app#425 closed without merging, at 269f8cc."])).toBe("PR #425 · checks 4/4 ✓ · closed without merging");
    expect(states([pass, "acme/lib#9: checks pass at 1234567 (2/2)."])).toBe("acme/app#425 · checks 4/4 ✓; acme/lib#9 · checks 2/2 ✓");
  });

  it("keeps the names of failed checks in the row", () => {
    expect(states(["acme/app#425: checks fail at 269f8cc. Failed: Rails tests, lint."])).toBe("PR #425 · checks failed: Rails tests, lint");
    expect(prStates([parsePrEvent("acme/app#425: checks fail at 269f8cc. Failed: lint.")!])[0]?.parts[0]?.tone).toBe("bad");
  });

  it("adds the build it went live with to the pull request of that number", () => {
    const live = "is live at v161 (590af15), with PR #425 of this Task.";
    expect(parsePrEvent(live)).toEqual({ kind: "live", numbers: [425], build: "590af15" });
    expect(parsePrEvent("is live at 45ba7a1, with PRs #1, #2 of this Task.")).toEqual({ kind: "live", numbers: [1, 2], build: "45ba7a1" });
    expect(states([pass, merged, live])).toBe("PR #425 · checks 4/4 ✓ · merged 3dfaefb · live 590af15");
    expect(states([live])).toBe("PR #425 · live 590af15");
    // The announcement names no repository: with a `#425` in each of two, it stays apart from both.
    expect(states(["acme/lib#425: checks pass at 1234567 (2/2).", pass, "is live at 3333333, with PR #425 of this Task."]))
      .toBe("acme/lib#425 · checks 2/2 ✓; acme/app#425 · checks 4/4 ✓; PR #425 · live 3333333");
    expect(states(["is live at 3333333, with PR #425 of this Task."], ["acme/lib#425: checks pass at 1234567 (2/2).", pass])).toBe("PR #425 · live 3333333");
  });

  it("says only what changed since the rows above, or all of it when nothing did", () => {
    expect(states([merged], [pass])).toBe("PR #425 · merged 3dfaefb");
    expect(states([pass], [pass])).toBe("PR #425 · checks 4/4 ✓");
    expect(states(["is live at 590af15, with PR #425 of this Task."], [pass, merged])).toBe("PR #425 · live 590af15");
    expect(states(["acme/app#425: Codex security review at 269f8cc is done."], [pass, "acme/app#425: Codex code review at 269f8cc found nothing."])).toBe("PR #425 · Codex ✓");
  });
});
