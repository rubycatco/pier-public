import { describe, expect, it } from "vitest";

import type { TaskWaitingOption } from "@pier/shared/protocol";

import { offeredOptions, optionLabel } from "./waitingOptions.ts";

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
    expect(optionLabel({ text: "A first" })).toBe("Answer: A first");
  });
});
