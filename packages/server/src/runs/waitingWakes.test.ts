import { describe, expect, it } from "vitest";

import { createWaitingWakesRegistry, type WaitingWake } from "./waitingWakes.ts";

const wake = (conversationId: string, over: Partial<WaitingWake> = {}): WaitingWake => ({
  agentId: "ada",
  conversationId,
  taskId: null,
  since: new Date("2026-12-26T10:00:00Z"),
  cause: { reason: "runner_offline", runnerId: "mini" },
  ...over,
});

describe("what waits for a Run", () => {
  it("says where what is shown of it changed: what came, went or waits for something else, and nothing the rest", () => {
    const waiting = createWaitingWakesRegistry();
    expect(waiting.replace([])).toBeUndefined();
    expect(waiting.replace([wake("a"), wake("b")])).toEqual(["a", "b"]);
    expect(waiting.replace([wake("a"), wake("b")])).toBeUndefined();
    expect(waiting.replace([wake("a", { cause: { reason: "no_runner" } }), wake("b")])).toEqual(["a"]);
    expect(waiting.replace([wake("b"), wake("c")])).toEqual(["a", "c"]);
    // Another agent there too.
    expect(waiting.replace([wake("b"), wake("c"), wake("c", { agentId: "bob" })])).toEqual(["c"]);
    expect(waiting.replace([])).toEqual(["b", "c"]);
    expect(waiting.list()).toEqual([]);
  });

  it("says that the list changed, and nowhere what is in it, when only its order did", () => {
    const waiting = createWaitingWakesRegistry();
    waiting.replace([wake("a"), wake("b")]);
    expect(waiting.replace([wake("b"), wake("a")])).toEqual([]);
  });
});
