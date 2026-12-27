/** Ready answers, choices and decisions in the UI Kit. */
import { useState } from "react";

import { ANSWER_BUTTON, ANSWER_GRID, ANSWER_LIST, AskedOfYou, DECLINE_BUTTON, Icon, OptionRow, QUESTION_BOX, SendsAtOnce, stepClass } from "../src/bits.tsx";

import type { KitSection } from "./sections.ts";

const ANSWERS: readonly { readonly text: string; readonly detail?: string }[] = [
  { text: "Deploy now" },
  { text: "After the freeze", detail: "Ships with the first release in January." },
  { text: "Hold the migration", detail: "The release goes out without the new table, which waits for the next one." },
];

/** Ready answers that answer at once, as a Task's request offers them: a tap sends the option's words. */
function SendingOptionsSample() {
  const [sent, setSent] = useState<string | undefined>(undefined);
  return (
    <div role="group" aria-label="When does it deploy?" className={ANSWER_GRID}>
      <SendsAtOnce />
      {ANSWERS.map((answer) => (
        <OptionRow key={answer.text} tap="send" text={answer.text} detail={answer.detail} disabled={sent !== undefined} onClick={() => setSent(answer.text)} />
      ))}
      <OptionRow tap="open" text="Other…" onClick={() => setSent(undefined)} />
      <span role="status" className="text-xs text-ink-500 dark:text-ink-400">
        {sent === undefined ? "Nothing sent yet." : `Answered “${sent}”. Other… starts over.`}
      </span>
    </div>
  );
}

/** A question of a card, as QuestionCardForm asks it: one option chosen (or several), sent with the others' answers. */
function OptionsSample({ multi, list = false }: { readonly multi: boolean; readonly list?: boolean }) {
  const [chosen, setChosen] = useState<readonly string[]>(["After the freeze"]);
  const tap = (text: string) =>
    setChosen(multi ? (chosen.includes(text) ? chosen.filter((each) => each !== text) : [...chosen, text]) : [text]);
  return (
    <div role={multi ? "group" : "radiogroup"} aria-label={multi ? "Which docs change?" : "When does it deploy?"} className={list ? ANSWER_LIST : ANSWER_GRID}>
      {ANSWERS.map((answer) => (
        <OptionRow
          key={answer.text}
          tap={multi ? "any" : "one"}
          chosen={chosen.includes(answer.text)}
          text={answer.text}
          detail={answer.detail}
          onClick={() => tap(answer.text)}
        />
      ))}
      <OptionRow tap={multi ? "any" : "one"} text="Disabled" disabled />
    </div>
  );
}

/** The steps of a card of three questions, the first answered. */
function StepsSample() {
  const [at, setAt] = useState(1);
  return (
    <div role="group" aria-label="Questions" className="flex w-full border-b border-hairline">
      {["Deploy now", "Which docs change?", "Tell the team?"].map((words, index) => (
        <button key={words} type="button" aria-current={index === at ? "step" : undefined} className={stepClass(index === at)} onClick={() => setAt(index)}>
          <span className="tabular-nums">{index + 1}</span>
          <span className="min-w-0 truncate">{words}</span>
          {index === 0 && <Icon name="check" monochrome className="size-3.5" />}
        </button>
      ))}
    </div>
  );
}

export const ANSWER_SECTION: KitSection = {
  id: "answers",
  title: "Answers",
  samples: [
    {
      name: "QUESTION_BOX",
      from: "@pier/design/bits",
      use: "Use yours around the current reader's request. Use frame when the heading and answers scroll separately. Keep others quiet.",
      code: `<div className={QUESTION_BOX.yours}><p className={QUESTION_BOX.title}><AskedOfYou text="Ready to ship?" /></p></div>`,
      sample: (
        <div className="flex w-full flex-col gap-3">
          <div className={QUESTION_BOX.yours}>
            <span className="text-[13px] font-semibold text-you">bob asks you</span>
            <p className={QUESTION_BOX.title}><AskedOfYou text="Ready to ship?" /></p>
          </div>
          <div className={QUESTION_BOX.others}>bob asks alice</div>
        </div>
      ),
    },
    {
      name: "AskedOfYou",
      from: "@pier/design/bits",
      use: "A question that waits on the reader ends in the red dot, which stays with its last letter. Leave it off a question to someone else or one put off with Later.",
      code: `<p className={QUESTION_BOX.title}><AskedOfYou text={question.text} /></p>`,
      sample: <p className={QUESTION_BOX.title}><AskedOfYou text="May I publish the release?" /></p>,
    },
    {
      name: "ANSWER_BUTTON",
      from: "@pier/design/bits",
      use: "A solid button approves a request or sends an answer. It is as wide as its words, without an icon. Put it in a wrapping row with gap-2 beside what else can be done.",
      code: `<button type="button" className={ANSWER_BUTTON} onClick={approve}>Approve</button>`,
      sample: (
        <>
          <button type="button" className={ANSWER_BUTTON}>Approve</button>
          <button type="button" className={ANSWER_BUTTON} disabled>Send answers</button>
          <button type="button" className={ANSWER_BUTTON}>Approve once the checks pass, and deploy it with the next release</button>
        </>
      ),
    },
    {
      name: "DECLINE_BUTTON",
      from: "@pier/design/bits",
      use: "An outlined button declines a request, or goes on to the next question without sending. Keep the action in its label.",
      code: `<button type="button" className={DECLINE_BUTTON} onClick={decline}>Decline</button>`,
      sample: <button type="button" className={DECLINE_BUTTON}>Decline…</button>,
    },
    {
      name: "ANSWER_GRID",
      from: "@pier/design/bits",
      use: "Two columns share the width between choices, which are OptionRows. A group with long explanations can stack in a narrow pane.",
      code: `<div role="radiogroup" aria-label={question} className={ANSWER_GRID}>…</div>`,
      sample: <OptionsSample multi={false} />,
    },
    {
      name: "ANSWER_LIST",
      from: "@pier/design/bits",
      use: "One column of choices, for long explanations where the question has only part of the card, such as beside another question.",
      code: `<div role="radiogroup" aria-label={question} className={ANSWER_LIST}>…</div>`,
      sample: <OptionsSample multi={false} list />,
    },
    {
      name: "OptionRow",
      from: "@pier/design/bits",
      use: "Use one for a radio choice and any for multiple choices. Keep the group named by the question. The whole option is clickable.",
      code: `<OptionRow tap={multi ? "any" : "one"} chosen={on} text={option.text} detail={option.detail} onClick={choose} />`,
      sample: (
        <>
          <OptionsSample multi={false} />
          <OptionsSample multi />
        </>
      ),
    },
    {
      name: "stepClass",
      from: "@pier/design/bits",
      use: "Three or more questions of a card, gone through one at a time. A step says its question, then the answer given with a check. Where the card is narrow it keeps the number and the check.",
      code: `<button type="button" aria-current={open ? "step" : undefined} className={stepClass(open)}>…</button>`,
      sample: <StepsSample />,
    },
    {
      name: "SendsAtOnce",
      from: "@pier/design/bits",
      use: "Say when a tap sends the answer. Other… opens a field instead. The sample uses it to start over.",
      code: `<SendsAtOnce />\n<OptionRow tap="send" text={option.text} onClick={answer} />\n<OptionRow tap="open" chosen={writing} text="Other…" onClick={write} />`,
      sample: <SendingOptionsSample />,
    },
  ],
};
