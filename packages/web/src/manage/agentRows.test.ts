import { describe, expect, it } from "vitest";

import type { ConversationDto } from "@pier/shared/protocol";

import { groupQueuedWaits, orderAgentViews } from "./agentRows.ts";
import type { ManagedAgentQueuedSummary, ManagedAgentView } from "./manageView.ts";

const conversation = (id: string, target: string): ConversationDto => ({ id, target }) as ConversationDto;
const wait = (label: string, conv: ConversationDto | null): ManagedAgentQueuedSummary => ({
  reason: "runner_offline",
  label,
  forTask: false,
  conversation: conv,
  until: null,
});
const view = (
  handle: string,
  state: { working?: boolean; queued?: number; attention?: boolean } = {},
): ManagedAgentView =>
  ({
    agent: { handle },
    working: state.working === true ? { count: 1, label: "Working", conversation: null } : null,
    queued: Array.from({ length: state.queued ?? 0 }, () => wait("Waiting", null)),
    needsAttention: state.attention === true,
  }) as unknown as ManagedAgentView;
const handles = (views: readonly ManagedAgentView[]) => views.map((v) => v.agent.handle);

describe("the order of Manage's agent rows", () => {
  const views = [
    view("ada"),
    view("bob", { attention: true }),
    view("cora", { working: true }),
    view("dan", { queued: 1 }),
    view("eve", { working: true, attention: true }),
    view("finn", { queued: 2, attention: true }),
  ];

  it("puts agents at work first, then those waiting, then those needing a hand, each group by handle", () => {
    expect(handles(orderAgentViews(views))).toEqual(["cora", "eve", "dan", "bob", "finn", "ada"]);
  });

  it("keeps the order it was given while a row is open, with agents new to it after", () => {
    const held = ["ada", "cora", "bob"];
    expect(handles(orderAgentViews(views, held))).toEqual(["ada", "cora", "bob", "eve", "dan", "finn"]);
  });
});

describe("an agent's waits", () => {
  it("are said once per reason, naming each conversation once, in the order they began", () => {
    const t1 = conversation("c1", "T-1");
    const t5 = conversation("c5", "T-5");
    const groups = groupQueuedWaits([
      wait("Computer offline", t1),
      wait("Usage limit", t5),
      wait("Computer offline", t5),
      wait("Computer offline", t1),
      wait("Computer offline", null),
    ]);
    expect(groups.map((g) => [g.label, g.conversations.map((c) => c.target)])).toEqual([
      ["Computer offline", ["T-1", "T-5"]],
      ["Usage limit", ["T-5"]],
    ]);
  });
});
