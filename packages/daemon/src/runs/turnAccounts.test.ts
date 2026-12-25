import { describe, expect, it } from "vitest";

import { placeHandOverStep, TurnAccounts } from "./turnAccounts.ts";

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

  it("hold `through` before an unsettled smaller number even when a larger one arrived and settled first (D-238 §5.1)", () => {
    const accounts = new TurnAccounts();
    accounts.took(1, "one", "new_turn");
    accounts.began(["one"]);
    accounts.took(3, "three", "running_turn");
    accounts.took(2, "two", "queued");
    accounts.ended(["one", "three"], true);
    expect(accounts.through).toBe(1);

    accounts.began(["two"]);
    accounts.ended(undefined, true);
    expect(accounts.through).toBe(3);
    expect(accounts.waiting).toBe(false);
  });

  it("never let a later turn jump past a refused or failed delivery (T-1219)", () => {
    const refused = new TurnAccounts();
    refused.took(1, "one", "new_turn");
    refused.began(["one"]);
    refused.ended(undefined, true);
    refused.lost(2);
    refused.took(3, "three", "new_turn");
    refused.began(["three"]);
    refused.ended(undefined, true);
    expect(refused.through).toBe(1);

    const failedTurn = new TurnAccounts();
    const given: string[] = [];
    failedTurn.took(1, "one", "new_turn");
    failedTurn.began(["one"]);
    failedTurn.ended(undefined, true);
    failedTurn.took(2, "two", "queued", { onGiven: () => given.push("two") });
    failedTurn.began(["two"]);
    expect(given).toEqual(["two"]);
    failedTurn.ended(undefined, false);
    failedTurn.took(3, "three", "new_turn");
    failedTurn.began(["three"]);
    failedTurn.ended(undefined, true);
    expect(failedTurn.through).toBe(1);
  });

  it("claim queued deliveries one turn at a time unless runtime evidence merges them, and ignore unrelated prompts (T-1219)", () => {
    const stepByStep = new TurnAccounts();
    const given: number[] = [];
    stepByStep.took(1, "one", "new_turn");
    stepByStep.began(["one"]);
    stepByStep.took(2, "two", "queued", { onGiven: () => given.push(2) });
    stepByStep.took(3, "three", "queued", { onGiven: () => given.push(3) });
    stepByStep.ended(undefined, true);
    expect(stepByStep.through).toBe(1);
    expect(given).toEqual([]);

    // An unrelated prompt claims only its own inputId, leaving 2 and 3 waiting in the queue.
    stepByStep.took(0, "notice", "new_turn");
    stepByStep.began(["notice"]);
    stepByStep.ended(undefined, true);
    expect(stepByStep.through).toBe(1);
    expect(given).toEqual([]);

    // Without inputIds, the next runtime turn takes only 2; 3 stays `next` (not `unsure`).
    stepByStep.began();
    expect(given).toEqual([2]);
    expect(stepByStep.unsure).toBe(false);
    stepByStep.ended(undefined, true);
    expect(stepByStep.through).toBe(2);
    expect(given).toEqual([2]);

    stepByStep.began();
    expect(given).toEqual([2, 3]);
    stepByStep.ended(undefined, false);
    expect(stepByStep.through).toBe(2);

    // Explicit runtime evidence merges multiple queued entries into one turn.
    const merged = new TurnAccounts();
    const mergedGiven: number[] = [];
    merged.took(1, "one", "new_turn");
    merged.began(["one"]);
    merged.took(2, "two", "queued", { adapterQueued: true, onGiven: () => mergedGiven.push(2) });
    merged.took(3, "three", "queued", { adapterQueued: true, onGiven: () => mergedGiven.push(3) });
    merged.ended(undefined, true);
    // Adapter-queued entries wait for their carried dispatch rather than a spontaneous `began()`.
    merged.began();
    expect(mergedGiven).toEqual([]);
    merged.ended(["two", "three"], true);
    expect(mergedGiven).toEqual([2, 3]);
    expect(merged.through).toBe(3);
  });

  it("drop a refused queued input without firing its `onGiven` or letting later turns settle past it (T-1219)", () => {
    const accounts = new TurnAccounts();
    const given: number[] = [];
    accounts.took(1, "one", "new_turn", { onGiven: () => given.push(1) });
    accounts.began(["one"]);
    accounts.took(2, "two", "queued", { adapterQueued: true, onGiven: () => given.push(2) });
    accounts.ended(undefined, true);

    expect(accounts.dropInput("two")).toEqual({ seq: 2, wasTurn: false, anyTurnLeft: false });
    expect(accounts.dropInput("two")).toBeUndefined();
    accounts.took(3, "three", "new_turn", { onGiven: () => given.push(3) });
    accounts.began(["three"]);
    accounts.ended(undefined, true);

    expect(given).toEqual([1, 3]);
    expect(accounts.through).toBe(1);
  });

  it("places an accepted hand-over step before its buffered `dropped` report and keeps deferred steers separate from later queued items (T-1219)", () => {
    const open = { id: "s1" };
    const completed = { kind: "completed" as const };
    const queued = { kind: "took" as const, open, seq: 2, inputId: "two", landed: "queued" as const, adapterQueued: true };
    const droppedSteps = placeHandOverStep(
      [
        { kind: "ended", open, outcome: completed, endedAt: 5 },
        { kind: "dropped", open, outcome: { kind: "failed", failure: "runtime_refused", reason: "refused" }, endedAt: 10, inputId: "two" },
      ],
      { toIdleSession: false, stillRunning: false },
      queued,
    );
    expect(droppedSteps.map((step) => step.kind)).toEqual(["ended", "took", "dropped"]);

    const newTurn = { kind: "took" as const, open, seq: 3, inputId: "three", landed: "new_turn" as const, adapterQueued: false };
    const exitedAfterTwoEnds = placeHandOverStep(
      [
        { kind: "ended", open, outcome: { kind: "failed", failure: "quota", reason: "limit" }, endedAt: 5 },
        { kind: "ended", open, outcome: completed, endedAt: 8 },
        { kind: "exited", open },
      ],
      { toIdleSession: false, stillRunning: false },
      newTurn,
    );
    expect(exitedAfterTwoEnds.map((step) => step.kind)).toEqual(["ended", "took", "ended", "exited"]);

    // When a deferred steer (`queued: false`) precedes a later `queued: true` entry, a parameterless self-turn runs only the steer.
    const accounts = new TurnAccounts();
    const given: number[] = [];
    accounts.took(1, "one", "new_turn", { onGiven: () => given.push(1) });
    accounts.began(["one"]);
    accounts.took(2, "two", "running_turn", { onGiven: () => given.push(2) });
    accounts.ended(undefined, true);
    accounts.resolveUnsure("next");
    accounts.took(3, "three", "queued", { onGiven: () => given.push(3) });

    accounts.began();
    expect(given).toEqual([1, 2]);
    accounts.ended(undefined, true);
    expect(accounts.through).toBe(2);
    expect(given).toEqual([1, 2]);
  });
});

