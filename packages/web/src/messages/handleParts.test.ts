import { describe, expect, it } from "vitest";

import { splitHandles } from "./handleParts.ts";

const known = (handle: string) => ["alice", "bob", "carol"].includes(handle);

describe("splitHandles", () => {
  it("cuts out each known handle", () => {
    expect(splitHandles("Created this Task for @alice", known)).toEqual([
      { kind: "text", text: "Created this Task for " },
      { kind: "handle", handle: "alice" },
    ]);
    expect(splitHandles("@carol → @bob.", known)).toEqual([
      { kind: "handle", handle: "carol" },
      { kind: "text", text: " → " },
      { kind: "handle", handle: "bob" },
      { kind: "text", text: "." },
    ]);
  });

  it("leaves unknown handles, @all and e-mail addresses as text", () => {
    expect(splitHandles("ask @nobody or @all, mail a@alice.dev", known)).toEqual([
      { kind: "text", text: "ask @nobody or @all, mail a@alice.dev" },
    ]);
  });

  it("returns nothing for empty text", () => {
    expect(splitHandles("", known)).toEqual([]);
  });
});
