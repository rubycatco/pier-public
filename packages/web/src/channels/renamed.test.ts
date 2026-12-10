import { describe, expect, it } from "vitest";

import { renamedHash, renamedTarget } from "./renamed.ts";

const channels = [
  { name: "pier-dev", former_names: ["dev", "devs"] },
  { name: "general" },
  { name: "dev-old", former_names: ["dev-older"] },
];

describe("a renamed channel's old name", () => {
  it("is the channel's new name, for the channel and its threads", () => {
    expect(renamedTarget("#dev", channels)).toBe("#pier-dev");
    expect(renamedTarget("#devs:12", channels)).toBe("#pier-dev:12");
    expect(renamedTarget("#dev-older", channels)).toBe("#dev-old");
  });

  it("is left alone when a channel is called that now, or none ever was, or the list is not here yet", () => {
    expect(renamedTarget("#general", channels)).toBeUndefined();
    expect(renamedTarget("#pier-dev:3", channels)).toBeUndefined();
    expect(renamedTarget("#random", channels)).toBeUndefined();
    expect(renamedTarget("@dev", channels)).toBeUndefined();
    expect(renamedTarget("T-12", channels)).toBeUndefined();
    expect(renamedTarget("#dev", undefined)).toBeUndefined();
    expect(renamedTarget("#dev", [...channels, { name: "dev" }])).toBeUndefined();
  });

  it("moves the address, keeping what is open beside the channel", () => {
    expect(renamedHash("#/c/dev", channels)).toBe("#/c/pier-dev");
    expect(renamedHash("#/c/dev%3A12", channels)).toBe("#/c/pier-dev%3A12");
    expect(renamedHash("#/c/dev:12", channels)).toBe("#/c/pier-dev%3A12");
    expect(renamedHash("#/c/dev?task=T-4", channels)).toBe("#/c/pier-dev?task=T-4");
    expect(renamedHash("#/c/devs?details=1", channels)).toBe("#/c/pier-dev?details=1");
    expect(renamedHash("#/c/general", channels)).toBeUndefined();
    expect(renamedHash("#/dm/dev", channels)).toBeUndefined();
    expect(renamedHash("#/board", channels)).toBeUndefined();
  });
});
