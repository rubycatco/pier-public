/**
 * Several questions asked at once with an answer (T-473): what the one asked has chosen for each, how a tap or their
 * own words change it, which are not answered yet, and the one answer text it all becomes.
 */

import { answerOfQuestions, type TaskDto, type TaskWaitingQuestion, type WaitingQuestionPick } from "@pier/shared/protocol";

/** What is chosen for one question so far: options by their text, and their own words while "Other…" is open. */
export interface QuestionDraft {
  readonly chosen: readonly string[];
  /** "Other…" is open: what they wrote counts. Closed, it is kept but does not. */
  readonly writing: boolean;
  readonly other: string;
}

export const EMPTY_QUESTION_DRAFT: QuestionDraft = { chosen: [], writing: false, other: "" };

/** One draft per question, whatever was held: as many as there are questions, missing ones empty. */
export const draftsFor = (questions: readonly TaskWaitingQuestion[], held: readonly QuestionDraft[] | undefined): QuestionDraft[] =>
  questions.map((_, index) => held?.[index] ?? EMPTY_QUESTION_DRAFT);

/**
 * A tap on an option. One that allows several toggles it; otherwise it is the one chosen, and "Other…" closes (what
 * was written stays, for when it is opened again).
 */
export function tapOption(question: TaskWaitingQuestion, draft: QuestionDraft, text: string): QuestionDraft {
  if (question.multi === true) {
    const chosen = draft.chosen.includes(text) ? draft.chosen.filter((each) => each !== text) : [...draft.chosen, text];
    // In the order offered, so that the answer reads as the question did.
    return { ...draft, chosen: question.options.map((option) => option.text).filter((each) => chosen.includes(each)) };
  }
  return { ...draft, chosen: [text], writing: false };
}

/** A tap on "Other…": opens or closes their own words. For a question with one answer, opening it unchooses the option. */
export function tapOther(question: TaskWaitingQuestion, draft: QuestionDraft): QuestionDraft {
  if (question.multi === true) return { ...draft, writing: !draft.writing };
  return draft.writing ? { ...draft, writing: false } : { ...draft, chosen: [], writing: true };
}

export const isAnswered = (draft: QuestionDraft): boolean => draft.chosen.length > 0 || (draft.writing && draft.other.trim() !== "");

/** What is chosen or written for one question so far, in a few words. */
export const answerShown = ({ chosen, writing, other }: QuestionDraft): string => [...chosen, ...(writing && other.trim() !== "" ? [other.trim()] : [])].join(", ");

/** Questions not answered yet, by index. */
export const unansweredQuestions = (drafts: readonly QuestionDraft[]): number[] =>
  drafts.flatMap((draft, index) => (isAnswered(draft) ? [] : [index]));

/** Where to go on from a question: the next one not answered yet, and past the last from the first again. */
export function nextUnanswered(drafts: readonly QuestionDraft[], from: number): number | undefined {
  const others = unansweredQuestions(drafts).filter((index) => index !== from);
  return others.find((index) => index > from) ?? others[0];
}

const pickOf = (draft: QuestionDraft): WaitingQuestionPick => ({ chosen: draft.chosen, ...(draft.writing ? { other: draft.other } : {}) });

/** The answer the drafts make: one numbered line per question, as `answerOfQuestions` writes it. */
export const answerOfDrafts = (questions: readonly TaskWaitingQuestion[], drafts: readonly QuestionDraft[]): string =>
  answerOfQuestions(questions, drafts.map(pickOf));

/** One question, one option to choose: a tap on an option is the answer, sent at once, as a ready answer is. */
export const answersOnTap = (questions: readonly TaskWaitingQuestion[]): boolean => questions.length === 1 && questions[0]?.multi !== true;

/** Drafts held for a request read back from storage: what does not read as drafts is dropped. */
export function readQuestionDrafts(value: unknown): QuestionDraft[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const drafts: QuestionDraft[] = [];
  for (const each of value as unknown[]) {
    if (typeof each !== "object" || each === null) return undefined;
    const { chosen, writing, other } = each as { chosen?: unknown; writing?: unknown; other?: unknown };
    if (!Array.isArray(chosen) || !chosen.every((text) => typeof text === "string") || typeof writing !== "boolean" || typeof other !== "string") return undefined;
    drafts.push({ chosen: chosen as string[], writing, other });
  }
  return drafts;
}

/** How many questions a Task waiting for an answer asks at once: none when it asks one, the usual way. */
export const questionsAsked = (task: Pick<TaskDto, "waiting_on" | "waiting_questions">): number =>
  task.waiting_on === "answer" ? (task.waiting_questions ?? []).length : 0;

/** The button that opens the Task to answer it, where there is no room for the card itself. */
export const answerButtonLabel = (asked: number): string => (asked === 0 ? "Answer…" : asked === 1 ? "Answer the question…" : `Answer ${asked} questions…`);
