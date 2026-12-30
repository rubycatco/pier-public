import { describe, expect, it } from "vitest";

import { WAKE_WAIT_REASONS, type ConversationDto, type QueuedWakeDto, type RunDto } from "@pier/shared/protocol";

import { busyPlaceName, receiptWaits } from "./receiptWaits.ts";

const HERE = "conv-dev";

function runAt(id: string, conversation: ConversationDto | null): RunDto {
  return {
    id,
    agent_handle: "keel",
    runner_id: "runner-1",
    runner_name: "laptop",
    runtime: "claude",
    for_task: false,
    status: "running",
    conversation,
    started_at: "2026-12-23T16:09:00.000Z",
    activity: null,
    last_activity_at: null,
    last_said: null,
  } as RunDto;
}

const inThread = runAt("run-thread", { id: "conv-839", kind: "thread", name: null, target: "#dev:839" });
const hidden = runAt("run-hidden", null);

function queued(reason: QueuedWakeDto["reason"], over: Partial<QueuedWakeDto> = {}): QueuedWakeDto {
  return {
    agent_handle: "keel",
    runner_id: "runner-1",
    runner_name: "laptop",
    runtime: "claude",
    for_task: false,
    conversation: { id: HERE, kind: "channel", name: "dev", target: "#dev" },
    reason,
    since: "2026-12-23T16:22:00.000Z",
    until: null,
    held_by: [],
    ...over,
  };
}

const waitOf = (wake: QueuedWakeDto, runs: readonly RunDto[] = [], state: "pending" | "received" = "pending") =>
  receiptWaits([{ handle: "keel", state }], HERE, { runs, queued: [wake] }, (iso) => iso.slice(11, 16)).get("keel");

describe("receiptWaits (T-1756)", () => {
  it("names where a busy agent is at work", () => {
    expect(waitOf(queued("busy", { held_by: ["run-thread"] }), [inThread])).toEqual({
      label: "keel is busy in",
      busy: true,
      target: "#dev:839",
      text: "its Run is at work in #dev:839 and comes here when that turn ends",
      inTask: false,
    });
    const workroom = { id: HERE, kind: "task", name: null, target: "T-42" } as const;
    expect(waitOf(queued("busy", { held_by: ["run-thread"], conversation: workroom }), [inThread])).toMatchObject({ inTask: true });
  });

  it("says only that the agent is busy when the reader cannot see where, or that Run is gone from the list", () => {
    const elsewhere = { label: "keel is busy elsewhere", busy: true, target: null, text: "its Run is at work elsewhere and comes here when that turn ends", inTask: false };
    expect(waitOf(queued("busy", { held_by: ["run-hidden"] }), [hidden])).toEqual(elsewhere);
    expect(waitOf(queued("busy", { held_by: ["run-gone"] }), [inThread])).toEqual(elsewhere);
  });

  it("gives every other reason in the words the Runs page uses", () => {
    expect(waitOf(queued("runner_offline"))).toEqual({
      label: "keel · Computer offline",
      busy: false,
      target: null,
      text: "the computer laptop is not connected",
      inTask: false,
    });
    expect(waitOf(queued("runner_paused", { paused_by: "owner" }))).toMatchObject({
      label: "keel · Computer paused",
      text: "the computer laptop is paused by an owner and takes no new work until the pause is lifted",
    });
    expect(waitOf(queued("backoff", { until: "2026-12-23T16:30:00.000Z" }))).toMatchObject({
      label: "keel · Retrying after a failure",
      text: "its last Run here failed; it is tried again at 16:30",
    });
    // For a slot the text names who holds it, but the agent itself is not at work anywhere.
    expect(waitOf(queued("no_slot", { held_by: ["run-thread"] }), [inThread])).toMatchObject({ label: "keel · Waiting for a slot", busy: false, target: null });
    for (const reason of WAKE_WAIT_REASONS) expect(waitOf(queued(reason))?.text, reason).toBeTruthy();
  });

  it("gives no reason without one for this agent, this conversation and a message still pending", () => {
    const wake = queued("runner_offline");
    expect(waitOf(wake, [], "received")).toBeUndefined();
    expect(waitOf({ ...wake, agent_handle: "marlow" })).toBeUndefined();
    expect(waitOf({ ...wake, conversation: { id: "conv-ops", kind: "channel", name: "ops", target: "#ops" } })).toBeUndefined();
    expect(waitOf({ ...wake, conversation: null })).toBeUndefined();
    expect(waitOf({ ...wake, reason: "from_a_newer_server" as QueuedWakeDto["reason"] })).toBeUndefined();
    const pending = [{ handle: "keel", state: "pending" as const }];
    for (const live of [undefined, { runs: [] }, { runs: [], queued: [] }]) expect(receiptWaits(pending, HERE, live, String).size).toBe(0);
  });
});

it("names a thread of the channel being read by its number, and any other place in full", () => {
  expect(busyPlaceName("#dev:839", "#dev")).toBe("#839");
  expect(busyPlaceName("#dev:839", "#ops")).toBe("#dev:839");
  expect(busyPlaceName("#dev:839", undefined)).toBe("#dev:839");
  expect(busyPlaceName("#dev", "#dev")).toBe("#dev");
  expect(busyPlaceName("T-42", "#dev")).toBe("T-42");
  expect(busyPlaceName("@keel", "#dev")).toBe("your DM");
  expect(busyPlaceName("@keel:12", "#dev")).toBe("your DM");
  expect(busyPlaceName("@keel:12", "@keel")).toBe("#12");
});
