import { describe, expect, it } from "vitest";

import type { TaskWaitingOption } from "@pier/shared/protocol";

import { canFold, offeredOptions, optionLabel } from "./waitingOptions.ts";

const merge: TaskWaitingOption[] = [
  { text: "Not yet", decision: "declined" },
  { text: "Merge now", decision: "approved" },
];

describe("the ready answers offered with a question", () => {
  it("are offered to whom may give them: an answer's to whom it waits for, an approval's to whoever may decide", () => {
    const choices = [{ text: "A first" }, { text: "B first" }];
    expect(offeredOptions({ waiting_on: "answer", waiting_options: choices }, { answerable: true, mayDecide: false })).toEqual(choices);
    expect(offeredOptions({ waiting_on: "answer", waiting_options: choices }, { answerable: false, mayDecide: false })).toEqual([]);
    expect(offeredOptions({ waiting_on: "approval", waiting_options: merge }, { answerable: false, mayDecide: false })).toEqual([]);
    // None offered, or none from an older server.
    expect(offeredOptions({ waiting_on: "answer", waiting_options: [] }, { answerable: true, mayDecide: false })).toEqual([]);
    expect(offeredOptions({ waiting_on: "answer" }, { answerable: true, mayDecide: false })).toEqual([]);
  });

  it("put approving before declining, whatever order they came in, and say which each does", () => {
    const shown = offeredOptions({ waiting_on: "approval", waiting_options: merge }, { answerable: false, mayDecide: true });
    expect(shown.map(optionLabel)).toEqual(["Approve: Merge now", "Decline: Not yet"]);
    expect(optionLabel({ text: "Not now", decision: "approved" })).toBe("Approve: Not now");
    expect(optionLabel({ text: "Merge\u202e it", decision: "declined" })).toBe("Decline: Merge[U+202E] it");
    expect(optionLabel({ text: "A first" })).toBe("Answer: A first");
    expect(optionLabel({ text: "Deploy now", detail: "Also restarts production" })).toBe("Answer: Deploy now (Also restarts production)");
  });

  it("fold on a phone when the request is long, asks several questions, or offers more than a few lines of answers", () => {
    const short = { long: false, questions: 0 };
    expect(canFold({ ...short, options: merge })).toBe(false);
    expect(canFold({ ...short, options: [] })).toBe(false);
    expect(canFold({ ...short, options: [{ text: "A" }, { text: "B" }, { text: "C" }] })).toBe(false);
    expect(canFold({ ...short, options: [{ text: "A" }, { text: "B" }, { text: "C" }, { text: "D" }] })).toBe(true);
    expect(canFold({ ...short, options: [{ text: "Deploy now", detail: "Also restarts production" }] })).toBe(true);
    expect(canFold({ long: true, questions: 0, options: merge })).toBe(true);
    expect(canFold({ long: false, questions: 1, options: [] })).toBe(true);
  });
});
