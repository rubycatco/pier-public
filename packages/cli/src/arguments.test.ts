import { describe, expect, it } from "vitest";

import { UsageError } from "./api.ts";
import { atMost, conversationTarget, noArguments } from "./arguments.ts";

describe("conversationTarget", () => {
  it("takes channels, threads, direct conversations, Tasks, Docs and ids as they are, and a bare name as a channel", () => {
    const id = "0b9c1d6e-2f3a-4b5c-8d7e-9f0a1b2c3d4e";
    for (const target of ["#dev", "#dev:12", "@keel", "@keel:12", "T-5", "t-5", "D-12", "d-12", id, `${id}:12`]) {
      expect(conversationTarget(target)).toBe(target);
    }
    expect(conversationTarget("dev")).toBe("#dev");
    // Only a real reference is one: these are channel names.
    expect(conversationTarget("T-0")).toBe("#T-0");
    expect(conversationTarget("D-12x")).toBe("#D-12x");
  });
});

describe("refusing arguments a command would not use", () => {
  it("refuses any argument to a command that takes none, and lets none pass", () => {
    expect(() => noArguments("pier actors", [])).not.toThrow();
    expect(() => noArguments("pier actors", ["--all"])).toThrow(new UsageError('pier actors takes no arguments, not "--all".'));
  });

  it("refuses more positional arguments than a command uses", () => {
    expect(() => atMost(1, ["T-1"], "Name one Task.")).not.toThrow();
    expect(() => atMost(1, ["T-1", "now"], "Name one Task.")).toThrow(new UsageError('Too many arguments: "T-1 now". Name one Task.'));
  });
});
