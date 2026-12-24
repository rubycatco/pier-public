import { describe, expect, it } from "vitest";

import { discussLine, type MessageDto } from "@pier/shared/protocol";

import { handoffExcerpt, pairHandoffs, repeatsPinnedRequest, replacedRequests, requestSettled, roughSpan } from "./handoff.ts";
import { parseTaskWait } from "./taskWait.ts";

const row = (seq: number, handle: string, content: string) => ({ seq, handle, at: `2026-12-14T10:${String(seq).padStart(2, "0")}:00Z`, wait: parseTaskWait(content), content });
const message = (seq: number, content: string): MessageDto => ({
  id: `e-${seq}`, conversation_id: "room", conv_seq: seq, sender_id: "keel", sender_handle: "keel", kind: "event", content, mentions: [], created_at: "2026-12-14T10:00:00Z",
});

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

describe("a Task that asks several things (T-1155)", () => {
  const asked = [
    row(2, "keel", "in progress → waiting; waits for a person's approval from @ada: Merge #81?"),
    row(3, "keel", "also waits for an answer from @bob: Which schema?"),
    row(4, "keel", "also waits for a person's approval from @ada: Merge #82?"),
  ];

  it("pairs each reply with the request it names, in any order, and leaves the rest open", () => {
    const some = pairHandoffs([...asked, row(5, "bob", "answered [3]: The new one.; still waiting"), row(6, "ada", "approved [4]: Merge #82? (note: Go.); still waiting")]);
    expect(some.get(2)).toEqual({ open: true });
    expect(some.get(3)?.reply).toMatchObject({ seq: 5, handle: "bob", wait: { text: "The new one." } });
    expect(some.get(4)?.reply).toMatchObject({ seq: 6, wait: { text: "Go." } });
    expect(some.get(6)?.request).toMatchObject({ seq: 4, excerpt: "Merge #82?" });
    // The last one is said as for a single request.
    const all = pairHandoffs([...asked.slice(0, 2), row(5, "bob", "answered [3]: The new one.; still waiting"), row(6, "ada", "approved: Merge #81?; waiting → in progress")]);
    expect([all.get(2)?.reply?.seq, all.get(3)?.reply?.seq]).toEqual([6, 5]);
  });

  it("does not guess which request a reply was for when it names none that is loaded", () => {
    const pairs = pairHandoffs([...asked.slice(1), row(5, "ada", "approved [2]: Merge #81?; still waiting")]);
    expect([pairs.has(5), pairs.get(3), pairs.get(4)]).toEqual([false, { open: true }, { open: true }]);
  });

  it("says which was asked again and which the Task gave up", () => {
    const pairs = pairHandoffs([...asked, row(5, "keel", "no longer asks [3]; also waits for an answer from @bob: Which schema, old or new?"), row(6, "keel", "no longer asks [2]")]);
    expect(pairs.get(3)?.ended).toMatchObject({ seq: 5, why: "replaced" });
    expect(pairs.get(2)?.ended).toMatchObject({ seq: 6, why: "moved_on" });
    expect([pairs.get(4), pairs.get(5)]).toEqual([{ open: true }, { open: true }]);
    // One that is not beside the others takes the place of them all, and a Task that goes on asks nothing.
    expect(pairHandoffs([...asked, row(5, "keel", "waiting → done; result: Shipped.")]).get(4)?.ended).toMatchObject({ why: "moved_on" });
    expect(pairHandoffs([...asked, row(5, "keel", "waits for something outside Pier: CI")]).get(2)?.ended).toMatchObject({ why: "replaced" });
  });

  it("knows which requests one took the place of, and never one that was answered", () => {
    const single = [
      message(1, "in progress → waiting; waits for a person's answer from @ada: Which port?"),
      message(2, "waits for a person's answer from @ada: Which port, 80 or 81?"),
      message(4, "waits for a person's answer from @ada: Which port, 80, 81 or 82?"),
    ];
    expect(replacedRequests(single, "e-4")).toEqual(["e-2", "e-1"]);
    expect(replacedRequests(single.slice(2), "e-4")).toEqual([]);
    expect(replacedRequests(single, null)).toEqual([]);
    // Put to someone else in between, or for something else, the one before it is another request.
    const city = message(1, "in progress → waiting; waits for a person's answer from @ada: Which city?");
    const day = message(3, "waits for a person's answer from @ada: Which day?");
    expect(replacedRequests([city, message(2, "waits for an answer from @bob: Which database?"), day], "e-3")).toEqual([]);
    expect(replacedRequests([city, message(2, "waits for a person's answer from @eve: Which city?"), day], "e-3")).toEqual([]);
    expect(replacedRequests([city, message(2, "waits for a person's approval from @ada: Book it?"), day], "e-3")).toEqual([]);
    expect(replacedRequests([city, message(2, "waits for a person's answer: Which town?"), day], "e-3")).toEqual([]);
    const beside = [
      message(1, "in progress → waiting; waits for a person's answer from @ada: Which port?"),
      message(2, "also waits for a person's answer from @ada: Which host?"),
    ];
    expect(replacedRequests(beside, "e-2")).toEqual([]);
    expect(replacedRequests([...beside, message(3, "answered [1]: 8080; still waiting")], "e-2")).toEqual([]);
    expect(replacedRequests([beside[0]!, message(2, "answered: 8080; waiting → in progress"), message(3, "in progress → waiting; waits for a person's answer from @ada: Which host?")], "e-3")).toEqual([]);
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
