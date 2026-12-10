import { describe, expect, it } from "vitest";

import { htmlAsText } from "./htmlAsText.ts";

describe("HTML written in a message", () => {
  it("becomes text wherever it stands, and nothing else changes", () => {
    const tree = {
      type: "root",
      children: [
        { type: "raw", value: "<script>alert(1)</script>" },
        {
          type: "element",
          children: [
            { type: "text", value: "use a " },
            { type: "raw", value: "<div>" },
            { type: "element", children: [{ type: "raw", value: "<img src=x onerror=alert(1)>" }] },
          ],
        },
      ],
    };

    htmlAsText()(tree);

    expect(tree).toEqual({
      type: "root",
      children: [
        { type: "text", value: "<script>alert(1)</script>" },
        {
          type: "element",
          children: [
            { type: "text", value: "use a " },
            { type: "text", value: "<div>" },
            { type: "element", children: [{ type: "text", value: "<img src=x onerror=alert(1)>" }] },
          ],
        },
      ],
    });
  });
});
