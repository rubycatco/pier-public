import { expect, it } from "vitest";

import { reviewForWeb } from "./review.ts";

it("omits only a matching final review footer and handles the publisher's short form", () => {
  const short = "\n\n(cut short: pier doc show D-4 shows all of them.)";
  const full = '\n\npier doc show D-4 shows them with the text. Answer with pier doc comment D-4 --reply <number> "...".';
  const words = "Look at 📖" + full + short;
  for (const suffix of [short, full]) {
    expect(reviewForWeb(words + suffix, "D-4")).toEqual({ ref: "D-4", end: words.length });
    expect(reviewForWeb(words + suffix, undefined)).toBeUndefined();
    expect(reviewForWeb(words + suffix, "D-5")?.end).toBe((words + suffix).length);
    expect(reviewForWeb(words + suffix + ".", "D-4")?.end).toBe((words + suffix).length + 1);
  }
});
