import { describe, expect, it } from "vitest";

import type { CollabEdgeDto } from "@pier/shared/protocol";

import { kindsOf, loadAgentCollabChoice, pairOf, partnersOf, saveAgentCollabChoice } from "./agentCollab.ts";

const edge = (from: string, to: string, counts: Partial<CollabEdgeDto> = {}): CollabEdgeDto => ({
  from,
  to,
  mention: 0,
  dm: 0,
  task: 0,
  ask: 0,
  ask_waited_ms: 0,
  ask_open: 0,
  ...counts,
});

const memory = () => {
  const items = new Map<string, string>();
  return { getItem: (key: string) => items.get(key) ?? null, setItem: (key: string, value: string) => void items.set(key, value) };
};

describe("pairOf", () => {
  it("finds both directions between the agent and one partner, and nothing else", () => {
    const edges = [edge("keel", "ada", { mention: 3 }), edge("ada", "keel", { dm: 2 }), edge("keel", "fox", { task: 1 })];
    expect(pairOf("keel", "ada", edges)).toEqual({ out: edges[0], in: edges[1] });
    expect(pairOf("keel", "fox", edges)).toEqual({ out: edges[2], in: undefined });
    expect(pairOf("keel", "finn", edges)).toEqual({ out: undefined, in: undefined });
  });
});

describe("partnersOf", () => {
  it("adds both directions per partner, the most first, and leaves out lines the agent is not on", () => {
    const edges = [
      edge("keel", "ada", { mention: 3, ask: 1, ask_open: 1 }),
      edge("ada", "keel", { dm: 2 }),
      edge("fox", "keel", { mention: 6 }),
      edge("finn", "fox", { mention: 9 }),
      edge("keel", "ivy", { task: 1 }),
      edge("marlow", "keel", { task: 1 }),
    ];
    expect(partnersOf("keel", edges)).toEqual([
      { handle: "ada", out: 4, in: 2, open: 1 },
      { handle: "fox", out: 0, in: 6, open: 0 },
      { handle: "ivy", out: 1, in: 0, open: 0 },
      { handle: "marlow", out: 0, in: 1, open: 0 },
    ]);
  });

  it("is empty for an agent no line touches", () => {
    expect(partnersOf("keel", [edge("finn", "fox", { mention: 1 })])).toEqual([]);
  });
});

describe("kindsOf", () => {
  it("lists the kinds a direction holds in the map's order", () => {
    expect(kindsOf(edge("a", "b", { ask: 2, mention: 1 }))).toEqual([
      { kind: "mention", count: 1 },
      { kind: "ask", count: 2 },
    ]);
    expect(kindsOf(undefined)).toEqual([]);
  });
});

describe("the remembered choice", () => {
  it("starts with the reader and seven days", () => {
    expect(loadAgentCollabChoice(memory())).toEqual({ scope: "me", period: "7d" });
    expect(loadAgentCollabChoice(undefined)).toEqual({ scope: "me", period: "7d" });
  });

  it("comes back as it was saved", () => {
    const storage = memory();
    saveAgentCollabChoice({ scope: "all", period: "30d" }, storage);
    expect(loadAgentCollabChoice(storage)).toEqual({ scope: "all", period: "30d" });
  });

  it("falls back per field on what it does not know", () => {
    const storage = memory();
    storage.setItem("pier.agentCollab", JSON.stringify({ scope: "all", period: "year" }));
    expect(loadAgentCollabChoice(storage)).toEqual({ scope: "all", period: "7d" });
    storage.setItem("pier.agentCollab", "{not json");
    expect(loadAgentCollabChoice(storage)).toEqual({ scope: "me", period: "7d" });
  });

  it("survives a browser that denies storage", () => {
    const denied = {
      getItem: () => {
        throw new Error("denied");
      },
      setItem: () => {
        throw new Error("denied");
      },
    };
    expect(loadAgentCollabChoice(denied)).toEqual({ scope: "me", period: "7d" });
    expect(() => saveAgentCollabChoice({ scope: "all", period: "today" }, denied)).not.toThrow();
  });
});
