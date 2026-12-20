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
    expect(pushedFrom({ pierBack: "#/board" })).toBeUndefined();
    expect(pushedFrom({ pierBack: 3 })).toBeUndefined();
    expect(pushedFrom(null)).toBeUndefined();
    expect(pushedFrom("#/activity")).toBeUndefined();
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
