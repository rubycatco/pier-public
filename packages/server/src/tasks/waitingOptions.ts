/**
 * Ready answers offered with what a Task waits for (T-107). They belong to one question, so they are kept on
 * the workroom event that asked it, under `waiting_options` in its metadata, and not on the Task: asked again
 * with other options, it is another question, and an answer or a decision names the one it answers.
 */

import { eq } from "drizzle-orm";

import { TASK_DECISIONS, type TaskDecision, type TaskWaitingOn, type TaskWaitingOption } from "@pier/shared/protocol";

import type { DbTx } from "../db/client.ts";
import { messages } from "../db/schema.ts";
import { InvalidRequestError } from "../errors.ts";

export const WAITING_OPTIONS_KEY = "waiting_options";

const isDecision = (value: unknown): value is TaskDecision => (TASK_DECISIONS as readonly unknown[]).includes(value);

/** The options an asking event's metadata holds: none when it holds none, or nothing that reads as such. */
export function waitingOptionsOf(metadata: Readonly<Record<string, unknown>> | null | undefined): TaskWaitingOption[] {
  const held = metadata?.[WAITING_OPTIONS_KEY];
  if (!Array.isArray(held)) return [];
  const options: TaskWaitingOption[] = [];
  for (const each of held as unknown[]) {
    if (typeof each !== "object" || each === null) continue;
    const { text, decision } = each as { text?: unknown; decision?: unknown };
    if (typeof text !== "string" || text === "") continue;
    options.push(isDecision(decision) ? { text, decision } : { text });
  }
  return options;
}

/** The options offered with what the Task waits for now, read from the event that asked it. */
export async function currentWaitingOptions(tx: DbTx, waitingEventId: string | null): Promise<TaskWaitingOption[]> {
  if (waitingEventId === null) return [];
  const [event] = await tx.select({ metadata: messages.metadata }).from(messages).where(eq(messages.id, waitingEventId));
  return waitingOptionsOf(event?.metadata);
}

/**
 * Refuses options that do not fit what the Task waits for: an answer takes any few, none deciding anything;
 * an approval at most one that approves and one that declines; something outside Pier none.
 */
export function checkWaitingOptions(waitingOn: TaskWaitingOn | null, options: readonly TaskWaitingOption[]): void {
  if (options.length === 0) return;
  if (waitingOn === "answer") {
    if (options.some((option) => option.decision !== undefined)) {
      throw new InvalidRequestError("An option to an answer decides nothing: its text is the answer. Ask for an approval to offer approving or declining.");
    }
    return;
  }
  if (waitingOn === "approval") {
    for (const decision of TASK_DECISIONS) {
      if (options.filter((option) => option.decision === decision).length > 1) {
        throw new InvalidRequestError(`An approval offers one option that is ${decision} at most.`);
      }
    }
    if (options.some((option) => option.decision === undefined)) {
      throw new InvalidRequestError("Each option to an approval says whether it approves or declines (decision). To offer other answers, ask for an answer.");
    }
    return;
  }
  throw new InvalidRequestError("Options are offered with an answer or an approval, not while waiting for something outside Pier.");
}

export const sameWaitingOptions = (a: readonly TaskWaitingOption[], b: readonly TaskWaitingOption[]): boolean =>
  a.length === b.length && a.every((option, index) => option.text === b[index]?.text && option.decision === b[index]?.decision);
