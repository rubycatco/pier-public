import { describe, expect, it } from "vitest";

import { inboxAttentionCount, type MessageDto, type MessageRequestDto } from "@pier/shared/protocol";

import { decisionsWaitingNow, liveRequests, mayDecideRequest, requestHeadline, requestStandingText, requestValueLines } from "./ownerRequests.ts";

const options = [{ text: "Create @keel", decision: "approved" as const }, { text: "Don't", decision: "declined" as const }];
const open: MessageRequestDto = { kind: "create_agent", options, state: "open" };

function message(seq: number, values: Partial<MessageDto> = {}): MessageDto {
  return {
    id: `m${seq}`,
    conversation_id: "c",
    conv_seq: seq,
    sender_id: "ada-id",
    sender_handle: "ada",
    kind: "chat",
    content: "Create agent @keel:\n- runtime: claude",
    mentions: [],
    created_at: "2026-12-17T10:00:00.000Z",
    ...values,
  };
}

describe("how requests stand as the page holds them", () => {
  it("keeps what the server said until something later in the conversation changes it", () => {
    expect(liveRequests([message(1, { request: open })]).get("m1")).toEqual(open);
    expect(liveRequests([message(1)]).size).toBe(0);
  });

  it("decides a request by the decision that names it, with who decided and whether it was done", () => {
    const decision = message(3, { kind: "event", sender_handle: "bob", request_decision: { request_id: "m1", decision: "approved", done: false } });
    expect(liveRequests([message(1, { request: open }), message(2, { sender_id: "x" }), decision]).get("m1")).toEqual({
      ...open,
      state: "approved",
      done: false,
      decided_by: "bob",
      decision_seq: 3,
    });
    const declined = message(2, { kind: "event", sender_handle: "bob", request_decision: { request_id: "m1", decision: "declined" } });
    expect(liveRequests([message(1, { request: open }), declined]).get("m1")).toMatchObject({ state: "declined", decided_by: "bob" });
  });

  it("marks a waiting request asked again by the same agent, but not one another agent asked or one decided", () => {
    const again = liveRequests([message(1, { request: open }), message(2, { request: open })]);
    expect(again.get("m1")?.state).toBe("superseded");
    expect(again.get("m2")?.state).toBe("open");
    const other = liveRequests([message(1, { request: open }), message(2, { request: open, sender_id: "wren-id" })]);
    expect(other.get("m1")?.state).toBe("open");
    const decided = liveRequests([message(1, { request: { ...open, state: "declined", decided_by: "bob" } }), message(2, { request: open })]);
    expect(decided.get("m1")?.state).toBe("declined");
  });

  it("lets only the owner decide, and only while it waits", () => {
    expect(mayDecideRequest(open, { kind: "human", role: "owner" })).toBe(true);
    expect(mayDecideRequest(open, { kind: "human", role: "member" })).toBe(false);
    expect(mayDecideRequest(open, { kind: "agent", role: "admin" })).toBe(false);
    expect(mayDecideRequest({ ...open, state: "superseded" }, { kind: "human", role: "owner" })).toBe(false);
  });

  it("says how it stands, and never a request not done as done", () => {
    expect(requestStandingText({ ...open, state: "approved", done: true, decided_by: "bob" })).toBe("Approved by @bob and done");
    expect(requestStandingText({ ...open, state: "approved", done: false, decided_by: "bob" })).toContain("but not done");
    expect(requestStandingText({ ...open, state: "declined", decided_by: "bob" })).toBe("Declined by @bob");
    expect(requestHeadline(message(1))).toBe("Create agent @keel");
  });

  it("leaves out of what waits now what the reader put off", () => {
    const listed = [
      { message: message(1, { request: open }), target: "#general:3", counted_unread: false },
      { message: message(2, { request: open }), target: "#general:4", counted_unread: false, later_until: "2026-12-18T00:00:00.000Z" },
    ];
    expect(decisionsWaitingNow([], listed).messages.map((each) => each.target)).toEqual(["#general:3"]);
  });

  it("counts decisions from either list, excluding deferred and answered ones", () => {
    const later = "2026-12-18T00:00:00.000Z";
    const tasks = [
      { status: "waiting", waiting_later_until: null },
      { status: "waiting", waiting_later_until: later },
      { status: "in_progress", waiting_later_until: null },
    ] as const;
    const requests = [listedRequest(false), listedRequest(true), listedRequest(true, later)];
    expect(decisionsWaitingNow(tasks, requests)).toEqual({ count: 3, tasks: [tasks[0]], messages: requests.slice(0, 2) });
    expect(decisionsWaitingNow(tasks, undefined).count).toBe(1);
    expect(decisionsWaitingNow(undefined, requests).count).toBe(2);
    expect(decisionsWaitingNow(undefined, undefined).count).toBe(0);
  });

  it("shows a request's values as plain lines on a card", () => {
    expect(requestValueLines({ content: "Create agent @keel:\n\n- runtime: codex\n- channels: `#general`\n\nWhy: Reviews" })).toEqual([
      "runtime: codex",
      "channels: #general",
      "Why: Reviews",
    ]);
  });

  it("counts a request in the badge once, read or not, and not once put off", () => {
    const threads = { unread: 1, unread_capped: false, mentioned: true };
    expect(inboxAttentionCount({ entries: [], threads, requests: [listedRequest(true)] })).toBe(1);
    expect(inboxAttentionCount({ entries: [], threads: { ...threads, unread: 0 }, requests: [listedRequest(false)] })).toBe(1);
    expect(inboxAttentionCount({ entries: [], threads: { ...threads, unread: 0 }, requests: [listedRequest(false, "2026-12-18T00:00:00.000Z")] })).toBe(0);
  });
});

function listedRequest(counted_unread: boolean, later_until?: string) {
  return {
    message: message(1, { request: open }), target: "#general:3", counted_unread, ...(later_until === undefined ? {} : { later_until }),
  };
}
