import { describe, expect, it } from "vitest";

import { actorCalled, avatarHandleOf, firstHandles, hasRenamedActor, rememberFirstHandles, subscribeFirstHandles } from "./firstHandles.ts";

describe("the first handles of renamed agents (T-752)", () => {
  it("draws a renamed agent from its first handle, under each of its names, and others from their own", () => {
    let told = 0;
    const stop = subscribeFirstHandles(() => (told += 1));
    rememberFirstHandles([
      { handle: "rook", former_handles: ["keel", "wren"] },
      { handle: "ada", former_handles: [] },
      { handle: "keel-back", former_handles: ["keel-back", "lark"] },
    ]);
    const known = firstHandles();
    expect([avatarHandleOf(known, "rook"), avatarHandleOf(known, "Wren"), avatarHandleOf(known, "ada"), avatarHandleOf(known, "keel-back")]).toEqual([
      "keel",
      "keel",
      "ada",
      "keel-back",
    ]);
    // The same list again changes nothing, and tells no one.
    rememberFirstHandles([
      { handle: "rook", former_handles: ["keel", "wren"] },
      { handle: "keel-back", former_handles: ["keel-back", "lark"] },
    ]);
    expect(told).toBe(1);
    stop();
  });

  it("finds an agent by any name it had, and the agent renamed back by both", () => {
    const actors = [
      { id: "1", handle: "rook", former_handles: ["keel"] },
      { id: "2", handle: "keel-two", former_handles: [] },
      { id: "3", handle: "ada" },
    ];
    expect([actorCalled(actors, "@keel")?.id, actorCalled(actors, "Rook")?.id, actorCalled(actors, "ada")?.id, actorCalled(actors, "@nobody")]).toEqual([
      "1",
      "1",
      "3",
      undefined,
    ]);
    // Renamed back: the name is its own now and was before, and the other stays its own too.
    const back = [{ id: "5", handle: "lark", former_handles: ["lark", "wren"] }];
    expect([actorCalled(back, "@lark")?.id, actorCalled(back, "@wren")?.id]).toEqual(["5", "5"]);
  });

  it("detects when an existing actor's handle changed without firing on additions or non-rename updates", () => {
    const before = [{ id: "1", handle: "keel" }, { id: "2", handle: "ada" }];
    expect(hasRenamedActor(before, [...before, { id: "3", handle: "wren" }])).toBe(false);
    expect(hasRenamedActor(before, [{ id: "1", handle: "rook" }, { id: "2", handle: "ada" }])).toBe(true);
  });
});