describe("a steer (T-1462)", () => {
  it("is kept though unnumbered, named once by the end that settles it, and never holds up `through`", () => {
    const accounts = new TurnAccounts();
    accounts.took(7, "seven", "new_turn");
    accounts.began();
    accounts.took(0, "s", "running_turn", { steerId: "s" });
    expect(accounts.holdingDelivery).toBe(true);
    accounts.ended(["seven", "s"]);

    expect(accounts.takeSteers()).toEqual({ steered: ["s"], steering: [] });
    expect(accounts.takeSteers()).toEqual({ steered: [], steering: [] });
    expect(accounts.through).toBe(7);
    expect(accounts.inSession).toBe(false);
  });

  it("is unsure like a delivery handed into the turn, and left for the next turn when the runtime went on", () => {
    const accounts = new TurnAccounts();
    accounts.took(7, "seven", "new_turn");
    accounts.began();
    accounts.took(0, "s", "running_turn", { steerId: "s" });
    accounts.ended(undefined);
    expect(accounts.unsure).toBe(true);
    accounts.resolveUnsure("next");
    expect(accounts.takeSteers()).toEqual({ steered: [], steering: ["s"] });
    expect(accounts.through).toBe(7);

    accounts.began();
    accounts.ended(undefined);
    expect(accounts.takeSteers()).toEqual({ steered: ["s"], steering: [] });
  });

  it("is named neither settled nor still to run once it is gone with a failed turn or a closed session", () => {
    const failed = new TurnAccounts();
    failed.took(7, "seven", "new_turn");
    failed.began();
    failed.took(0, "s", "running_turn", { steerId: "s" });
    failed.ended(["seven", "s"], false);
    expect(failed.takeSteers()).toEqual({ steered: [], steering: [] });

    const closed = new TurnAccounts();
    closed.took(0, "s", "running_turn", { steerId: "s" });
    closed.dropped();
    expect(closed.takeSteers()).toEqual({ steered: [], steering: [] });
    expect(closed.holdingDelivery).toBe(false);
  });
});

