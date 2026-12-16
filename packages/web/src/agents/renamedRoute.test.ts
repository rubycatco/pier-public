import { describe, expect, it } from "vitest";

import { createDraftStore } from "../messages/drafts.ts";
import { renamedDmHash, renamedDmTarget } from "./renamedRoute.ts";

const actors = [
  { handle: "rook", former_handles: ["keel"] },
  { handle: "lark", former_handles: ["lark", "wren"] },
  { handle: "ada" },
];

describe("a direct conversation addressed by a renamed agent's old handle (T-752)", () => {
  it("is addressed by the handle now, with its old thread and what the page shows kept", () => {
    expect(renamedDmTarget("@keel", actors)).toBe("@rook");
    expect(renamedDmTarget("@keel:7", actors)).toBe("@rook:7");
    expect(renamedDmHash("#/dm/keel", actors)).toBe("#/dm/rook");
    expect(renamedDmHash("#/dm/keel%3A7?m=2", actors)).toBe("#/dm/rook%3A7?m=2");
    expect(renamedDmHash("#/dm/keel?details=1", actors)).toBe("#/dm/rook?details=1");
  });

  it("stays when someone is called so now, renamed back included, or it names no one's old handle", () => {
    expect([renamedDmTarget("@rook", actors), renamedDmTarget("@lark", actors), renamedDmTarget("@ada", actors)]).toEqual([undefined, undefined, undefined]);
    expect([renamedDmTarget("@nobody", actors), renamedDmTarget("#keel", actors), renamedDmTarget("@keel", undefined)]).toEqual([undefined, undefined, undefined]);
    expect([renamedDmHash("#/c/keel", actors), renamedDmHash("#/dm/rook", actors)]).toEqual([undefined, undefined]);
  });

  it("moves a draft kept under the old handle to the new one", () => {
    const drafts = createDraftStore({ actorId: "me" });
    drafts.write("@keel", "half a thought");
    expect(drafts.adopt("@keel", renamedDmTarget("@keel", actors)!)).toBe(true);
    // Kept under the new handle only; what still asks for the old one is led there.
    expect([drafts.targets(), drafts.get("@rook").text, drafts.get("@keel").text]).toEqual([["@rook"], "half a thought", "half a thought"]);
  });
});
