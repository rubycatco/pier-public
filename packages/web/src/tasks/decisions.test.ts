import { describe, expect, it } from "vitest";

import { decisionHeadline, earlierDecisions } from "./decisions.ts";

describe("the decisions on a Task", () => {
  it("puts away all but the latest three, and never just one", () => {
    expect([0, 1, 3, 4, 5, 9].map(earlierDecisions)).toEqual([0, 0, 0, 0, 2, 6]);
  });

  it("says what was asked in one plain line", () => {
    expect(decisionHeadline(
      "May I merge PR #81 (https://github.com/keel/harbor/pull/81) once its CI is green? Approve and I take in main with the two test fixes, wait for green CI and merge it.\n\nIt is part 1 of 4.",
    )).toBe("May I merge PR #81 once its CI is green?");
    expect(decisionHeadline("**Merge** [the fix](https://example.com/pr/1)?\n\n- **Cost:** none.")).toBe("Merge the fix?");
    expect(decisionHeadline("可以合并 PR #81（https://github.com/keel/harbor/pull/81）吗？")).toBe("可以合并 PR #81吗？");
    expect(decisionHeadline("Merge https://github.com/keel/harbor/pull/81 now?")).toBe("Merge harbor#81 now?");
    expect(decisionHeadline(null)).toBeNull();
  });
});
