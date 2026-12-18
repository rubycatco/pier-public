import { describe, expect, it } from "vitest";

import { previewFollows } from "./sendPreviewQuery.ts";

describe("previewFollows", () => {
  it("is for what is said where the draft would go, or anywhere while that place does not exist yet", () => {
    expect(previewFollows({ key: "k", response: { recipients: [], conversation_id: "c1" } }, "c1")).toBe(true);
    expect(previewFollows({ key: "k", response: { recipients: [], conversation_id: "c1" } }, "c2")).toBe(false);
    expect(previewFollows({ key: "k", response: { recipients: [] } }, "c2")).toBe(true);
    const inThread = { key: "k", response: { recipients: [], conversation_id: "thread", parent_conversation_id: "channel" } };
    expect(previewFollows(inThread, "channel")).toBe(true);
    expect(previewFollows(inThread, "elsewhere")).toBe(false);
  });

  it("is for anything while a query holds no answer yet", () => {
    expect(previewFollows(undefined, "c1")).toBe(true);
    expect(previewFollows("fresh", "c1")).toBe(true);
  });
});
