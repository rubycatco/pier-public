import { describe, expect, it } from "vitest";

import type { ConversationDto } from "@pier/shared/protocol";

import {
  resolveChannelThreadHref,
  resolveChannelView,
  resolveThreadAddresses,
  type OpenChannelEntry,
} from "./channelAddress.ts";

const OLD_OPS_ID = "c0000000-0000-4000-8000-000000000111";
const NEW_OPS_ID = "c0000000-0000-4000-8000-000000000222";
const OLD_THREAD_ID = "c0000000-0000-4000-8000-000000000333";

const openChannel = (overrides: Partial<OpenChannelEntry> = {}): OpenChannelEntry => ({
  id: OLD_OPS_ID,
  kind: "private",
  name: "ops",
  target: "#ops",
  member: true,
  ...overrides,
});

describe("immutable channel and thread addressing across archive + same-name recreate", () => {
  it("pins sends, drafts, and metadata to the immutable id of an open channel", () => {
    const oldConv: ConversationDto = { id: OLD_OPS_ID, kind: "private", name: "ops", target: "#ops" };
    const view = resolveChannelView({
      routeTarget: "#ops",
      conversation: oldConv,
      openChannels: [openChannel()],
    });

    expect(view).toMatchObject({
      conversationId: OLD_OPS_ID,
      isChannel: true,
      isArchived: false,
      addressTarget: OLD_OPS_ID,
      draftKey: OLD_OPS_ID,
      openChannel: "#ops",
      displayName: "ops",
      channelLabel: "#ops",
      channelKind: "private",
    });
    expect(view.channelInfo?.id).toBe(OLD_OPS_ID);
  });

  it("never binds an old private #ops tab to a newly created public #ops, even before catch-up delivers archived_at", () => {
    const newPublicOps = openChannel({ id: NEW_OPS_ID, kind: "channel", name: "ops", target: "#ops" });
    const oldPrivateBeforeCatchUp: ConversationDto = {
      id: OLD_OPS_ID,
      kind: "private",
      name: "ops",
      target: "#ops",
    };

    const duringWindow = resolveChannelView({
      routeTarget: "#ops",
      conversation: oldPrivateBeforeCatchUp,
      openChannels: [newPublicOps],
    });
    expect(duringWindow.channelInfo).toBeUndefined();
    expect(duringWindow.openChannel).toBeUndefined();
    expect(duringWindow.addressTarget).toBe(OLD_OPS_ID);
    expect(duringWindow.draftKey).toBe(OLD_OPS_ID);
    expect(duringWindow.channelKind).toBe("private");

    const afterCatchUp = resolveChannelView({
      routeTarget: "#ops",
      conversation: { ...oldPrivateBeforeCatchUp, target: OLD_OPS_ID, archived_at: "2026-12-09T06:00:00.000Z" },
      openChannels: [newPublicOps],
    });
    expect(afterCatchUp.isArchived).toBe(true);
    expect(afterCatchUp.channelInfo).toBeUndefined();
    expect(afterCatchUp.openChannel).toBeUndefined();
    expect(afterCatchUp.addressTarget).toBe(OLD_OPS_ID);
    expect(afterCatchUp.draftKey).toBe(OLD_OPS_ID);
    expect(afterCatchUp.displayName).toBe("ops");
    expect(afterCatchUp.channelKind).toBe("private");

    // Opening the new public #ops gets its own separate draftKey and channelInfo.
    const newView = resolveChannelView({
      routeTarget: "#ops",
      conversation: { id: NEW_OPS_ID, kind: "channel", name: "ops", target: "#ops" },
      openChannels: [newPublicOps],
    });
    expect(newView.draftKey).toBe(NEW_OPS_ID);
    expect(newView.draftKey).not.toBe(afterCatchUp.draftKey);
    expect(newView.channelInfo?.id).toBe(NEW_OPS_ID);
  });

  it("formats standalone archived threads opened by UUID cleanly", () => {
    const view = resolveChannelView({
      routeTarget: OLD_THREAD_ID,
      conversation: {
        id: OLD_THREAD_ID,
        kind: "thread",
        name: null,
        target: OLD_THREAD_ID,
        archived_at: "2026-12-09T06:00:00.000Z",
      },
      openChannels: [],
    });

    expect(view.isChannel).toBe(false);
    expect(view.isArchived).toBe(true);
    expect(view.displayName).toBe("Thread");
    expect(view.addressTarget).toBe(OLD_THREAD_ID);
  });

  it("links archived channel threads by immutable thread UUID and omits starter links on 0-reply messages", () => {
    expect(
      resolveChannelThreadHref(5, { target: OLD_THREAD_ID }, { isArchived: true, openChannel: undefined, conversationId: OLD_OPS_ID }),
    ).toBe(`#/t/${OLD_THREAD_ID}`);
    expect(
      resolveChannelThreadHref(6, undefined, { isArchived: true, openChannel: undefined, conversationId: OLD_OPS_ID, hasReplies: false }),
    ).toBeUndefined();
    expect(
      resolveChannelThreadHref(7, undefined, { isArchived: true, openChannel: undefined, conversationId: OLD_OPS_ID, hasReplies: true }),
    ).toBe(`#/t/${encodeURIComponent(`${OLD_OPS_ID}:7`)}`);
    expect(
      resolveChannelThreadHref(5, undefined, { isArchived: false, openChannel: "#ops", conversationId: OLD_OPS_ID }),
    ).toBe("#/c/ops%3A5");
  });

  it("pins Thread sends, root reads, attachments, and drafts to old channel/thread UUIDs", () => {
    const unstartedInOld = resolveThreadAddresses({
      channel: "#ops",
      seq: 5,
      channelId: OLD_OPS_ID,
      threadId: undefined,
      listedThreadTarget: undefined,
      isArchived: false,
    });
    expect(unstartedInOld.channelAddress).toBe(OLD_OPS_ID);
    expect(unstartedInOld.timelineTarget).toBe(`${OLD_OPS_ID}:5`);
    expect(unstartedInOld.actionTarget).toBe(`${OLD_OPS_ID}:5`);
    expect(unstartedInOld.draftKey).toBe(`${OLD_OPS_ID}:5`);

    const archivedWithReplies = resolveThreadAddresses({
      channel: "#ops",
      seq: 5,
      channelId: OLD_OPS_ID,
      threadId: OLD_THREAD_ID,
      listedThreadTarget: OLD_THREAD_ID,
      isArchived: true,
    });
    expect(archivedWithReplies.actionTarget).toBe(OLD_THREAD_ID);
    expect(archivedWithReplies.threadHash).toBe(`#/t/${OLD_THREAD_ID}`);
    expect(archivedWithReplies.backHash).toBe(`#/t/${OLD_OPS_ID}`);

    // A thread under message 5 of the newly created public #ops has a completely distinct draft key and targets.
    const newOpsThread = resolveThreadAddresses({
      channel: "#ops",
      seq: 5,
      channelId: NEW_OPS_ID,
      threadId: undefined,
      listedThreadTarget: undefined,
      isArchived: false,
    });
    expect(newOpsThread.draftKey).toBe(`${NEW_OPS_ID}:5`);
    expect(newOpsThread.draftKey).not.toBe(unstartedInOld.draftKey);
  });
});
