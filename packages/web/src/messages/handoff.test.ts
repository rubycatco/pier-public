import { describe, expect, it } from "vitest";

import { discussLine } from "@pier/shared/protocol";

import { handoffExcerpt, pairHandoffs, repeatsPinnedRequest, requestSettled, roughSpan } from "./handoff.ts";
import { parseTaskWait } from "./taskWait.ts";

const row = (seq: number, handle: string, content: string) => ({ seq, handle, at: `2026-12-14T10:${String(seq).padStart(2, "0")}:00Z`, wait: parseTaskWait(content), content });

describe("pairHandoffs", () => {
  it("pairs a reply with the request it answers across messages between them", () => {
    const pairs = pairHandoffs([
      row(6, "pick", "in progress → waiting; waits for an answer from @tibo: Please review the plan in T-676:5.\nReply 'ok'."),
      { seq: 7, handle: "pick", at: "2026-12-14T10:07:00Z", wait: undefined },
      row(8, "tibo", "answered: TL;DR: agreed.; waiting → in progress"),
    ]);
    expect(pairs.get(6)).toEqual({
      reply: { seq: 8, handle: "tibo", at: "2026-12-14T10:08:00Z", kind: "answered", excerpt: "", wait: parseTaskWait("answered: TL;DR: agreed.; waiting → in progress") },
    });
    expect(pairs.get(8)).toEqual({ request: { seq: 6, handle: "pick", at: "2026-12-14T10:06:00Z", kind: "answer", excerpt: "Please review the plan in T-676:5." } });
    expect(pairs.has(7)).toBe(false);
  });

  it("marks a reply that directly follows its request as one exchange", () => {
    const pairs = pairHandoffs([
      row(5, "keel", "in progress → waiting; waits for an answer from @ada: Which order?"),
      row(6, "ada", "answered: in order; waiting → in progress"),
    ]);
    expect(pairs.get(5)).toMatchObject({ adjacent: true, reply: { seq: 6 } });
    expect(pairs.get(6)).toMatchObject({ adjacent: true, request: { seq: 5 } });
    // A message between them, even one this page does not show as a row, keeps them apart.
    const apart = pairHandoffs([
      row(5, "keel", "in progress → waiting; waits for an answer from @ada: Which order?"),
      row(7, "ada", "answered: in order; waiting → in progress"),
    ]);
    expect(apart.get(5)?.adjacent).toBeUndefined();
    expect(apart.get(7)?.adjacent).toBeUndefined();
  });

  it("pairs an approval and leaves a replaced request alone", () => {
    const pairs = pairHandoffs([
      row(2, "keel", "in progress → waiting; waits for an answer from @marlow: Group the pushes?"),
      row(3, "keel", "waits for a person's approval from @ada: May I merge PR #81?"),
      row(4, "ada", "approved; waiting → in progress"),
      row(5, "ada", "answered: late; waiting → in progress"),
    ]);
    // The replaced request says what replaced it; the late answer answers nothing.
    expect(pairs.get(2)).toEqual({ ended: { seq: 3, at: "2026-12-14T10:03:00Z", why: "replaced" } });
    expect(pairs.get(3)?.reply?.seq).toBe(4);
    expect(pairs.get(4)?.request?.excerpt).toBe("May I merge PR #81?");
    expect(pairs.has(5)).toBe(false);
  });

  it("shows an approval answered in words as a discussion, across chat between them, and pairs it", () => {
    const discussed = `answered: Why a migration?${discussLine("T-9:3", "May I merge PR #81?")}; waiting → in progress`;
    const pairs = pairHandoffs([
      row(3, "keel", "waits for a person's approval from @ada: May I merge PR #81?"),
      { seq: 4, handle: "ada", at: "2026-12-14T10:04:00Z", wait: undefined },
      row(5, "ada", discussed),
    ]);
    expect(pairs.get(3)?.reply?.kind).toBe("discussed");
    expect(pairs.get(5)?.request?.seq).toBe(3);
    // Alone, as on a page that does not load the request, it still reads as a discussion, not an approval.
    expect(parseTaskWait(discussed)).toMatchObject({ kind: "discussed", text: "Why a migration?" });
  });

  it("marks only the second of two questions to the same person as answered", () => {
    const pairs = pairHandoffs([
      row(2, "keel", "in progress → waiting; waits for an answer from @ada: First version?"),
      { seq: 3, handle: "keel", at: "2026-12-14T10:03:00Z", wait: undefined },
      row(4, "keel", "waits for an answer from @ada: Second version?"),
      row(5, "ada", "answered: the second; waiting → in progress"),
    ]);
    expect(pairs.get(2)?.ended).toMatchObject({ seq: 4, why: "replaced" });
    expect(pairs.get(4)?.reply?.seq).toBe(5);
    expect(pairs.get(5)?.request?.excerpt).toBe("Second version?");
  });

  it("does not pair a reply with a request that one it cannot show replaced", () => {
    const content = "now needs T-5 first; waits for a person's approval from @ada: Merge version two?";
    const pairs = pairHandoffs([
      row(2, "keel", "in progress → waiting; waits for a person's approval from @ada: Merge version one?"),
      { seq: 3, handle: "keel", at: "2026-12-14T10:03:00Z", wait: parseTaskWait(content), content },
      row(4, "ada", "approved; waiting → in progress"),
    ]);
    expect([...pairs]).toEqual([[2, { ended: { seq: 3, at: "2026-12-14T10:03:00Z", why: "replaced" } }]]);
    // Plain notes between a request and its reply do not replace it.
    expect(pairHandoffs([
      row(2, "keel", "in progress → waiting; waits for an answer from @ada: Which?"),
      { seq: 3, handle: "keel", at: "2026-12-14T10:03:00Z", wait: undefined, content: "renamed to: what waits for an answer" },
      row(4, "ada", "answered: this; waiting → in progress"),
    ]).get(4)?.request?.seq).toBe(2);
  });

  it("pairs a reply with the request asked anew as the Task was handed on (T-1599)", () => {
    const pairs = pairHandoffs([
      row(2, "keel", "in progress → waiting; waits for a person's approval from @ada: Merge version one?"),
      row(3, "keel", "gave it to @marlow; waits for a person's approval from @ada: Merge version one?"),
      row(4, "ada", "approved: Merge version one?; waiting → in progress"),
    ]);
    expect(pairs.get(2)?.ended).toMatchObject({ seq: 3, why: "replaced" });
    expect(pairs.get(3)?.reply).toMatchObject({ seq: 4, kind: "approved" });
  });

  it("ends a request whose Task is put back to be started (T-1599)", () => {
    const pairs = pairHandoffs([
      row(2, "keel", "in progress → waiting; waits for an answer from @ada: Which one?"),
      row(3, "ada", "waiting → todo"),
    ]);
    expect(pairs.get(2)).toEqual({ ended: { seq: 3, at: "2026-12-14T10:03:00Z", why: "moved_on" } });
  });

  it("does not pair across a wait on something outside Pier", () => {
    const pairs = pairHandoffs([
      row(2, "keel", "in progress → waiting; waits for an answer from @ada: Which one?"),
      row(3, "keel", "waits for something outside Pier: CI"),
      row(4, "ada", "answered: this; waiting → in progress"),
    ]);
    expect([...pairs]).toEqual([[2, { ended: { seq: 3, at: "2026-12-14T10:03:00Z", why: "replaced" } }]]);
  });

  it("gives an approval's reply only what it adds to the request it repeats (T-914)", () => {
    const pairs = pairHandoffs([
      row(3, "keel", "in progress → waiting; waits for a person's approval from @ada: May I merge PR #81?"),
      row(4, "ada", "approved: May I merge PR #81? (note: after lunch); waiting → in progress"),
    ]);
    expect(pairs.get(3)?.reply?.wait).toMatchObject({ kind: "approved", text: "after lunch" });
  });

  it("says a request still waits when nothing after it answered or ended it, and when the Task stopped waiting instead (T-914)", () => {
    const open = pairHandoffs([
      row(2, "keel", "in progress → waiting; waits for an answer from @ada: Which one?"),
      { seq: 3, handle: "keel", at: "2026-12-14T10:03:00Z", wait: undefined, content: "renamed to: Which one" },
    ]);
    expect(open.get(2)).toEqual({ open: true });
    const left = pairHandoffs([
      row(2, "keel", "in progress → waiting; waits for an answer from @ada: Which one?"),
      { seq: 3, handle: "ada", at: "2026-12-14T10:03:00Z", wait: undefined, content: "waiting → canceled; result: not needed" },
      row(4, "ada", "answered: late; waiting → in progress"),
    ]);
    expect([...left]).toEqual([[2, { ended: { seq: 3, at: "2026-12-14T10:03:00Z", why: "moved_on" } }]]);
  });
});

