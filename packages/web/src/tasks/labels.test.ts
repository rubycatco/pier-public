import { describe, expect, it } from "vitest";

import { docSuggestion, labelFromInput, outcomeFromInput, shownLabels } from "./labels.ts";

describe("a Task's labels on its page", () => {
  it("puts the Doc it is part of first and the rest by name; an outcome naming no Doc stays a plain label", () => {
    expect(shownLabels({ topic: "ios", outcome: "D-166", area: "web" })).toEqual({
      outcome: "D-166",
      others: [
        { name: "area", value: "web" },
        { name: "topic", value: "ios" },
      ],
    });
    expect(shownLabels({ outcome: "later" })).toEqual({ outcome: undefined, others: [{ name: "outcome", value: "later" }] });
    expect(shownLabels({})).toEqual({ outcome: undefined, others: [] });
  });

  it("reads the Doc from what is typed or picked, and nothing from what names none", () => {
    for (const text of ["D-166", "d-166", "d166", " 166 ", docSuggestion({ ref: "D-166", title: "Tana 2 lessons" })]) {
      expect(outcomeFromInput(text)).toBe("D-166");
    }
    for (const text of ["", "D-", "D-0", "T-166", "Tana", "166abc"]) expect(outcomeFromInput(text)).toBeUndefined();
  });

  it("takes a free label as name=value and says why the server would refuse one", () => {
    expect(labelFromInput(" topic = ios ")).toEqual({ ok: true, name: "topic", value: "ios" });
    expect(labelFromInput("outcome=D-9")).toEqual({ ok: true, name: "outcome", value: "D-9" });
    expect(labelFromInput("topic")).toMatchObject({ ok: false, message: "Write a label as name=value." });
    expect(labelFromInput("Topic=ios")).toMatchObject({ ok: false });
    expect(labelFromInput("topic=")).toMatchObject({ ok: false, message: "Give topic a value." });
    expect(labelFromInput(`topic=${"x".repeat(101)}`)).toMatchObject({ ok: false });
    expect(labelFromInput("outcome=soon")).toMatchObject({ ok: false, message: "outcome names a Doc, such as outcome=D-12." });
  });
});
