import { expect, it } from "vitest";

import { MAX_MESSAGE_CONTENT_LENGTH, type DocCommentDto } from "@pier/shared/protocol";

import { reviewForWeb, reviewText, whoAnswers, type Notified } from "./review.ts";

const comment = (number: number, body: string): DocCommentDto => ({
  number, author: "alice", reply_to: null, state: "published", anchor: { quote: "Monday", heading: null, start: 8, end: 14, changed_in_version: null },
  body, version: 1, resolved: null, created_at: "2026-12-24T08:00:00.000Z",
});
const DOC = { ref: "D-4", version: 3 };
const OLD = ['\n\npier doc show D-4 shows them with the text. Answer with pier doc comment D-4 --reply <number> "...".', "\n\n(cut short: pier doc show D-4 shows all of them.)"];
const someone = (id: string, kind: Notified["kind"] = "agent", archivedAt: Date | null = null): Notified => ({ id, handle: id, kind, archivedAt });
/** What the publisher adds to a review, whole and cut short, when a comment names who is to answer. */
const ending = (body: string) => {
  const text = reviewText(DOC, [comment(1, body)], ["bob"], new Map([[1, "bob"]]));
  return text.slice(text.search(/\n\n(?:pier doc show|\(cut short:) (?!.*\n\n)/));
};

it("omits only a matching final review footer, of today's messages and of older ones, whole or cut short", () => {
  const long = "x".repeat(MAX_MESSAGE_CONTENT_LENGTH);
  const all = [...OLD, ending("Why?"), ending(long)];
  expect(new Set(all).size).toBe(4);
  // A comment may quote any of them.
  const words = "Look at 📖" + all.join("");
  for (const suffix of all) {
    expect(reviewForWeb(words + suffix, "D-4")).toEqual({ ref: "D-4", end: words.length });
    expect(reviewForWeb(words + suffix, undefined)).toBeUndefined();
    expect(reviewForWeb(words + suffix, "D-5")?.end).toBe((words + suffix).length);
    expect(reviewForWeb(words + suffix + ".", "D-4")?.end).toBe((words + suffix).length + 1);
  }
});

it("keeps a review within a message's length, with the instructions whole", () => {
  for (const answering of [new Map<number, string>(), new Map([[2, "bob"]])]) {
    const text = reviewText(DOC, [comment(1, "x".repeat(MAX_MESSAGE_CONTENT_LENGTH - 300)), comment(2, "y".repeat(5_000))], ["bob"], answering);
    expect(text.length).toBeLessThanOrEqual(MAX_MESSAGE_CONTENT_LENGTH);
    expect(text).toContain("(cut short: pier doc show D-4 shows all of them.)");
    expect(text.includes("pier doc resolve D-4 <number>")).toBe(answering.size > 0);
    expect(text.slice(0, reviewForWeb(text, "D-4")?.end)).toMatch(/[xy]$/);
  }
});

it("says at the top of a review cut short who answers, also for a comment that is cut", () => {
  const long = Array.from({ length: 10 }, (_, index) => comment(index + 1, "x".repeat(10_000)));
  const text = reviewText(DOC, [...long, comment(11, "Why?")], ["bob", "cat"], new Map([[1, "cat"], [11, "bob"]]));
  expect(text).not.toContain("[11] on");
  expect(text).toMatch(/^11 comments on D-4 \(version 3\) for @bob, @cat:\nTo answer: \[1\] cat, \[11\] bob\.\n\n\[1\] on "Monday", for cat to answer:\nx/);

  // More than there is room for: the rest are for the thread, and the message still says how.
  const many = Array.from({ length: 5_000 }, (_, index) => comment(index + 1, "Why?"));
  const full = reviewText(DOC, many, ["bob"], new Map(many.map(({ number }) => [number, "bob"])));
  expect(full.length).toBeLessThanOrEqual(MAX_MESSAGE_CONTENT_LENGTH);
  expect(full).toMatch(/\[\d+\] bob\. Where neither this list nor the comment says who, answer with --reply only\.\n\n\[1\] on /);
  expect(full).toContain("pier doc resolve D-4 <number>");
});

it("has one agent answer: the only one named, or else the only one who wrote the passage", () => {
  const notified = [someone("ann", "human"), someone("bob"), someone("cat"), someone("old", "agent", new Date(0))];
  const answers = (named: string[], quoted: string[], names = named.length) => whoAnswers([{ number: 1, names, named, quoted }], notified).get(1);
  expect(answers([], ["bob", "bob"])).toBe("bob");
  expect(answers(["cat"], ["bob"])).toBe("cat");
  // The writer and those who do not see the Doc are not notified, so what they wrote does not count.
  expect(answers([], ["bob", "writer", "stranger"])).toBe("bob");
  // A name that reaches nobody is not the same as no name.
  expect(answers(["writer"], ["bob"])).toBeUndefined();
  expect(answers([], ["bob"], 1)).toBeUndefined();
  expect(answers(["cat"], ["bob"], 2)).toBeUndefined();
  for (const [named, quoted] of [[["bob", "cat"], ["bob"]], [[], ["bob", "cat"]], [["ann"], ["bob"]], [[], ["ann"]], [["old"], ["bob"]], [[], []]] as const) {
    expect(answers([...named], [...quoted])).toBeUndefined();
  }
});