const minutesIn = (minutes: number) => new Date(Date.parse("2026-12-14T10:00:00Z") + minutes * 60_000).toISOString();

describe("roughSpan", () => {
  it("rounds to minutes, hours or days", () => {
    const at = minutesIn;
    expect(roughSpan(at(0), at(0.4))).toBe("under a minute");
    expect(roughSpan(at(0), at(2))).toBe("2 min");
    expect(roughSpan(at(0), at(150))).toBe("3 h");
    expect(roughSpan(at(0), at(60 * 50))).toBe("2 d");
    expect(roughSpan(at(5), at(0))).toBe("under a minute");
  });
});

describe("handoffExcerpt", () => {
  it("keeps the first line as plain text", () => {
    expect(handoffExcerpt("\n**TL;DR:** use `deliveries` from [the plan](https://x.test/p).\n\nMore.")).toBe("use deliveries from the plan.");
    expect(handoffExcerpt("1. First point\n2. Second")).toBe("First point");
    expect(handoffExcerpt("x".repeat(200))).toHaveLength(160);
  });
});

describe("requestSettled", () => {
  it("is settled once answered or replaced, and not while the Task still waits on it (T-936)", () => {
    const pairs = pairHandoffs([
      row(1, "muse", "in progress → waiting; waits for an answer from @linus: Review the fix?"),
      row(2, "linus", "answered: passes.; waiting → in progress"),
      row(3, "muse", "in progress → waiting; waits for a person's approval from @ada: May I merge PR #81?"),
      row(4, "muse", "waits for a person's approval from @ada: May I merge PR #82 instead?"),
    ]);
    expect(requestSettled(pairs.get(1))).toBe(true);
    expect(requestSettled(pairs.get(3))).toBe(true);
    expect(requestSettled(pairs.get(4))).toBe(false);
    // A request whose answer is off the page is not known to be settled.
    expect(requestSettled(undefined)).toBe(false);
  });
});

describe("the request pinned above a Task conversation", () => {
  it("only folds the exact open event when all its text is on the card", () => {
    const pinned = { id: "live", text: "May I ship?" };
    const wait = parseTaskWait("waits for a person's approval from @ada: May I ship?")!;
    const open = { open: true } as const;
    expect(repeatsPinnedRequest(pinned, "live", wait, open)).toBe(true);
    expect(repeatsPinnedRequest(pinned, "old", wait, open)).toBe(false);
    expect(repeatsPinnedRequest(undefined, "live", wait, open)).toBe(false);
    expect(repeatsPinnedRequest(pinned, "live", wait, undefined)).toBe(false);
    expect(repeatsPinnedRequest(pinned, "live", { ...wait, text: "May I ship?\n\nQuestions:\n1. Which day?" }, open)).toBe(false);
  });
});
