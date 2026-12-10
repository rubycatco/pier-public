/**
 * An agent's own wake at a later time (`pier wake --in`), end to end: the built
 * `pier` command run by the agent through the daemon's proxy, the server's pass
 * that finds the wake due, and the Run it wakes. Time is real, so wakes are set
 * a second ahead.
 */

import { setTimeout as sleep } from "node:timers/promises";

import { afterEach, describe, expect, it } from "vitest";

import { messagesOf, runsOf } from "../../packages/server/src/db/testing.ts";
import { wakes } from "../../packages/server/src/db/schema.ts";
import { eventually, startStack, type Finished, type Stack } from "./stack.ts";

let stack: Stack;
afterEach(async () => {
  await stack.close();
});

interface Turn {
  readonly input: string;
  /** What `pier wake --in` answered in that turn, when the agent ran it. */
  readonly wake?: Finished;
}

const eventsOf = async (conversationId = stack.workspace.channelId) =>
  (await messagesOf(stack.database.db, conversationId)).filter((message) => message.kind === "event").map((message) => message.content);
const wakeRows = () => stack.database.db.select().from(wakes).orderBy(wakes.wakeNumber);
const untilTurns = (turns: readonly Turn[], count: number) =>
  eventually(async () => (turns.length >= count ? true : undefined), `turn ${count} of the agent`, 20_000);
const atRest = () =>
  eventually(async () => {
    const atWork = (await runsOf(stack.database.db)).filter((run) => run.status === "starting" || run.status === "running");
    return atWork.length === 0 ? true : undefined;
  }, "every Run to be at rest");
/** Waits until no Run is at work, lets a few passes look for more to do, and waits again. */
async function untilQuiet(): Promise<void> {
  await atRest();
  for (let pass = 0; pass < 5; pass += 1) await stack.server.orchestrator.reconcile();
  await atRest();
}
const wokenBy = (turn: Turn | undefined): string | undefined => turn?.input.split("\n").find((line) => line.startsWith("Woken by: "));

