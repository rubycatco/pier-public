import { describe, expect, it } from "vitest";

import { createPgliteDatabase } from "../db/testing.ts";
import { excerpt, NAMED_EXCERPT_LENGTH } from "./namedElsewhere.ts";
import { describeNamedElsewhere } from "./namedElsewhere.scenarios.ts";

describeNamedElsewhere("on PGlite", async () => {
  const database = await createPgliteDatabase();
  return { database, close: () => database.close() };
});

describe("the line quoted of a message naming a Task", () => {
  it("is the line that names it, on one line, cut by characters", () => {
    expect(excerpt("Release plan\n  T-42   先别合，\t等我看完  \nthanks", 2)).toBe("T-42 先别合， 等我看完");
    const long = "长".repeat(NAMED_EXCERPT_LENGTH + 5);
    expect(excerpt(long, 1)).toBe(`${"长".repeat(NAMED_EXCERPT_LENGTH)}…`);
    expect(excerpt("only one line", 3)).toBe("");
  });
});
