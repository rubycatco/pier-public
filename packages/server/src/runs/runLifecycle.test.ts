import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import type { Database } from "../db/client.ts";
import { readStates } from "../db/schema.ts";
import { createPgliteDatabase, readStatesOf, seedWorkspace, type Workspace } from "../db/testing.ts";
import { recordFailure } from "./failures.ts";
import { acknowledgeDeliveries, addPending, guideShown, splitPending, type PendingDeliveries } from "./runLifecycle.ts";

describe("what a turn has been given of a conversation, over several deliveries", () => {
  it("is the first delivery when there was none before", () => {
    expect(addPending(undefined, { delivered: 3, read: { from: 0, to: 3 } })).toEqual({ delivered: 3, read: { from: 0, to: 3 } });
  });

  it("joins two stretches shown in full when the second starts where the first ended", () => {
    expect(addPending({ delivered: 3, read: { from: 1, to: 3 } }, { delivered: 5, read: { from: 3, to: 5 } })).toEqual({
      delivered: 5,
      read: { from: 1, to: 5 },
    });
  });

  it("keeps the first stretch when the second leaves a gap after it", () => {
    // [4] was not shown: reading must not skip it.
    expect(addPending({ delivered: 3, read: { from: 0, to: 3 } }, { delivered: 6, read: { from: 4, to: 6 } })).toEqual({
      delivered: 6,
      read: { from: 0, to: 3 },
    });
  });

  it("keeps whichever stretch there is when only one delivery showed everything", () => {
    expect(addPending({ delivered: 3 }, { delivered: 5, read: { from: 3, to: 5 } })).toEqual({ delivered: 5, read: { from: 3, to: 5 } });
    expect(addPending({ delivered: 3, read: { from: 0, to: 3 } }, { delivered: 5 })).toEqual({ delivered: 5, read: { from: 0, to: 3 } });
    expect(addPending({ delivered: 3 }, { delivered: 5 })).toStrictEqual({ delivered: 5 });
  });

  it("never moves back", () => {
    expect(addPending({ delivered: 5, read: { from: 0, to: 5 } }, { delivered: 3, read: { from: 0, to: 3 } })).toEqual({
      delivered: 5,
      read: { from: 0, to: 5 },
    });
  });
});

const guide = (delivery: number, through: number | null) => ({ delivery, doc: through === null ? null : { id: "d", through } });

describe("the guide a turn was shown, over several deliveries (T-1259)", () => {
  it("is the last delivery's, as the daemon shows it, its unbinding too", () => {
    expect(guideShown(addPending({ delivered: 3, guides: [guide(3, 10)] }, { delivered: 5, guides: [guide(5, 12)] }))).toEqual({ id: "d", through: 12 });
    expect(guideShown(addPending({ delivered: 3, guides: [guide(3, 10)] }, { delivered: 5, guides: [guide(5, null)] }))).toBeUndefined();
    expect(guideShown({ delivered: 5 })).toBeUndefined();
  });

  it("is of the deliveries the turn was given, when a later one began a turn of its own", () => {
    const both = addPending({ delivered: 3, guides: [guide(3, 10)] }, { delivered: 5, guides: [guide(5, 12)] });
    const { given, toCome } = splitPending({ c: both }, 3);

    expect(given.c?.guides).toEqual([guide(3, 10)]);
    expect(toCome.c?.guides).toEqual([guide(3, 10), guide(5, 12)]);
  });
});

describe("the messages elsewhere naming the Task a turn was listed, over several deliveries (T-1456)", () => {
  it("are those of every delivery, and of only the deliveries the turn ran when a later one began a turn of its own", () => {
    const both = addPending({ delivered: 3, named: [{ id: "a", delivery: 3 }] }, { delivered: 5, named: [{ id: "b", delivery: 5 }] });
    expect(both.named).toEqual([{ id: "a", delivery: 3 }, { id: "b", delivery: 5 }]);
    const { given, toCome } = splitPending({ c: both }, 3);
    expect(given.c?.named).toEqual([{ id: "a", delivery: 3 }]);
    expect(toCome.c?.named).toEqual(both.named);
    expect(splitPending({ c: both }, 2).given.c).not.toHaveProperty("named");
    expect(addPending({ delivered: 3 }, { delivered: 5 })).not.toHaveProperty("named");
  });
});

