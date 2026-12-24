import { describe, expect, it } from "vitest";

import type { SendPreviewResponse } from "@pier/shared/protocol";

import { mentionedHandles } from "./mention.ts";
import { previewKey as keyOf, recipientsLine } from "./sendPreview.ts";

const to = (...handles: string[]): SendPreviewResponse["recipients"] =>
  handles.map((handle, index) => ({ actor_id: `id-${index}`, handle, kind: "agent" }));

const previewKey = (target: string, text: string) => keyOf(target, text, mentionedHandles(text));

describe("previewKey", () => {
  it("is nothing for a draft without words", () => {
    expect(previewKey("#dev", "")).toBeUndefined();
    expect(previewKey("#dev", "  \n ")).toBeUndefined();
  });

  it("changes with where it goes and whom it names, not with the rest of the words", () => {
    expect(previewKey("#dev", "hello")).toBe(previewKey("#dev", "hello there, anyone?"));
    expect(previewKey("#dev", "hello")).not.toBe(previewKey("#ops", "hello"));
    expect(previewKey("#dev", "hello @tibo")).not.toBe(previewKey("#dev", "hello"));
    expect(previewKey("#dev", "@tibo and @max")).not.toBe(previewKey("#dev", "@max and @tibo"));
    // A handle in code is no mention.
    expect(previewKey("#dev", "run `@tibo`")).toBe(previewKey("#dev", "run it"));
  });
});

describe("recipientsLine", () => {
  it("says so when nobody would get it", () => {
    expect(recipientsLine({ recipients: [] })).toEqual({ tone: "amber", text: "No agent will be woken. Mention one with @." });
  });

  it("names whoever would get it, and the Task a reply is passed to", () => {
    expect(recipientsLine({ recipients: to("muse"), task_ref: "T-500" })).toEqual({ tone: "quiet", text: "Goes to @muse in T-500" });
    expect(recipientsLine({ recipients: to("max", "tibo") })?.text).toBe("Goes to @max and @tibo");
    expect(recipientsLine({ recipients: to("a", "b", "c") })?.text).toBe("Goes to @a, @b and @c");
    expect(recipientsLine({ recipients: to("a", "b", "c", "d", "e") })?.text).toBe("Goes to @a, @b, @c and 2 more");
  });

  it("says nothing in a direct conversation that goes only to the other one", () => {
    expect(recipientsLine({ recipients: to("muse") }, { dmWith: "Muse" })).toBeUndefined();
    expect(recipientsLine({ recipients: to("muse", "tibo") }, { dmWith: "muse" })?.text).toBe("Goes to @muse and @tibo");
    expect(recipientsLine({ recipients: [] }, { dmWith: "muse" })?.tone).toBe("amber");
  });
});
