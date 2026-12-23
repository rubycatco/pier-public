// What the end-to-end tests of an agent's own wakes share: the turns its agent took, and waiting until nothing is at work.

import { messagesOf, runsOf } from "../../packages/server/src/db/testing.ts";
import { wakes } from "../../packages/server/src/db/schema.ts";
import { eventually, type Finished, type Stack } from "./stack.ts";

export interface Turn {
  readonly input: string;
  /** What `pier wake` answered in that turn, when the agent ran it. */
  readonly wake?: Finished;
}

/** The lines Pier wrote in the channel. */
export const eventsOf = async (stack: Stack) =>
  (await messagesOf(stack.database.db, stack.workspace.channelId)).filter((message) => message.kind === "event").map((message) => message.content);
export const wakeRows = (stack: Stack) => stack.database.db.select().from(wakes).orderBy(wakes.wakeNumber);
export const untilTurns = (turns: readonly Turn[], count: number) =>
  eventually(async () => (turns.length >= count ? true : undefined), `turn ${count} of the agent`, 20_000);
const atRest = (stack: Stack) =>
  eventually(async () => {
    const atWork = (await runsOf(stack.database.db)).filter((run) => run.status === "starting" || run.status === "running");
    return atWork.length === 0 ? true : undefined;
  }, "every Run to be at rest");
/** Waits until no Run is at work, lets a few passes look for more to do, and waits again. */
export async function untilQuiet(stack: Stack): Promise<void> {
  await atRest(stack);
  for (let pass = 0; pass < 5; pass += 1) await stack.server.orchestrator.reconcile();
  await atRest(stack);
}
export const wokenBy = (turn: Turn | undefined): string | undefined => turn?.input.split("\n").find((line) => line.startsWith("Woken by: "));
