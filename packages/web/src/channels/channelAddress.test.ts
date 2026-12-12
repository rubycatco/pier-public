import { describe, expect, it } from "vitest";

import type { ConversationDto } from "@pier/shared/protocol";

import {
  resolveChannelThreadCopyHref,
  resolveChannelThreadHref,
  resolveChannelView,
  resolveThreadAddresses,
  type OpenChannelEntry,
} from "./channelAddress.ts";

const OLD_OPS_ID = "c0000000-0000-4000-8000-000000000111";
const NEW_OPS_ID = "c0000000-0000-4000-8000-000000000222";
const OLD_THREAD_ID = "c0000000-0000-4000-8000-000000000333";
const DM_ID = "c0000000-0000-4000-8000-000000000444";
const DM_THREAD_ID = "c0000000-0000-4000-8000-000000000555";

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

  it("shows another two's direct conversation the owner looks on at read-only, addressed and linked by id (T-235)", () => {
    const view = resolveChannelView({
      routeTarget: DM_ID,
      conversation: { id: DM_ID, kind: "dm", name: null, target: DM_ID, between: ["scout", "tibo"] },
      openChannels: [],
    });
    expect([view.isDm, view.isArchived, view.readOnly, view.between]).toEqual([true, false, true, ["scout", "tibo"]]);
    expect([view.displayName, view.channelLabel, view.addressTarget]).toEqual(["@scout ↔ @tibo", "@scout ↔ @tibo", DM_ID]);
    // Neither of the two is the owner's peer: no `@handle` to write to, nor threads addressed by one.
    expect([view.dmTarget, view.threadParent]).toEqual([undefined, undefined]);

    const own = resolveChannelView({
      routeTarget: "@keel",
      conversation: { id: DM_ID, kind: "dm", name: null, target: "@keel" },
      openChannels: [],
    });
    expect([own.readOnly, own.between, own.dmTarget]).toEqual([false, undefined, "@keel"]);

    // Its threads open by `<dm id>:<seq>`, as `/threads` lists them; one with no reply has no link.
    expect(resolveChannelThreadHref(3, { target: `${DM_ID}:3` }, { isArchived: view.readOnly, openChannel: undefined, conversationId: DM_ID })).toBe(
      `#/t/${encodeURIComponent(`${DM_ID}:3`)}`,
    );
    expect(
      resolveChannelThreadHref(4, undefined, { isArchived: view.readOnly, openChannel: undefined, conversationId: DM_ID, hasReplies: false }),
    ).toBeUndefined();
    const addresses = resolveThreadAddresses({
      channel: view.channelLabel,
      seq: 3,
      channelId: DM_ID,
      threadId: DM_THREAD_ID,
      listedThreadTarget: `${DM_ID}:3`,
      isArchived: view.readOnly,
      isDm: true,
    });
    expect([addresses.threadHash, addresses.backHash, addresses.copyThreadHash]).toEqual([
      `#/t/${DM_THREAD_ID}`,
      `#/t/${DM_ID}`,
      `#/t/${encodeURIComponent(`${DM_ID}:3`)}`,
    ]);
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
    expect(newOpsThread.copyThreadHash).toBe("#/c/ops%3A5");
  });

  it("resolves direct-message threads and copies immutable <dmId>:<seq> links instead of caller-relative @handle:<seq>", () => {
    const dmConv: ConversationDto = { id: DM_ID, kind: "dm", name: null, target: "@pick" };
    const byHandle = resolveChannelView({
      routeTarget: "@pick",
      conversation: dmConv,
      openChannels: [],
    });
    expect(byHandle).toMatchObject({
      conversationId: DM_ID,
      isChannel: false,
      isDm: true,
      isArchived: false,
      addressTarget: DM_ID,
      draftKey: "@pick",
      openChannel: undefined,
      dmTarget: "@pick",
      threadParent: "@pick",
      displayName: "@pick",
      channelLabel: "@pick",
    });

    // Opening a copied immutable DM thread link (`#/t/<dmId>%3A12`) still resolves the peer handle cleanly.
    const byId = resolveChannelView({
      routeTarget: DM_ID,
      conversation: dmConv,
      openChannels: [],
    });
    expect(byId).toMatchObject({
      conversationId: DM_ID,
      isDm: true,
      dmTarget: "@pick",
      threadParent: "@pick",
      channelLabel: "@pick",
      draftKey: "@pick",
    });

    // Navigation link uses `@pick:12` for the current reader; copied share link uses immutable `<dmId>:12`.
    expect(
      resolveChannelThreadHref(12, undefined, { isArchived: false, openChannel: "@pick", conversationId: DM_ID }),
    ).toBe("#/dm/pick%3A12");
    expect(
      resolveChannelThreadCopyHref(12, undefined, { isArchived: false, isDm: true, openChannel: "@pick", conversationId: DM_ID }),
    ).toBe(`#/t/${encodeURIComponent(`${DM_ID}:12`)}`);
    expect(
      resolveChannelThreadCopyHref(12, undefined, { isArchived: false, isDm: true, openChannel: "@pick", conversationId: undefined }),
    ).toBeUndefined();

    const dmThreadUnstarted = resolveThreadAddresses({
      channel: "@pick",
      seq: 12,
      channelId: DM_ID,
      threadId: undefined,
      listedThreadTarget: "@pick:12",
      isArchived: false,
      isDm: true,
    });
    expect(dmThreadUnstarted).toEqual({
      channelAddress: DM_ID,
      timelineTarget: `${DM_ID}:12`,
      actionTarget: `${DM_ID}:12`,
      draftKey: `${DM_ID}:12`,
      threadHash: "#/dm/pick%3A12",
      copyThreadHash: `#/t/${encodeURIComponent(`${DM_ID}:12`)}`,
      backHash: "#/dm/pick",
    });

    const dmThreadStarted = resolveThreadAddresses({
      channel: "@pick",
      seq: 12,
      channelId: DM_ID,
      threadId: DM_THREAD_ID,
      listedThreadTarget: "@pick:12",
      isArchived: false,
      isDm: true,
    });
    expect(dmThreadStarted.actionTarget).toBe(DM_THREAD_ID);
    expect(dmThreadStarted.copyThreadHash).toBe(`#/t/${encodeURIComponent(`${DM_ID}:12`)}`);

    // Before the parent DM id loads, never fall back to copying caller-relative `@pick:12`.
    const dmThreadLoading = resolveThreadAddresses({
      channel: "@pick",
      seq: 12,
      channelId: undefined,
      threadId: undefined,
      listedThreadTarget: undefined,
      isArchived: false,
      isDm: true,
    });
    expect(dmThreadLoading.copyThreadHash).toBeUndefined();
  });
});
