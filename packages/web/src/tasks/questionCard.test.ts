import { describe, expect, it } from "vitest";

import type { TaskWaitingQuestion } from "@pier/shared/protocol";

import {
  answerButtonLabel,
  answerOfDrafts,
  answerShown,
  answersOnTap,
  draftsFor,
  EMPTY_QUESTION_DRAFT,
  isAnswered,
  nextUnanswered,
  questionsAsked,
  readQuestionDrafts,
  tapOption,
  tapOther,
  unansweredQuestions,
} from "./questionCard.ts";

const merge: TaskWaitingQuestion = { text: "Merge now?", options: [{ text: "Yes" }, { text: "After CI" }] };
const docs: TaskWaitingQuestion = { text: "Which docs?", multi: true, options: [{ text: "README" }, { text: "manual" }, { text: "D-2" }] };

describe("tapping an option", () => {
  it("chooses the one option of a question with one answer, closing Other but keeping what was written", () => {
    const writing = { chosen: [], writing: true, other: "later" };
    expect(tapOption(merge, writing, "After CI")).toEqual({ chosen: ["After CI"], writing: false, other: "later" });
    expect(tapOption(merge, { ...EMPTY_QUESTION_DRAFT, chosen: ["Yes"] }, "After CI").chosen).toEqual(["After CI"]);
  });

  it("toggles an option of a question that allows several, keeping them in the order offered", () => {
    const one = tapOption(docs, EMPTY_QUESTION_DRAFT, "D-2");
    const two = tapOption(docs, one, "README");
    expect(two.chosen).toEqual(["README", "D-2"]);
    expect(tapOption(docs, two, "D-2").chosen).toEqual(["README"]);
  });
});

describe("tapping Other", () => {
  it("opens their own words instead of the option for one answer, and alongside the options for several", () => {
    expect(tapOther(merge, { ...EMPTY_QUESTION_DRAFT, chosen: ["Yes"] })).toEqual({ chosen: [], writing: true, other: "" });
    expect(tapOther(merge, { chosen: [], writing: true, other: "x" })).toEqual({ chosen: [], writing: false, other: "x" });
    expect(tapOther(docs, { ...EMPTY_QUESTION_DRAFT, chosen: ["README"] })).toEqual({ chosen: ["README"], writing: true, other: "" });
  });
});

describe("answering", () => {
  it("counts a question answered once an option is chosen or their own words are written while Other is open", () => {
    expect(isAnswered(EMPTY_QUESTION_DRAFT)).toBe(false);
    expect(isAnswered({ chosen: [], writing: true, other: "  " })).toBe(false);
    expect(isAnswered({ chosen: [], writing: false, other: "kept" })).toBe(false);
    expect(isAnswered({ chosen: [], writing: true, other: "kept" })).toBe(true);
    expect(unansweredQuestions([{ ...EMPTY_QUESTION_DRAFT, chosen: ["Yes"] }, EMPTY_QUESTION_DRAFT])).toEqual([1]);
  });

  it("goes on to the next question left, past the last from the first again, and nowhere once the others are answered", () => {
    const yes = { ...EMPTY_QUESTION_DRAFT, chosen: ["Yes"] };
    expect(nextUnanswered([yes, EMPTY_QUESTION_DRAFT, EMPTY_QUESTION_DRAFT], 0)).toBe(1);
    expect(nextUnanswered([yes, yes, EMPTY_QUESTION_DRAFT], 0)).toBe(2);
    expect(nextUnanswered([EMPTY_QUESTION_DRAFT, yes, EMPTY_QUESTION_DRAFT], 2)).toBe(0);
    expect(nextUnanswered([yes, yes, EMPTY_QUESTION_DRAFT], 2)).toBeUndefined();
  });

  it("says in a few words what is answered: the options, and what was written while Other is open", () => {
    expect(answerShown({ chosen: ["README", "D-2"], writing: true, other: " the API doc " })).toBe("README, D-2, the API doc");
    expect(answerShown({ chosen: ["Yes"], writing: false, other: "kept" })).toBe("Yes");
    expect(answerShown({ chosen: [], writing: true, other: " " })).toBe("");
  });

  it("writes one numbered line per question, with what was written only while Other is open", () => {
    const drafts = [
      { chosen: ["After CI"], writing: false, other: "dropped" },
      { chosen: ["README", "D-2"], writing: true, other: "the API doc" },
    ];
    expect(answerOfDrafts([merge, docs], drafts)).toBe('1. Merge now? → "After CI"\n2. Which docs? → "README", "D-2"; other: "the API doc"');
  });

  it("answers on a tap only when one question with one answer is asked", () => {
    expect([answersOnTap([merge]), answersOnTap([docs]), answersOnTap([merge, merge])]).toEqual([true, false, false]);
  });
});

describe("drafts", () => {
  it("has one per question, empty where none was held", () => {
    expect(draftsFor([merge, docs], [{ chosen: ["Yes"], writing: false, other: "" }])).toEqual([{ chosen: ["Yes"], writing: false, other: "" }, EMPTY_QUESTION_DRAFT]);
  });

  it("reads back only what reads as drafts", () => {
    expect(readQuestionDrafts([{ chosen: ["Yes"], writing: true, other: "x" }])).toEqual([{ chosen: ["Yes"], writing: true, other: "x" }]);
    expect(readQuestionDrafts([{ chosen: [1], writing: true, other: "x" }])).toBeUndefined();
    expect(readQuestionDrafts("nope")).toBeUndefined();
  });
});

describe("where there is no room for the card", () => {
  it("counts the questions asked with an answer, and names the button that opens the Task for them", () => {
    expect(questionsAsked({ waiting_on: "answer", waiting_questions: [merge, docs] })).toBe(2);
    expect(questionsAsked({ waiting_on: "answer" })).toBe(0);
    expect(questionsAsked({ waiting_on: "approval", waiting_questions: [merge] })).toBe(0);
    expect([answerButtonLabel(0), answerButtonLabel(1), answerButtonLabel(3)]).toEqual(["Answer…", "Answer the question…", "Answer 3 questions…"]);
  });
});
