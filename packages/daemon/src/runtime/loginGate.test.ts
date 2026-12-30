import { setTimeout as sleep } from "node:timers/promises";

import { describe, expect, it } from "vitest";

import { LoginGate, loginGates } from "./loginGate.ts";

describe("the login gate", () => {
  it("is there for each runtime that Pier signs in by a code, and for no other", () => {
    expect([...loginGates().keys()].toSorted()).toEqual(["codex", "grok"]);
  });

  it("lets a switch begin only once the sessions being opened have opened, and opens none until it is over", async () => {
    const gate = new LoginGate();
    let opened!: () => void;
    const opening = gate.open(() => new Promise<string>((resolve) => (opened = () => resolve("one"))));
    const order: string[] = [];
    const switching = gate.switch(async (moved) => {
      order.push("switch");
      moved();
    });
    await sleep(5);
    expect(order).toEqual([]);
    opened();
    expect(await opening).toEqual({ value: "one", generation: 0 });
    await switching;
    expect(order).toEqual(["switch"]);
    expect(await gate.open(async () => "two")).toEqual({ value: "two", generation: 1 });
  });

  it("runs switches one at a time", async () => {
    const gate = new LoginGate();
    const order: string[] = [];
    let first!: () => void;
    const one = gate.switch(() => new Promise<void>((resolve) => (first = () => (order.push("one"), resolve()))));
    const two = gate.switch(async () => {
      order.push("two");
    });
    await sleep(5);
    expect(order).toEqual([]);
    first();
    await Promise.all([one, two]);
    expect(order).toEqual(["one", "two"]);
  });
});
