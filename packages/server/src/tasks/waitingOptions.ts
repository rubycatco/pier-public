/**
 * Ready answers offered with what a Task waits for (T-107), and several questions asked at once (T-473). They
 * belong to one request, so they are kept on the workroom event that asked it, under `waiting_options` or
 * `waiting_questions` in its metadata, and not on the Task: asked again with other options or questions, it is
 * another request, and an answer or a decision names the one it answers. `TaskDto.waiting_options` and
 * `TaskDto.waiting_questions` are joined through the Task's `waiting_event_id` (docs/DESIGN.md §8, item 2).
 *
 * `pier task block` offers them, and the web page shows each as a button; "Other…" always lets the person write their
 * own, and answers are not restricted to the options. With `--on answer`, `--option <text>` (repeatable): tapping one
 * answers with its exact text, and an option may carry a `detail` line. With `--on approval`, `--approve-option` /
 * `--decline-option`: tapping one approves or declines with the option's text as the note, and "Other…" opens a note
 * field before the person explicitly approves or declines.
 *
 * Several questions: with `--on answer`, `--question` (1–4 questions, each with 2–6 options, `--multi` to allow
 * several choices) instead of `--option`, with no new wait type, table or column. Changing any question, option,
 * detail or `multi` makes a new question event, so an answer to the old card is refused. The questions are also
 * written into the asking event's text and the Task block, so an agent that is asked reads them. The answer stays one
 * text: the web app writes one numbered line per question, each choice quoted and escaped, the person's own words
 * after `other:`.
 */

import { eq } from "drizzle-orm";

import { TASK_DECISIONS, type TaskDecision, type TaskWaitingOn, type TaskWaitingOption, type TaskWaitingQuestion } from "@pier/shared/protocol";

import type { DbTx } from "../db/client.ts";
import { messages } from "../db/schema.ts";
import { InvalidRequestError } from "../errors.ts";

export const WAITING_OPTIONS_KEY = "waiting_options";
/** Several questions asked at once (T-473) are kept the same way, under this key, and never with options of their own. */
export const WAITING_QUESTIONS_KEY = "waiting_questions";

const isDecision = (value: unknown): value is TaskDecision => (TASK_DECISIONS as readonly unknown[]).includes(value);

/** Options read from what metadata holds: what does not read as an option is left out. */
function optionsIn(held: unknown): TaskWaitingOption[] {
  if (!Array.isArray(held)) return [];
  const options: TaskWaitingOption[] = [];
  for (const each of held as unknown[]) {
    if (typeof each !== "object" || each === null) continue;
    const { text, decision, detail } = each as { text?: unknown; decision?: unknown; detail?: unknown };
    if (typeof text !== "string" || text === "") continue;
    options.push({ text, ...(isDecision(decision) ? { decision } : {}), ...(typeof detail === "string" && detail !== "" ? { detail } : {}) });
  }
  return options;
}

/** The options an asking event's metadata holds: none when it holds none, or nothing that reads as such. */
export const waitingOptionsOf = (metadata: Readonly<Record<string, unknown>> | null | undefined): TaskWaitingOption[] =>
  optionsIn(metadata?.[WAITING_OPTIONS_KEY]);

/** The questions an asking event's metadata holds: none when it holds none, or nothing that reads as such. */
export function waitingQuestionsOf(metadata: Readonly<Record<string, unknown>> | null | undefined): TaskWaitingQuestion[] {
  const held = metadata?.[WAITING_QUESTIONS_KEY];
  if (!Array.isArray(held)) return [];
  const questions: TaskWaitingQuestion[] = [];
  for (const each of held as unknown[]) {
    if (typeof each !== "object" || each === null) continue;
    const { text, detail, multi, options } = each as { text?: unknown; detail?: unknown; multi?: unknown; options?: unknown };
    if (typeof text !== "string" || text === "") continue;
    questions.push({ text, ...(typeof detail === "string" && detail !== "" ? { detail } : {}), ...(multi === true ? { multi } : {}), options: optionsIn(options) });
  }
  return questions;
}

/** The options and questions offered with what the Task waits for now, read from the event that asked it. */
export async function currentWaitingOffer(
  tx: DbTx,
  waitingEventId: string | null,
): Promise<{ readonly options: TaskWaitingOption[]; readonly questions: TaskWaitingQuestion[] }> {
  if (waitingEventId === null) return { options: [], questions: [] };
  const [event] = await tx.select({ metadata: messages.metadata }).from(messages).where(eq(messages.id, waitingEventId));
  return { options: waitingOptionsOf(event?.metadata), questions: waitingQuestionsOf(event?.metadata) };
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
    if (options.some((option) => option.detail !== undefined)) {
      throw new InvalidRequestError("An option's detail goes with an answer. An approval's options say it all in their text.");
    }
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

/**
 * Refuses questions that do not fit what the Task waits for: they are asked with an answer, instead of options of
 * its own, and none of theirs decides anything.
 */
export function checkWaitingQuestions(waitingOn: TaskWaitingOn | null, questions: readonly TaskWaitingQuestion[], options: readonly TaskWaitingOption[]): void {
  if (questions.length === 0) return;
  if (waitingOn !== "answer") {
    throw new InvalidRequestError("Questions are asked with an answer (waiting_on answer). An approval is approved or declined.");
  }
  if (options.length > 0) {
    throw new InvalidRequestError("Ask several questions with waiting_questions, each with its options, or one with waiting_options: not both.");
  }
  for (const question of questions) checkWaitingOptions("answer", question.options);
}

/** Two offers are the same question only when everything shown with them is the same: text, decision and detail. */
export const sameWaitingOptions = (a: readonly TaskWaitingOption[], b: readonly TaskWaitingOption[]): boolean =>
  a.length === b.length &&
  a.every((option, index) => option.text === b[index]?.text && option.decision === b[index]?.decision && option.detail === b[index]?.detail);

/** Different questions, or other options, details, or which allow several, are a new question. */
export const sameWaitingQuestions = (a: readonly TaskWaitingQuestion[], b: readonly TaskWaitingQuestion[]): boolean =>
  a.length === b.length &&
  a.every((question, index) => {
    const other = b[index];
    return other !== undefined && question.text === other.text && question.detail === other.detail &&
      question.multi === other.multi && sameWaitingOptions(question.options, other.options);
  });
