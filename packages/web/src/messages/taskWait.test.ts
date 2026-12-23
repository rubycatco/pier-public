import { describe, expect, it } from "vitest";

import { answerOfQuestions, waitingQuestionLines, type TaskWaitingQuestion } from "@pier/shared/protocol";

import { parseTaskWait } from "./taskWait.ts";

const questions: TaskWaitingQuestion[] = [
  { text: "首屏看什么？", options: [{ text: "成果（推荐）", detail: "列出合并次数。" }, { text: "费用" }] },
  { text: "A → B?", multi: true, options: [{ text: 'a, "b"; other: c' }, { text: "one\ntwo → three" }] },
  { text: "When?", options: [{ text: "Now" }, { text: "Tomorrow" }] },
];
const card = "\n\nQuestions:\n" + waitingQuestionLines(questions).join("\n");
const answer = (text: string) => parseTaskWait(`answered: ${text}; waiting → in progress`);

describe("a Task's waiting events", () => {
  it("counts the actual questions, keeping the reason and all options for the expanded view", () => {
    const wait = parseTaskWait(`in progress → waiting; waits for a person's answer from @ada: Decide.\nMore here.${card}`);
    expect(wait).toMatchObject({
      action: "asked @ada 3 questions",
      transition: { from: "in progress", to: "waiting" },
      text: "Decide.\nMore here.",
      questions,
    });
    expect(parseTaskWait(`waits for an answer from @keel\n\nQuestions:\n${waitingQuestionLines(questions.slice(0, 1)).join("\n")}`))
      .toMatchObject({ action: "asked @keel 1 question", transition: undefined, text: "" });
  });

  it("keeps a Markdown example of another card inside its question, out of the summary and reply", () => {
    const detail = "    Keep the indent.\n\n```text" + card + "\n```\n\n| A | B |\n| - | - |\n| 1 | 2 |";
    const rich = [{ ...questions[0]!, detail }, questions[1]!];
    const text = "waits for an answer: Decide.\n\nQuestions:\n" + waitingQuestionLines(rich).join("\n");
    expect(parseTaskWait(text)).toMatchObject({ action: "asked 2 questions", text: "Decide.", questions: rich });
    expect(answerOfQuestions(rich, [{ chosen: ["费用"] }])).toBe('1. 首屏看什么？ → "费用"\n2. A → B? → (no answer)');
  });

  it("reads a reply on its own and separates quoted choices from what the reader wrote", () => {
    const other = 'Include "notes"\nfrom C:\\docs; waiting → in progress';
    const picks = [
      { chosen: ["成果（推荐）"] },
      { chosen: questions[1]!.options.map((option) => option.text), other },
      { chosen: [], other: "Next week" },
    ];
    expect(answer(answerOfQuestions(questions, picks))?.answers)
      .toEqual(questions.map(({ text }, i) => ({ question: text, ...picks[i] })));
    expect(answer(answerOfQuestions(questions.slice(0, 1), []))?.answers)
      .toEqual([{ question: questions[0]!.text, chosen: [] }]);
  });

  it("keeps ordinary options, free text and unrecognized formats intact", () => {
    for (const text of [
      "By status",
      "done; waiting → in progress\nnext: go",
      '1. Plan → "OK"\n3. Port → "8080"',
      '1. Plan → "OK"\nmore notes',
      '1. Plan → "bad\\q"',
      '1. Plan → "yes", ',
      '1. Plan → "yes"; other: null',
      '1. Plan → "yes"; gave it to @max',
    ]) expect(answer(text)).toMatchObject({ kind: "answered", text, answers: undefined });
    const broken = "Ask them.\n\nQuestions:\n1. Ready? (choose one)\n   - \"Yes\"";
    expect(parseTaskWait(`waits for a person's answer: ${broken}`)).toMatchObject({ text: broken, action: "asked for an answer" });
    expect(parseTaskWait("answered: yes")).toBeUndefined();
    expect(parseTaskWait("result: waits for an answer from @ada")).toBeUndefined();
    expect(parseTaskWait("in progress → waiting; waits for something outside Pier: CI; still running"))
      .toMatchObject({ kind: "external", text: "CI; still running" });
  });

  it("reads a request asked as the Task is handed on, and says both (T-1599)", () => {
    expect(parseTaskWait("gave it to @bob; waits for a person's answer from @alice: which env?")).toEqual({
      kind: "answer", action: "gave it to @bob and asked @alice for an answer", whom: "alice", transition: undefined, text: "which env?",
    });
    expect(parseTaskWait("gave it to @bob; in progress → waiting; waits for a person's approval from @alice: ship?")).toMatchObject({
      kind: "approval", action: "gave it to @bob and asked @alice for approval", transition: { from: "in progress", to: "waiting" }, text: "ship?",
    });
    expect(parseTaskWait("gave it to @bob; waits for something outside Pier: CI")).toMatchObject({
      kind: "external", action: "gave it to @bob and waited on something outside Pier", text: "CI",
    });
    // Handed on alone, or among words that are not the server's, it asks nothing.
    expect(parseTaskWait("gave it to @bob")).toBeUndefined();
    expect(parseTaskWait("renamed to: gave it to @bob; waits for an answer from @alice")).toBeUndefined();
  });

  it("only drops the exact adjacent request and keeps decision notes and outcomes", () => {
    const request = "Ship? (reason: unchanged)\nSee the plan.";
    const wait = parseTaskWait(`waits for a person's approval from @ada: ${request}`);
    expect(wait).toMatchObject({ action: "asked @ada for approval", text: request });
    const declined = `declined: ${request} (reason: wait); waiting → in progress`;
    expect(parseTaskWait(declined, wait)).toMatchObject({ kind: "declined", text: "wait" });
    expect(parseTaskWait(declined)?.text).toBe(request + " (reason: wait)");
    const outcome = "(note: yes)\n\nNot done: the runner changed (again)";
    expect(parseTaskWait(`approved: ${request} ${outcome}; waiting → in progress`, wait))
      .toMatchObject({ kind: "approved", text: outcome });
    expect(parseTaskWait(`approved: ${request}; waiting → in progress`, wait)?.text).toBe("");
    expect(parseTaskWait(`approved: ${request} again; waiting → in progress`, wait)?.text).toBe(request + " again");
  });
});