/** A turn begun by delivery 3, with these handed into it, all still unread. */
const handed = (...seqs: readonly number[]) => {
  const accounts = new TurnAccounts();
  const given: number[] = [];
  accounts.took(3, "3", "new_turn", { awaitsRead: true, onGiven: () => given.push(3) });
  accounts.began(["3"]);
  for (const seq of seqs) accounts.took(seq, `${seq}`, "running_turn", { awaitsRead: true, onGiven: () => given.push(seq) });
  return { accounts, given };
};

describe("a delivery handed into the running turn of a runtime that says when it has read it (T-1800)", () => {
  it("counts as given once it is read, once only, and stays where it was among the turns", () => {
    const { accounts, given } = handed(4);
    expect(given).toEqual([3]);
    accounts.read("4");
    accounts.read("4");
    expect(given).toEqual([3, 4]);

    // Read, and yet not known to be this turn's: an end that names only 3 settles only 3.
    accounts.ended(["3"]);
    expect(accounts.through).toBe(3);
    expect(accounts.unsure).toBe(true);
    accounts.resolveUnsure("settled");
    expect(accounts.through).toBe(4);
    expect(given).toEqual([3, 4]);
  });

  it("is not given by a turn that takes it over, only by being named or by that turn ending well", () => {
    const { accounts, given } = handed(4, 5);
    accounts.ended(["3"]);
    accounts.resolveUnsure("next");
    accounts.began();
    // Stopped here, 4 and 5 are both still owed.
    expect(given).toEqual([3]);
    accounts.began(["4"]);
    // Stopped here, 5 is.
    expect(given).toEqual([3, 4]);

    accounts.ended(undefined);
    expect(accounts.through).toBe(5);
    expect(given).toEqual([3, 4, 5]);
  });

  it("is not given either by a turn whose beginning names another one alone", () => {
    const { accounts, given } = handed(4, 5);
    accounts.ended(["3"]);
    accounts.resolveUnsure("next");
    accounts.began(["4"]);
    expect(given).toEqual([3, 4]);
    accounts.read("5");
    expect(given).toEqual([3, 4, 5]);
  });

  it("is given once by the end that settles it, when the runtime never said so", () => {
    const { accounts, given } = handed(4);
    accounts.ended(undefined);
    expect(given).toEqual([3]);
    accounts.resolveUnsure("settled");
    accounts.read("4");
    expect(given).toEqual([3, 4]);
  });

  it("is never given once its turn failed, or its session closed, before it was read", () => {
    const failed = handed(4);
    failed.accounts.ended(["3", "4"], false);
    failed.accounts.read("4");
    expect(failed.given).toEqual([3]);

    const closed = handed(4);
    closed.accounts.dropped();
    closed.accounts.read("4");
    expect(closed.given).toEqual([3]);
  });

  it("differs from the rest: at once without a number or without the runtime's word, and queued input waits for its turn", () => {
    const { accounts, given } = handed();
    accounts.took(0, "notice", "running_turn", { awaitsRead: true, onGiven: () => given.push(0) });
    accounts.took(4, "4", "running_turn", { onGiven: () => given.push(4) });
    expect(given).toEqual([3, 0, 4]);

    accounts.took(5, "5", "queued", { awaitsRead: true, onGiven: () => given.push(5) });
    accounts.read("5");
    expect(given).toEqual([3, 0, 4]);
    accounts.ended(["3", "4"]);
    accounts.began();
    expect(given).toEqual([3, 0, 4, 5]);
  });
});
