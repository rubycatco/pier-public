import { SOMEDAY, type InboxRequest } from "@pier/shared/protocol";
import { describe, expect, it } from "vitest";

import { firstScreen } from "./firstScreen.ts";

const request = (laterUntil?: string): InboxRequest => ({
  message: { id: "m1", conversation_id: "thread-1" } as InboxRequest["message"],
  target: "#general:3",
  ...(laterUntil === undefined ? {} : { later_until: laterUntil }),
});
const LATER = "2026-12-20T12:00:00.000Z";

describe("firstScreen (T-1186)", () => {
  it("opens Decisions as soon as one list holds a decision not put off, without waiting for the other", () => {
    expect(firstScreen({ requests: [request()], inboxSettled: true, waitingOnMe: undefined, waitingSettled: false })).toBe("decisions");
    expect(firstScreen({ requests: undefined, inboxSettled: false, waitingOnMe: [{ status: "waiting", waiting_later_until: null }], waitingSettled: true })).toBe("decisions");
  });

  it("waits for both lists before going elsewhere, and counts a failed one as empty", () => {
    expect(firstScreen({ requests: [], inboxSettled: true, waitingOnMe: undefined, waitingSettled: false })).toBeUndefined();
    expect(firstScreen({ requests: undefined, inboxSettled: false, waitingOnMe: [], waitingSettled: true })).toBeUndefined();
    expect(firstScreen({ requests: undefined, inboxSettled: true, waitingOnMe: undefined, waitingSettled: true })).toBe("elsewhere");
  });

  it("goes elsewhere when every decision is put off with Later, or a listed Task no longer waits", () => {
    expect(firstScreen({ requests: [], inboxSettled: true, waitingOnMe: [{ status: "in_progress", waiting_later_until: null }], waitingSettled: true })).toBe("elsewhere");
    for (const until of [LATER, SOMEDAY]) {
      expect(
        firstScreen({ requests: [request(until)], inboxSettled: true, waitingOnMe: [{ status: "waiting", waiting_later_until: until }], waitingSettled: true }),
      ).toBe("elsewhere");
    }
  });
});
