import type { ChannelsResponse, InboxResponse } from "@pier/shared/protocol";
import { describe, expect, it } from "vitest";

import { landingHash, type LandingInput } from "./landing.ts";
import { CHANNELS_HASH, DECISIONS_HASH, THREADS_HASH } from "./routes.ts";

const channels = [{ target: "#design", name: "design", member: true }, { target: "#general", name: "general", member: true }] as unknown as ChannelsResponse["channels"];
const inbox = (unread: number): InboxResponse => ({ entries: [], threads: { unread, unread_capped: false, mentioned: false } });
const settled: LandingInput = {
  implicit: true, desktop: false, inbox: inbox(0), requests: [], inboxSettled: true, waitingOnMe: [], waitingSettled: true, channels, channelsSettled: true,
};

describe("where the page goes by itself (T-2117)", () => {
  it("opens Decisions first, on a phone and on a computer", () => {
    const waitingOnMe = [{ status: "waiting", waiting_later_until: null }] as const;
    for (const desktop of [true, false]) expect(landingHash({ ...settled, desktop, waitingOnMe, inbox: inbox(2) })).toBe(DECISIONS_HASH);
    // An explicit `#/` asks for the list, whatever waits.
    expect(landingHash({ ...settled, implicit: false, waitingOnMe })).toBeUndefined();
  });

  it("opens the first channel beside the list on a computer, also at an explicit `#/`", () => {
    for (const implicit of [true, false]) expect(landingHash({ ...settled, implicit, desktop: true })).toBe("#/c/design");
    expect(landingHash({ ...settled, desktop: true, channels: [] })).toBeUndefined();
  });

  it("opens unread Threads, the primary channel or the list on a phone", () => {
    expect(landingHash({ ...settled, inbox: inbox(1) })).toBe(THREADS_HASH);
    expect(landingHash(settled)).toBe("#/c/general");
    expect(landingHash({ ...settled, channels: [] })).toBe(CHANNELS_HASH);
  });

  it("says nothing until the lists that decide it have answered", () => {
    for (const desktop of [true, false]) {
      expect(landingHash({ ...settled, desktop, waitingOnMe: undefined, waitingSettled: false })).toBeUndefined();
      expect(landingHash({ ...settled, desktop, channels: undefined, channelsSettled: false })).toBeUndefined();
    }
  });
});
