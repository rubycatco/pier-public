import { describe, expect, it } from "vitest";

import { askForMentions, MENTIONS_ASK_MS, onMentionsAsk, takeMentionsAsk } from "./mentionsFocus.ts";

describe("mentionsFocus", () => {
  it("keeps an ask for its view until that view takes it, once", () => {
    askForMentions("T-42");
    expect(takeMentionsAsk("D-12")).toBe(false);
    expect(takeMentionsAsk("T-42")).toBe(true);
    expect(takeMentionsAsk("T-42")).toBe(false);
  });

  it("tells a view that is already showing, until it stops listening", () => {
    const heard: string[] = [];
    const stop = onMentionsAsk((center) => heard.push(center));
    askForMentions("D-12");
    stop();
    askForMentions("D-13");
    expect(heard).toEqual(["D-12"]);
    expect(takeMentionsAsk("D-12")).toBe(true);
    expect(takeMentionsAsk("D-13")).toBe(true);
  });

  it("lets an ask lapse when its view does not show soon after", () => {
    askForMentions("T-7", 1_000);
    expect(takeMentionsAsk("T-7", 1_000 + MENTIONS_ASK_MS + 1)).toBe(false);
    expect(takeMentionsAsk("T-7", 1_000)).toBe(false);
  });
});
