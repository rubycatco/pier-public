import { describe, expect, it } from "vitest";

import { TurnAccounts } from "./turnAccounts.ts";

describe("the deliveries a turn's end settles", () => {
  it("are the one that began the turn and those handed into it, once nothing is unsure", () => {
    const accounts = new TurnAccounts();
    accounts.took(7, "seven", "new_turn");
    accounts.began();
    accounts.took(8, "eight", "running_turn");
    accounts.ended(undefined);
    expect(accounts.through).toBe(7);
    expect(accounts.unsure).toBe(true);

    accounts.resolveUnsure("settled");
    expect(accounts.through).toBe(8);
    expect(accounts.waiting).toBe(false);
  });

  it("leave one handed into the turn for the next when the runtime went on, which that turn's end settles", () => {
    const accounts = new TurnAccounts();
    accounts.took(7, "seven", "new_turn");
    accounts.began();
    accounts.took(8, "eight", "running_turn");
    accounts.ended(undefined);
    accounts.resolveUnsure("next");
    expect(accounts.through).toBe(7);
    expect(accounts.waiting).toBe(true);

    accounts.began();
    accounts.ended(undefined);
    expect(accounts.through).toBe(8);
  });

  it("include what the runtime says the turn ran, and need nothing resolved then", () => {
    const accounts = new TurnAccounts();
    accounts.took(7, "seven", "new_turn");
    accounts.began();
    accounts.took(8, "eight", "running_turn");
    accounts.ended(["seven", "eight"]);

    expect(accounts.through).toBe(8);
    expect(accounts.unsure).toBe(false);
  });

  it("never include one in the runtime's queue, whatever becomes of what is unsure, until a turn after it ends", () => {
    const accounts = new TurnAccounts();
    accounts.took(7, "seven", "new_turn");
    accounts.began();
    accounts.took(8, "eight", "queued");
    accounts.took(9, "nine", "running_turn");
    accounts.ended(undefined);
    accounts.resolveUnsure("settled");
    // 9 ran, but 8 before it did not: one number cannot say so.
    expect(accounts.through).toBe(7);

    accounts.began();
    accounts.ended(undefined);
    expect(accounts.through).toBe(9);
  });

  it("include one in the runtime's queue that the runtime says the turn ran", () => {
    const accounts = new TurnAccounts();
    accounts.took(7, "seven", "new_turn");
    accounts.began();
    accounts.took(8, "eight", "queued");
    accounts.ended(["seven", "eight"]);

    expect(accounts.through).toBe(8);
  });

  it("do not count deliveries without a number, nor one taken again", () => {
    const accounts = new TurnAccounts();
    accounts.took(0, "notice", "running_turn");
    expect(accounts.waiting).toBe(false);
    accounts.took(7, "seven", "new_turn");
    accounts.took(7, "seven again", "queued");
    accounts.began();
    accounts.ended(undefined);

    expect(accounts.through).toBe(7);
    expect(accounts.waiting).toBe(false);
  });

  it("never count what a closed session took and did not run, whatever turns come after", () => {
    const accounts = new TurnAccounts();
    accounts.took(7, "seven", "new_turn");
    accounts.began();
    accounts.took(8, "eight", "queued");
    accounts.ended(undefined);
    accounts.dropped();
    accounts.took(9, "nine", "new_turn");
    accounts.began();
    accounts.ended(["nine"]);

    expect(accounts.through).toBe(7);
    expect(accounts.waiting).toBe(true);
  });
});