describe("an agent's position after a turn", () => {
  let database: Database;
  let workspace: Workspace;
  beforeAll(async () => {
    database = await createPgliteDatabase();
  });
  afterAll(async () => {
    await database.close();
  });
  beforeEach(async () => {
    workspace = await database.db.transaction(seedWorkspace);
  });

  const standingAt = (lastReadSeq: number, lastDeliveredSeq: number) =>
    database.db
      .insert(readStates)
      .values({ actorId: workspace.agentId, targetKind: "conv", targetId: workspace.channelId, lastReadSeq, lastDeliveredSeq });
  const acknowledge = (pending: PendingDeliveries, markRead = true) =>
    database.db.transaction((tx) => acknowledgeDeliveries(tx, workspace.agentId, pending, { markRead }));
  const position = async () => {
    const [state] = await readStatesOf(database.db, workspace.agentId);
    return [state?.lastReadSeq, state?.lastDeliveredSeq];
  };

  it("in a conversation it had no position in: given, and read when shown from the start", async () => {
    await acknowledge({ [workspace.channelId]: { delivered: 4, read: { from: 0, to: 3 } } });
    expect(await position()).toEqual([3, 4]);
  });

  it("in a conversation it had no position in: not read when what it was shown starts later", async () => {
    await acknowledge({ [workspace.channelId]: { delivered: 4, read: { from: 2, to: 4 } } });
    expect(await position()).toEqual([0, 4]);
  });

  it.each([
    ["continues from its read cursor", 2, [5, 5]],
    ["starts before its read cursor", 3, [5, 5]],
    ["leaves a gap after its read cursor", 1, [1, 5]],
  ] as const)("where it had read some: what it was shown %s", async (_case, readBefore, after) => {
    await standingAt(readBefore, 0);
    await acknowledge({ [workspace.channelId]: { delivered: 5, read: { from: 2, to: 5 } } });
    expect(await position()).toEqual(after);
  });

  it("never moves back, in what it has read or in what it was given", async () => {
    await standingAt(9, 7);
    await acknowledge({ [workspace.channelId]: { delivered: 4, read: { from: 0, to: 4 } } });
    expect(await position()).toEqual([9, 7]);
  });

  it("counts nothing as read for a turn that did not end well", async () => {
    await acknowledge({ [workspace.channelId]: { delivered: 4, read: { from: 0, to: 4 } } }, false);
    expect(await position()).toEqual([0, 4]);

    await standingAt(0, 0).onConflictDoNothing();
    await acknowledge({ [workspace.channelId]: { delivered: 6, read: { from: 0, to: 6 } } }, false);
    expect(await position()).toEqual([0, 6]);
  });

  it("counts messages Pier gave up on as given, and not as read", async () => {
    await database.db.transaction((tx) =>
      recordFailure(
        tx,
        {
          id: "5e000000-0000-4000-8000-0000000000b1",
          agentId: workspace.agentId,
          runnerId: workspace.runnerId,
          targetConversationId: workspace.channelId,
          pending: { [workspace.channelId]: { delivered: 3, read: { from: 0, to: 3 } } },
        },
        "it broke",
        { backoffBaseMs: 1_000, backoffMaxMs: 1_000, giveUpAfterFailures: 1, wakeDepthLimit: 4 },
        new Date(),
      ),
    );

    expect(await position()).toEqual([0, 3]);
  });

  it("moves in every conversation the turn was given", async () => {
    const other = await database.db.transaction(seedWorkspace);
    await acknowledge({ [workspace.channelId]: { delivered: 2 }, [other.channelId]: { delivered: 7, read: { from: 0, to: 7 } } });

    const states = await readStatesOf(database.db, workspace.agentId);
    expect(states.map((state) => [state.targetId, state.lastReadSeq, state.lastDeliveredSeq]).toSorted()).toEqual(
      [
        [workspace.channelId, 0, 2],
        [other.channelId, 7, 7],
      ].toSorted(),
    );
  });
});
