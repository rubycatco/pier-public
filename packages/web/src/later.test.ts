import { describe, expect, it } from "vitest";
import { customLater, laterBody, LATER_OPTIONS } from "./later.ts";

describe("Later choices", () => {
  it("keeps each preset and validates whole numbers in the selected unit", () => {
    expect(LATER_OPTIONS.map(option => option.choice)).toEqual(["1h", "1d", "1w"]);
    expect(customLater("8760", "h")).toBe("8760h");
    expect(customLater("365", "d")).toBe("365d");
    expect(customLater("52", "w")).toBe("52w");
    expect(customLater("53", "w")).toBeUndefined();
    expect(customLater("366", "d")).toBeUndefined();
    for (const amount of ["", "0", "-2", "03", "3.5", "1e3", " 3", "8761"]) {
      expect(customLater(amount, "h")).toBeUndefined();
    }
  });

  it("sends only the question and sequence seen when choosing a delay", () => {
    expect(laterBody({ conversationId: "one", seq: 4, approvalIds: ["first", "second"] }, "someday")).toEqual({ for: "someday", seq: 4 });
    expect(laterBody({ conversationId: "two", waitingEventId: "old" }, "3d")).toEqual({ for: "3d", waiting_event_id: "old" });
  });
});
