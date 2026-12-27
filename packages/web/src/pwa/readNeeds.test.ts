import { describe, expect, it } from "vitest";

import type { InboxNeeds } from "@pier/shared/protocol";

import { ApiError } from "../api/client.ts";
import { readNeeds } from "./readNeeds.ts";

const answer: InboxNeeds = {
  entries: [],
  attention: { count: 2, capped: false },
  asks: [
    { task_id: "t-1", workroom_conversation_id: "room-1", waiting_event_id: "e-1", waiting_since: "2026-12-26T08:00:00.000Z" },
    { task_id: "t-1", workroom_conversation_id: "room-1", waiting_event_id: "e-2", waiting_since: "2026-12-26T09:00:00.000Z", later_until: "2026-12-27T00:00:00.000Z" },
  ],
};

const refusing = (status: number) => ({ inboxNeeds: () => Promise.reject(new ApiError(status, "INVALID_REQUEST", "No.")) });

describe("the small read of what waits on the reader (T-2122)", () => {
  it("gives each thing a Task asks on its own, as the full list would give it", async () => {
    expect(await readNeeds({ inboxNeeds: async () => answer })).toEqual({
      inbox: answer,
      tasks: [
        { id: "t-1", status: "waiting", waiting_on: "answer", waiting_event_id: "e-1", waiting_since: "2026-12-26T08:00:00.000Z", waiting_later_until: null, workroom_conversation_id: "room-1" },
        { id: "t-1", status: "waiting", waiting_on: "answer", waiting_event_id: "e-2", waiting_since: "2026-12-26T09:00:00.000Z", waiting_later_until: "2026-12-27T00:00:00.000Z", workroom_conversation_id: "room-1" },
      ],
    });
  });

  it("gives null when the server does not know it, and fails when it fails", async () => {
    expect(await readNeeds(refusing(400))).toBe(null);
    await expect(readNeeds(refusing(503))).rejects.toThrow("No.");
  });
});
