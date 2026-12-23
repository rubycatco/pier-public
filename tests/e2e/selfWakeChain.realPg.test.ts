/**
 * An agent that sets a wake for itself every time it is woken, end to end and in real time, as in
 * selfWake.realPg.test.ts. In a file of its own: with the others it decided how long `pnpm test:pg` takes (T-1603).
 */

import { setTimeout as sleep } from "node:timers/promises";

import { afterEach, describe, expect, it } from "vitest";

import { runsOf } from "../../packages/server/src/db/testing.ts";
import { eventsOf, type Turn, untilQuiet, untilTurns, wakeRows, wokenBy } from "./selfWakes.ts";
import { startStack, type Stack } from "./stack.ts";

let stack: Stack;
afterEach(async () => {
  await stack.close();
});

describe("an agent that sets a wake for itself every time it is woken", () => {
  it("comes back fifteen times after a person's message, past the limit for chat, is then refused, and starts over when a person speaks", async () => {
    const turns: Turn[] = [];
    let keepComing = true;
    stack = await startStack({
      agent: async (agent) => {
        const wake = keepComing ? await agent.pier("wake", "--in", "1s", "look at the build again") : undefined;
        turns.push({ input: agent.turn.input, ...(wake === undefined ? {} : { wake }) });
      },
    });
    const { workspace, channel } = stack;
    const me = `@${workspace.agent.handle}`;
    const heard = await stack.listen(workspace.owner.token);

    await stack.asOwner("send", channel, `${me} keep an eye on the build`);
    for (const count of [6, 11, 16]) await untilTurns(turns, count);
    await untilQuiet(stack);
    // Nothing is left that could wake it: however long one waits, there is no seventeenth turn.
    await sleep(1_500);
    await untilQuiet(stack);

    expect(turns).toHaveLength(16);
    expect(turns.map((turn) => turn.wake?.code)).toEqual([...Array.from({ length: 15 }, () => 0), 1]);
    const tasksAndWakeStill = "changes to Tasks (giving one, asking with --for, answering, reopening) and pier wake still wake whoever they are for until hop 16";
    expect([...turns.slice(0, 6), ...turns.slice(14)].map(wokenBy)).toEqual([
      "Woken by: a mention. Hops since a person's message: 0 of 4.",
      "Woken by: your own pier wake. Hops since a person's message: 1 of 4.",
      "Woken by: your own pier wake. Hops since a person's message: 2 of 4.",
      `Woken by: your own pier wake. Hops since a person's message: 3 of 4. What you say now wakes no agent; ${tasksAndWakeStill}: yours now are hop 4.`,
      // Past the limit for chat it still comes back, as it would to a change to its Task.
      `Woken by: your own pier wake. Hops since a person's message: 4 of 4. What you say now wakes no agent; ${tasksAndWakeStill}: yours now are hop 5.`,
      `Woken by: your own pier wake. Hops since a person's message: 5 of 4. What you say now wakes no agent; ${tasksAndWakeStill}: yours now are hop 6.`,
      `Woken by: your own pier wake. Hops since a person's message: 14 of 4. What you say now wakes no agent; ${tasksAndWakeStill}: yours now are hop 15.`,
      "Woken by: your own pier wake. Hops since a person's message: 15 of 4, and of 16 for changes to Tasks. " +
        "What you send or do now wakes no agent, and pier wake and pier bg --wake are refused.",
    ]);
    // Each time it is given its reason back, in the line its wake left.
    for (const [index, turn] of turns.slice(1).entries()) {
      expect(turn.input).toMatch(new RegExp(String.raw`  │ is back, as it said at \S+ \S+ UTC \(wake ${index + 1}\): look at the build again`));
    }
    expect(turns[0]?.wake?.stdout).toMatch(/^Set wake 1: you are woken in #\S+ at \S+ \S+ UTC, in 1 s, and given your reason back\./);
    expect(turns[15]?.wake?.stderr).toContain(
      "No wake was set. This Run is hop 15 since a person's message, and from hop 16 on nothing agents do wakes an agent, its own wake included.",
    );

    const rows = await wakeRows(stack);
    expect(rows.map((row) => [row.wakeNumber, row.wakeDepth, row.firedAt !== null, row.canceledAt])).toEqual(
      Array.from({ length: 15 }, (_, index) => [index + 1, index + 1, true, null]),
    );
    // The people in the channel can read what it planned and that it came back: two lines for each wake.
    const events = await eventsOf(stack);
    expect(events.filter((content) => content.startsWith("will come back here at "))).toHaveLength(15);
    expect(events.filter((content) => content.startsWith("is back, as it said at "))).toHaveLength(15);
    expect(events).toHaveLength(30);
    // A page open on the channel hears of each line, those of the wakes that came due included: the strip of
    // returns still to come is fetched again on each.
    expect(heard.filter((frame) => frame.type === "conv:updated" && frame.conversation_id === workspace.channelId)).toHaveLength(31);
    expect(await runsOf(stack.database.db)).toMatchObject([{ status: "idle", wakeDepth: 15 }]);

    // A person's message starts the count over: the wake set then comes back at hop 1.
    await stack.asOwner("send", channel, `${me} once more`);
    await untilTurns(turns, 17);
    keepComing = false;
    expect(wokenBy(turns[16])).toBe("Woken by: a mention. Hops since a person's message: 0 of 4.");
    expect(turns[16]?.wake?.code).toBe(0);
    await untilTurns(turns, 18);
    await untilQuiet(stack);
    expect(turns).toHaveLength(18);
    expect(wokenBy(turns[17])).toBe("Woken by: your own pier wake. Hops since a person's message: 1 of 4.");
  }, 90_000);
});
