import { describe, expect, it } from "vitest";

import type { ConversationPeersResponse } from "@pier/shared/protocol";

import type { ContextSummary } from "./conversationUsage.ts";
import { comparePeers, contextWithin, isHigh } from "./peerAdvice.ts";

const peers = (values: Partial<ConversationPeersResponse> = {}): ConversationPeersResponse => ({
  conversation_id: "c",
  kind: "dm",
  size: "small",
  since: "2026-11-13T00:00:00.000Z",
  current: { messages: 8, runs: 7, tokens: 2_400_000, fresh_starts: 6 },
  fresh_by_agent: [{ agent_handle: "keel", fresh_starts: 6, first: 1, within_hour: 4, later: 1, unknown: 0 }],
  peers: 9,
  medians: { messages: 6, runs: 3, tokens: 600_000, fresh_starts: 2 },
  ...values,
});

const context = (values: Partial<ContextSummary> = {}): ContextSummary => ({
  rows: [{ key: "tool:Bash", label: "Tool output: Bash", chars: 550, share: 0.55 }],
  coverage: "7 of 7 runs",
  missing: [],
  partial: false,
  compactions: 0,
  ...values,
});

describe("high", () => {
  it("is twice the median or more, never against a median of 0", () => {
    expect([isHigh(4, 2), isHigh(3, 2), isHigh(5, 0), isHigh(5, undefined)]).toEqual([true, false, false, false]);
  });
});

describe("comparing with peers", () => {
  it("marks what is high and says why, from the numbers", () => {
    const compared = comparePeers(peers(), context());
    expect(compared?.heading).toBe("Last 30 days, against the medians of 9 other direct conversations of up to 10 messages");
    expect(compared?.rows.map((row) => [row.label, row.current, row.median, row.high])).toEqual([
      ["Messages", "8", "6", false],
      ["Runs", "7", "3", true],
      ["New sessions", "6", "2", true],
      ["Tokens", "2.4M", "600K", true],
    ]);
    expect(compared?.advice).toEqual([
      "New sessions: 6, against a median of 2. keel began 6 new sessions here, 4 of them within an hour of its last turn here. Sending related messages together, or while it is still at work, lets it go on in the same session instead of loading its context again.",
      "Tokens: 2.4M, against a median of 600K. Tool output: Bash is 55% of what the transcripts record: check whether the agent reads whole large files or long logs where a search or a range would do.",
    ]);
  });

  it("does not advise sending messages together when the new sessions are different agents' first Runs", () => {
    const compared = comparePeers(
      peers({ fresh_by_agent: ["a", "b", "c", "d", "e", "f"].map((agent) => ({ agent_handle: agent, fresh_starts: 1, first: 1, within_hour: 0, later: 0, unknown: 0 })) }),
      context(),
    );
    expect(compared?.advice[0]).toContain("Each new session was an agent's first Run here (6 agents)");
    expect(compared?.advice[0]).not.toContain("Sending related messages together");
  });

  it("blames a cold cache only when every new session came an hour or more after the agent's last Run, and gives no cause when they differ", () => {
    const cold = comparePeers(peers({ fresh_by_agent: [{ agent_handle: "keel", fresh_starts: 6, first: 0, within_hour: 0, later: 6, unknown: 0 }] }), context());
    expect(cold?.advice[0]).toContain("an hour or more after the same agent's last turn here");
    const mixed = comparePeers(peers({ fresh_by_agent: [{ agent_handle: "keel", fresh_starts: 6, first: 1, within_hour: 1, later: 4, unknown: 0 }] }), context());
    expect(mixed?.advice.some((line) => line.startsWith("New sessions"))).toBe(false);
    expect(mixed?.anyHigh).toBe(true);
  });

  it("gives no advice on two new sessions, though they are twice the median", () => {
    const compared = comparePeers(peers({ current: { messages: 8, runs: 3, tokens: 100, fresh_starts: 2 }, medians: { messages: 6, runs: 3, tokens: 600_000, fresh_starts: 1 } }), context());
    expect([compared?.rows.find((row) => row.key === "fresh_starts")?.high, compared?.advice]).toEqual([true, []]);
  });

  it("names no main cause while the transcripts cover only some Runs", () => {
    const compared = comparePeers(peers(), context({ coverage: "3 of 7 runs", missing: ["4 runs: its computer's daemon is too old"] }));
    expect(compared?.advice[1]).toBe("Tokens: 2.4M, against a median of 600K. What the transcripts record covers 3 of 7 runs, so no main cause is named.");
  });

  it("names no main cause when a transcript was read only in part", () => {
    const compared = comparePeers(peers(), context({ partial: true }));
    expect(compared?.advice[1]).toBe("Tokens: 2.4M, against a median of 600K. Some transcripts are too long to read whole, so no main cause is named.");
  });

  it("compares nothing with too few peers, and nothing for a kind that is not compared", () => {
    const few = comparePeers(peers({ peers: 3, medians: null }), context());
    expect([few?.note, few?.advice, few?.rows.every((row) => !row.high && row.median === null)]).toEqual([
      "Only 3 other direct conversations of up to 10 messages had Runs in the last 30 days: too few to say what is usual.",
      [],
      true,
    ]);
    expect(comparePeers(peers({ kind: null }), context())).toBeNull();
  });
});

describe("the window of what the transcripts record", () => {
  it("keeps only the Runs that began in the window, and counts them against the window's Runs", () => {
    const parts = { input: {}, tool_output: [], text: 1, reasoning: 0, sub_agents: 0, compactions: 0, partial: false };
    const within = contextWithin(
      { conversation_id: "c", runs_total: 30, runs: [{ run_id: "new", parts }, { run_id: "old", parts }, { run_id: "unlisted", missing: "runner_offline" }] },
      new Map([
        ["new", "2026-12-10T00:00:00.000Z"],
        ["old", "2026-10-01T00:00:00.000Z"],
      ]),
      "2026-11-13T00:00:00.000Z",
      1,
    );
    expect(within).toEqual({ conversation_id: "c", runs_total: 1, runs: [{ run_id: "new", parts }] });
  });
});
