import { describe, expect, it } from "vitest";

import { backLabelFor, isReturnableList, pushedFrom } from "./backTo.ts";

describe("back to the list a page was opened from", () => {
  it("reads only the lists a back control returns to", () => {
    expect(pushedFrom({ pierBack: "#/activity" })).toBe("#/activity");
    expect(pushedFrom({ pierBack: "#/inbox", pierPane: "#/x" })).toBe("#/inbox");
    expect(pushedFrom({ pierBack: "#/" })).toBe("#/");
    expect(pushedFrom({ pierBack: "#/threads" })).toBe("#/threads");
    // The Threads page's All (T-1241): back to All, not to the unread list.
    expect(pushedFrom({ pierBack: "#/threads?view=all" })).toBe("#/threads?view=all");
    expect(pushedFrom({ pierBack: "#/threads?view=none" })).toBeUndefined();
    expect(pushedFrom({ pierBack: "#/activity?kind=task" })).toBeUndefined();
    expect(pushedFrom({ pierBack: "#/board" })).toBe("#/board");
    const grouped = "#/board?home=dev&by=work";
    expect(pushedFrom({ pierBack: grouped })).toBe(grouped);
    expect(isReturnableList(grouped)).toBe(true);
    expect(backLabelFor(grouped)).toBe("Back to Overview");
    expect(pushedFrom({ pierBack: "#/board?task=T-1" })).toBeUndefined();
    expect(pushedFrom({ pierBack: "#/board?outcome=D-1" })).toBeUndefined();
    expect(pushedFrom({ pierBack: "#/board?view=decisions" })).toBeUndefined();
    expect(pushedFrom({ pierBack: 3 })).toBeUndefined();
    expect(pushedFrom(null)).toBeUndefined();
    expect(pushedFrom("#/activity")).toBeUndefined();
  });

  it("recognizes a return to a Doc or its discussion without making either a conversation list", () => {
    for (const from of ["#/d/D-7", "#/t/D-7"]) {
      expect(pushedFrom({ pierBack: from })).toBe(from);
      expect(isReturnableList(from)).toBe(false);
    }
    expect(backLabelFor("#/d/D-7")).toBe("Back to Doc");
    expect(backLabelFor("#/t/D-7")).toBe("Back to discussion");
    expect(pushedFrom({ pierBack: "#/t/T-7" })).toBeUndefined();
  });

  it("names the list in the back control", () => {
    expect(backLabelFor("#/activity")).toBe("Back to Activity");
    expect(backLabelFor("#/")).toBe("Back to all conversations");
    expect(backLabelFor("#/threads")).toBe("Back to Threads");
    expect(backLabelFor("#/threads?view=all")).toBe("Back to Threads");
    expect(isReturnableList("#/activity")).toBe(true);
    expect(isReturnableList("#/docs")).toBe(false);
  });
});