describe("an agent that sets a wake for itself every time it is woken", () => {
  it("comes back four times after a person's message, is then refused, and starts over when a person speaks", async () => {
    const turns: Turn[] = [];
    stack = await startStack({
      agent: async (agent) => {
        const wake = await agent.pier("wake", "--in", "1s", "look at the build again");
        turns.push({ input: agent.turn.input, wake });
      },
    });
    const { workspace, channel } = stack;
    const me = `@${workspace.agent.handle}`;
    const heard = await stack.listen(workspace.owner.token);

    await stack.asOwner("send", channel, `${me} keep an eye on the build`);
    await untilTurns(turns, 5);
    await untilQuiet();
    // Nothing is left that could wake it: however long one waits, there is no sixth turn.
    await sleep(1_500);
    await untilQuiet();

    expect(turns).toHaveLength(5);
    expect(turns.map((turn) => turn.wake?.code)).toEqual([0, 0, 0, 0, 1]);
    expect(turns.map(wokenBy)).toEqual([
      "Woken by: a mention. Hops since a person's message: 0 of 4.",
      "Woken by: your own pier wake. Hops since a person's message: 1 of 4.",
      "Woken by: your own pier wake. Hops since a person's message: 2 of 4.",
      "Woken by: your own pier wake. Hops since a person's message: 3 of 4. What you say now wakes no agent; " +
        "changes to Tasks (giving one, asking with --for, answering, reopening) still wake whoever they are for until hop 16: yours now are hop 4.",
      "Woken by: your own pier wake. Hops since a person's message: 4 of 4. What you say now wakes no agent, and pier wake is refused; " +
        "changes to Tasks (giving one, asking with --for, answering, reopening) still wake whoever they are for until hop 16: yours now are hop 5.",
    ]);
    // Each time it is given its reason back, in the line its wake left.
    for (const [index, turn] of turns.slice(1).entries()) {
      expect(turn.input).toMatch(new RegExp(String.raw`  │ is back, as it said at \S+ \S+ UTC \(wake ${index + 1}\): look at the build again`));
    }
    expect(turns[0]?.wake?.stdout).toMatch(/^Set wake 1: you are woken in #\S+ at \S+ \S+ UTC, in 1 s, and given your reason back\./);
    expect(turns[4]?.wake?.stderr).toContain(
      "No wake was set. This Run is hop 4 since a person's message, and after hop 4 an agent does not wake itself again.",
    );

    const rows = await wakeRows();
    expect(rows.map((row) => [row.wakeNumber, row.wakeDepth, row.firedAt !== null, row.canceledAt])).toEqual([
      [1, 1, true, null],
      [2, 2, true, null],
      [3, 3, true, null],
      [4, 4, true, null],
    ]);
    // The people in the channel can read what it planned and that it came back: two lines for each wake.
    const events = await eventsOf();
    expect(events.filter((content) => content.startsWith("will come back here at "))).toHaveLength(4);
    expect(events.filter((content) => content.startsWith("is back, as it said at "))).toHaveLength(4);
    expect(events).toHaveLength(8);
    // A page open on the channel hears of each line, those of the wakes that came due included: the strip of
    // returns still to come is fetched again on each.
    expect(heard.filter((frame) => frame.type === "conv:updated" && frame.conversation_id === workspace.channelId)).toHaveLength(9);
    expect(await runsOf(stack.database.db)).toMatchObject([{ status: "idle", wakeDepth: 4 }]);

    // A person's message starts the count over.
    await stack.asOwner("send", channel, `${me} once more`);
    await untilTurns(turns, 6);
    expect(wokenBy(turns[5])).toBe("Woken by: a mention. Hops since a person's message: 0 of 4.");
    expect(turns[5]?.wake?.code).toBe(0);
    await untilTurns(turns, 10);
    await untilQuiet();
    expect(turns.slice(5).map((turn) => turn.wake?.code)).toEqual([0, 0, 0, 0, 1]);
  }, 60_000);
});

describe("a wake that a person calls off", () => {
  it("is listed until then, leaves a line, and does not wake the agent", async () => {
    const turns: Turn[] = [];
    stack = await startStack({
      agent: async (agent) => {
        turns.push({ input: agent.turn.input, wake: await agent.pier("wake", "--in", "8s", "ask how it went") });
      },
    });
    const { workspace, channel } = stack;

    await stack.asOwner("send", channel, `@${workspace.agent.handle} come back to this later`);
    await untilTurns(turns, 1);
    const setAt = Date.now();
    const listed = await stack.asOwner("wake", "list", channel);
    const calledOff = await stack.asOwner("wake", "cancel", "1");
    const again = await stack.asOwner("wake", "cancel", "1");
    // Past the time it was set for.
    await sleep(Math.max(0, setAt + 9_000 - Date.now()));
    await untilQuiet();

    expect(listed.stdout).toMatch(new RegExp(String.raw`^1  @${workspace.agent.handle} in ${channel} at \S+ \S+ UTC, in \d s\n  │ ask how it went\n$`));
    expect([calledOff.code, calledOff.stdout]).toEqual([0, expect.stringMatching(new RegExp(`^Called off wake 1: @${workspace.agent.handle} is not woken in ${channel} at `))]);
    expect([again.code, again.stderr]).toEqual([1, expect.stringContaining("Wake 1 was called off already.")]);
    expect((await stack.asOwner("wake", "list")).stdout).toBe("No wakes are set.\n");
    expect(turns).toHaveLength(1);
    const events = await eventsOf();
    expect(events).toHaveLength(2);
    expect(events[1]).toMatch(new RegExp(String.raw`^called off @${workspace.agent.handle}'s return at \S+ \S+ UTC \(wake 1\)$`));
    expect(await wakeRows()).toMatchObject([{ firedAt: null, canceledBy: workspace.owner.id }]);
  }, 30_000);
});

describe("an agent that sets a wake to come back by a rule", () => {
  it("is told the rule and the first time, comes back when it is due, and keeps the wake for the next time", async () => {
    const turns: Turn[] = [];
    let refused: Finished | undefined;
    stack = await startStack({
      agent: async (agent) => {
        if (turns.length === 0) refused = await agent.pier("wake", "--every", "daily@08:30", "post the list");
        if (turns.length > 0) turns.push({ input: agent.turn.input });
        else turns.push({ input: agent.turn.input, wake: await agent.pier("wake", "--every", "mon,fri@08:30", "post the list") });
      },
    });
    const { workspace, channel } = stack;

    await stack.asOwner("send", channel, `@${workspace.agent.handle} post the list every Monday and Friday`);
    await untilTurns(turns, 1);
    const listed = await stack.asOwner("wake", "list");
    // Its time has come: as if the clock had reached it.
    await stack.database.db.update(wakes).set({ dueAt: new Date(Date.now() - 1_000) });
    await stack.server.orchestrator.reconcile();
    await untilTurns(turns, 2);
    await untilQuiet();

    expect([refused?.code, refused?.stderr]).toEqual([2, expect.stringContaining('"daily" is not a day')]);
    expect(turns[0]?.wake?.stdout).toMatch(
      /^Set wake 1: you are woken in \S+ every Mon, Fri at 08:30 UTC, first at \S+ 08:30 UTC, and given your reason back each time, until it is called off\.\n/,
    );
    expect(listed.stdout).toMatch(new RegExp(String.raw`^1  @${workspace.agent.handle} in ${channel} at \S+ 08:30 UTC, in .+, then every Mon, Fri at 08:30 UTC\n  │ post the list\n$`));
    expect(turns[1]?.input).toContain("is back, as it comes every Mon, Fri at 08:30 UTC (wake 1): post the list");
    expect(wokenBy(turns[1])).toBe("Woken by: your own pier wake. Hops since a person's message: 1 of 4.");
    const [row] = await wakeRows();
    expect(row).toMatchObject({ every: "mon,fri@08:30", firedAt: null, canceledAt: null });
    expect(row?.dueAt.getTime()).toBeGreaterThan(Date.now());
    expect([1, 5]).toContain(row?.dueAt.getUTCDay());
  }, 30_000);
});

describe("a wake that comes due while the server is down", () => {
  it("wakes the agent once when the server is back", async () => {
    const turns: Turn[] = [];
    stack = await startStack({
      agent: async (agent) => {
        // Only the first turn plans to come back.
        const wake = turns.length === 0 ? await agent.pier("wake", "--in", "3s", "see whether it is back") : undefined;
        turns.push(wake === undefined ? { input: agent.turn.input } : { input: agent.turn.input, wake });
      },
    });
    const { workspace, channel } = stack;

    await stack.asOwner("send", channel, `@${workspace.agent.handle} look again in a moment`);
    await untilTurns(turns, 1);
    await untilQuiet();
    await stack.restartServer(async () => {
      // Its time comes while no server is there to notice.
      expect(await wakeRows()).toMatchObject([{ firedAt: null, canceledAt: null }]);
      await sleep(3_500);
    });
    await untilTurns(turns, 2);
    await untilQuiet();
    await sleep(500);
    await untilQuiet();

    expect(turns).toHaveLength(2);
    expect(wokenBy(turns[1])).toBe("Woken by: your own pier wake. Hops since a person's message: 1 of 4.");
    expect((await eventsOf()).filter((content) => content.startsWith("is back, as it said at "))).toHaveLength(1);
    expect(await wakeRows()).toMatchObject([{ wakeNumber: 1, firedAt: expect.any(Date), canceledAt: null }]);
  }, 30_000);
});
