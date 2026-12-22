import { describe, expect, it } from "vitest";

import { deletedThreadNotice } from "./deletedThreadNotice.ts";
import { canDeleteThread } from "./threadSignals.ts";

describe("the owner's Delete thread action", () => {
  it("requires an existing thread under an unarchived parent the owner participates in", () => {
    const owner = { role: "owner", kind: "human" } as const;
    expect(canDeleteThread(owner, "thread", false)).toBe(true);
    expect(canDeleteThread(owner, undefined, false)).toBe(false);
    expect(canDeleteThread(owner, "thread", true)).toBe(false);
    expect(canDeleteThread({ role: "admin", kind: "agent" }, "thread", false)).toBe(false);
    expect(canDeleteThread({ role: "member", kind: "human" }, "thread", false)).toBe(false);
  });

  it("distinguishes kept files and storage failures from deleted attachments", () => {
    const result = { messages: 2, attachments: 3, attachments_kept: 1, files_not_removed: 2, tasks_unlinked: 1 };
    expect(deletedThreadNotice(result)).toBe(
      "Deleted 2 messages in the thread and 3 attachments. Kept 1 shared file. Unlinked 1 Task. Could not remove 2 files from storage.",
    );
    expect(deletedThreadNotice({ ...result, files_not_removed: 0 })).not.toContain("Could not");
  });
});
