import { useQueryClient } from "@tanstack/react-query";
import { useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent } from "react";

import { MAX_TASK_NOTE_LENGTH, type TaskDto, type TaskResponse, type TaskWaitingQuestion } from "@pier/shared/protocol";
import {
  ALERT_TEXT,
  ANSWER_BUTTON,
  ANSWER_GRID,
  ANSWER_LIST,
  AskedOfYou,
  DECLINE_BUTTON,
  FIELD,
  Icon,
  LINK_BUTTON,
  OptionRow,
  QUESTION_BOX,
  QUIET_BUTTON,
  SendsAtOnce,
  stepClass,
} from "@pier/design/bits";
import { reportFailure } from "@pier/design/kit";

import { keepingDocChanges } from "../docs/docChangeLine.ts";
import { Markdown } from "../messages/Markdown.tsx";
import { queryPrefix } from "../sync/queryRefresh.ts";
import {
  answerOfDrafts,
  answerShown,
  answersOnTap,
  draftsFor,
  EMPTY_QUESTION_DRAFT,
  isAnswered,
  nextUnanswered,
  tapOption,
  tapOther,
  unansweredQuestions,
  type QuestionDraft,
} from "../tasks/questionCard.ts";
import { waitsOnMeNow } from "../tasks/board.ts";
import { requestKeyForTask } from "../tasks/waitingPrompt.ts";
import { useAskDraft } from "./askDraft.ts";
import { useCompositionTracker } from "./KeyboardShortcuts.tsx";
import { showItself } from "./pageScroll.ts";
import { useReaderChanges, useRequestGuard } from "./requestGuard.ts";
import { fitQuestions, observeReplyLayout } from "./requestLayout.ts";
import { messageOf, useSession } from "./session.ts";

/** The same question leads the Task, its folded preview and the reply on the Board. */
export function QuestionTitle({ question, yours }: { readonly question: TaskWaitingQuestion; readonly yours: boolean }) {
  return (
    <p data-question-title className={`${QUESTION_BOX.title} my-1`}>
      {yours ? <AskedOfYou text={question.text} /> : question.text}
      {question.multi && <ChooseAny />}
    </p>
  );
}

function ChooseAny() {
  return <span className="ml-1.5 font-sans text-xs font-normal tracking-normal text-ink-500 dark:text-ink-400">choose any</span>;
}

/** More questions than these come one at a time: two are read and answered at a glance (T-1735:7). */
const MOST_AT_ONCE = 2;
/** How long the option just chosen is seen before the next question takes its place. */
const SHOW_CHOICE_MS = 180;

/**
 * A card of several questions asked at once (T-473): an option tapped for each, or their own words after "Other…",
 * sent together as one answer. With one question and one answer to choose, a tap answers at once, as a ready answer
 * does. Two questions are both in view, side by side where the card is wide, one with details across it. Three or more
 * come one at a time under a row of steps (T-1735): choosing the one answer goes on to the next question left, and
 * `Next` does after several. A step shows its question, then the answer given. The last answer sends nothing by itself,
 * since nothing sent can be taken back: the button that said `Next` sends. The questions share one place, so that button
 * stays where it is unless their heights are far apart (`fitQuestions`). The row that sends stays in view at the bottom
 * of what scrolls. Questions not answered are marked only once sending was tried. Without `answerable`, all the
 * questions are shown to whoever else looks, and nothing can be chosen.
 */
export function QuestionCardForm({
  task,
  questions,
  answerable,
  disabled = false,
  onAnswerInWords,
  onSending,
}: {
  readonly task: TaskDto;
  readonly questions: readonly TaskWaitingQuestion[];
  readonly answerable: boolean;
  readonly disabled?: boolean;
  onAnswerInWords(): void;
  /** While the answers are on their way, the card must stay: it alone knows that they are. */
  onSending(sending: boolean): void;
}) {
  const { api, me, taskDrafts, refreshAfterMutation } = useSession();
  const queries = useQueryClient();
  const request = requestKeyForTask(task);
  const held = useAskDraft(task, request).picks;
  const drafts = draftsFor(questions, held?.drafts);
  const [triedFor, setTriedFor] = useState<string | null | undefined>(undefined);
  const tried = triedFor !== undefined && triedFor === request;
  const [sending, setSending] = useState(false);
  const card = useRef<HTMLDivElement>(null);
  const stepRow = useRef<HTMLDivElement>(null);
  // Whether the focus and the scroll position follow the step.
  const moved = useRef(false);
  const goingOn = useRef<ReturnType<typeof setTimeout>>(undefined);
  const fieldsets = useRef<(HTMLFieldSetElement | null)[]>([]);
  const composition = useCompositionTracker();
  const onTap = answersOnTap(questions);
  const unanswered = unansweredQuestions(drafts);
  const locked = !answerable || disabled || sending;
  // To whoever else looks, nothing is sent: the options read as any other question's.
  const sendsOnTap = onTap && answerable;

  const steps = answerable && questions.length > MOST_AT_ONCE;
  // The one kept is where a card opens. One that is open steps only by itself: another tab must not put a different
  // question under the finger.
  const kept = Math.min(held?.at ?? 0, questions.length - 1);
  const [open, setOpen] = useState({ request, at: kept });
  if (open.request !== request) setOpen({ request, at: kept });
  const at = steps ? open.at : 0;
  const [changes, noteChange] = useReaderChanges();
  /** The question `Next` goes to; with none left but this one, the same button sends. */
  const onward = steps ? nextUnanswered(drafts, at) : undefined;
  // Also as a field opens, so what that scrolls is drawn with it.
  const writing = drafts.map((draft) => draft.writing).join();
  useLayoutEffect(() => observeReplyLayout(card.current, fitQuestions), [request, at, writing]);
  const guard = useRequestGuard(String(at));

  const goTo = (index: number, follow = true): void => {
    clearTimeout(goingOn.current);
    if (index === at) return;
    moved.current = follow;
    noteChange();
    setOpen({ request, at: index });
    // What was chosen while the last choice was still shown counts too.
    taskDrafts.writePicks(task.ref, draftsFor(questions, taskDrafts.get(task.ref, request).picks?.drafts), request, index);
  };
  useEffect(() => () => clearTimeout(goingOn.current), [request]);
  useLayoutEffect(() => {
    if (!moved.current) return;
    moved.current = false;
    const active = document.activeElement;
    const step = stepRow.current?.contains(active) && stepRow.current.children[at];
    const question = fieldsets.current[at];
    const control = step || (question?.querySelector("[data-question-option][aria-checked=true]") ?? question?.querySelector("[data-question-option]"));
    if (control instanceof HTMLElement) control.focus({ preventScroll: true });
    showItself(stepRow.current);
  }, [at]);

  const onArrow = (event: KeyboardEvent<HTMLDivElement>): void => {
    const by = event.key === "ArrowLeft" ? -1 : event.key === "ArrowRight" ? 1 : 0;
    if (!steps || by === 0 || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
    // Only from this card's own buttons: a field, what scrolls sideways and an open picture keep their arrows.
    if (!(event.target instanceof HTMLButtonElement) || !event.currentTarget.contains(event.target)) return;
    event.preventDefault();
    if (questions[at + by]) goTo(at + by);
  };

  const send = async (answering: readonly QuestionDraft[]): Promise<void> => {
    setSending(true);
    onSending(true);
    const asked = task.waiting_event_id === null ? {} : { waiting_event_id: task.waiting_event_id };
    try {
      const changed = await api.answerTask(task.ref, { answer: answerOfDrafts(questions, answering), ...asked });
      queries.setQueryData<TaskResponse>(["tasks", "one", task.ref], keepingDocChanges(changed));
      taskDrafts.clearDecision(task.ref, request);
      void refreshAfterMutation(queryPrefix("tasks"), queryPrefix("inbox"));
    } catch (error) {
      reportFailure(`${task.ref} was not answered`, messageOf(error));
      void refreshAfterMutation(queryPrefix("tasks"));
    }
    setSending(false);
    onSending(false);
  };

  const submit = (): void => {
    if (locked) return;
    if (onward !== undefined) {
      goTo(onward);
      return;
    }
    if (unanswered.length > 0) {
      noteChange();
      setTriedFor(request);
      const first = fieldsets.current[unanswered[0] ?? 0];
      const control = first?.querySelector<HTMLElement>("input[type=text]") ?? first?.querySelector<HTMLElement>("[data-question-option]");
      // The question with it, where both fit.
      for (const each of [first, first?.querySelector("legend"), control]) showItself(each);
      control?.focus({ preventScroll: true });
      return;
    }
    void send(drafts);
  };

  const change = (index: number, next: QuestionDraft): void => {
    const all = drafts.map((draft, each) => (each === index ? next : draft));
    clearTimeout(goingOn.current);
    noteChange();
    taskDrafts.writePicks(task.ref, all, request, steps ? at : undefined);
    if (!steps || questions[index]?.multi || next.writing || !isAnswered(next)) return;
    const following = nextUnanswered(all, index);
    if (following === undefined) return;
    // Whoever has gone on to something else by then, such as the message box, stays there.
    goingOn.current = setTimeout(() => goTo(following, card.current?.contains(document.activeElement)), SHOW_CHOICE_MS);
  };

  const onOtherKeyDown = (event: KeyboardEvent<HTMLInputElement>): void => {
    if (event.key !== "Enter" || event.shiftKey || composition.isComposingKey(event.nativeEvent)) return;
    event.preventDefault();
    // Held down since it opened the card or this field, it says nothing about what is written here.
    if (!event.repeat) submit();
  };

  const single = questions.length === 1;
  const tap = (question: TaskWaitingQuestion) => (question.multi === true ? "any" : sendsOnTap ? "send" : "one");
  return (
    <div ref={card} className="@container/questions not-first:mt-1.5" data-question-card={task.ref} data-reader-changes={changes} {...guard} onKeyDown={onArrow}>
      {steps && (
        <div ref={stepRow} role="group" aria-label="Questions" className="mb-3 flex scroll-my-2 border-b border-hairline" data-question-steps="">
          {questions.map((question, index) => {
            const answer = answerShown(drafts[index] ?? EMPTY_QUESTION_DRAFT);
            return (
              <button
                key={`${index}:${question.text}`}
                type="button"
                aria-current={index === at ? "step" : undefined}
                aria-label={`Question ${index + 1}: ${question.text}${answer && ` Answered: ${answer}`}`}
                title={question.text}
                className={stepClass(index === at)}
                onClick={() => goTo(index)}
              >
                <span className="tabular-nums">{index + 1}</span>
                <span className="min-w-0 truncate @max-[32rem]/questions:hidden">{answer || question.text}</span>
                {answer && <Icon name="check" monochrome className="size-3.5" />}
              </button>
            );
          })}
        </div>
      )}
      <div data-questions="" className={`grid grid-cols-1 ${steps ? "relative items-start" : "gap-x-8 gap-y-3 @min-[40rem]/questions:grid-cols-2"}`}>
        {questions.map((question, index) => {
          const draft = drafts[index] ?? EMPTY_QUESTION_DRAFT;
          const missing = tried && !isAnswered(draft);
          // One that waits its turn is still measured. It reaches up from the bottom, where nothing scrolls to it.
          const shown = !steps || index === at;
          // Beside another question it has half of the card.
          const half = !single && !steps && !question.detail;
          // Keep the options in a list when several questions share a narrow pane or the explanations are long.
          const answers = question.options.some(({ detail }) => detail && detail.length > 28)
            ? half ? ANSWER_LIST : `${ANSWER_GRID} @max-[40rem]/questions:grid-cols-1`
            : !single && !steps ? `${ANSWER_GRID} sm:@max-[40rem]/questions:grid-cols-1` : ANSWER_GRID;
          return (
            <fieldset
              key={`${index}:${question.text}`}
              ref={(node) => {
                fieldsets.current[index] = node;
              }}
              data-question-index={index}
              aria-invalid={missing || undefined}
              className={`min-w-0 ${steps ? (shown ? "" : "invisible absolute inset-x-0 bottom-0") : question.detail || single ? "col-span-full" : ""}`}
            >
              <QuestionHeading key={request} question={question} index={index} single={single} numbered={!steps} shown={shown} missing={missing} yours={waitsOnMeNow(task, me.handle)} />
              <div data-answers-under-details={question.detail && shown ? "" : undefined}>
                <div
                  className={answers}
                  role={tap(question) === "one" ? "radiogroup" : "group"}
                  aria-label={question.text}
                >
                  {sendsOnTap && <SendsAtOnce />}
                  {question.options.map((option) => (
                    <OptionRow
                      key={option.text}
                      tap={tap(question)}
                      chosen={draft.chosen.includes(option.text)}
                      text={option.text}
                      detail={option.detail}
                      data-question-option={option.text}
                      disabled={locked}
                      onClick={(event) => {
                        // Safari gives a button no focus of its own when it is clicked.
                        if (steps) event.currentTarget.focus({ preventScroll: true });
                        const next = tapOption(question, draft, option.text);
                        if (onTap) void send([next]);
                        else change(index, next);
                      }}
                    />
                  ))}
                  <OptionRow
                    tap={sendsOnTap ? "open" : tap(question)}
                    chosen={draft.writing}
                    text="Other…"
                    other
                    data-question-other=""
                    disabled={locked}
                    onClick={() => change(index, tapOther(question, draft))}
                  />
                </div>
              </div>
              {draft.writing && answerable && (
                <input
                  type="text"
                  autoFocus
                  value={draft.other}
                  readOnly={locked}
                  maxLength={MAX_TASK_NOTE_LENGTH}
                  placeholder="Write your answer"
                  aria-label={`Your answer: ${question.text}`}
                  enterKeyHint={onward === undefined ? "send" : "next"}
                  onChange={(event) => change(index, { ...draft, other: event.target.value })}
                  onCompositionStart={composition.onCompositionStart}
                  onCompositionEnd={composition.onCompositionEnd}
                  onKeyUp={composition.onKeyUp}
                  onBlur={composition.onBlur}
                  onKeyDown={onOtherKeyDown}
                  className={`${FIELD} mt-1.5 ml-4 w-[calc(100%-1rem)] max-w-xl`}
                />
              )}
              {missing && (
                <p className={`mt-1 pl-4 text-xs font-medium ${ALERT_TEXT}`} role="alert">
                  {draft.writing ? "Write your answer first." : "Choose an option, or write your own."}
                </p>
              )}
            </fieldset>
          );
        })}
      </div>
      {answerable && (!onTap || drafts[0]?.writing === true) && (
        <div data-question-actions="" className="flex flex-wrap items-center gap-1.5">
          <button
            type="button"
            className={steps && unanswered.length > 0 ? DECLINE_BUTTON : ANSWER_BUTTON}
            disabled={locked}
            aria-busy={sending}
            onClick={submit}
            data-question-send=""
          >
            {onward !== undefined ? "Next" : single ? "Send answer" : "Send answers"}
          </button>
          {!single && !steps && (
            <span className="text-xs text-ink-500 tabular-nums dark:text-ink-400">
              {questions.length - unanswered.length} of {questions.length}
              {/* On a phone the row stays one line, so the field above it and Send both fit over the keyboard. */}
              <span className="@max-[25rem]/questions:sr-only"> answered</span>
            </span>
          )}
          {!onTap && (
            <button type="button" className={`${QUIET_BUTTON} ml-auto @max-[25rem]/questions:-mr-2`} disabled={locked} onClick={onAnswerInWords}>
              Answer in words…
            </button>
          )}
        </div>
      )}
    </div>
  );
}

/** Keep the material and all its interactive controls outside the buttons that can send an answer. */
function QuestionHeading({ question, index, missing, single, numbered, shown, yours }: {
  readonly yours: boolean;
  readonly single: boolean;
  /** The row of steps already says which one it is. */
  readonly numbered: boolean;
  readonly shown: boolean;
  readonly question: TaskWaitingQuestion;
  readonly index: number;
  readonly missing: boolean;
}) {
  const [expanded, setExpanded] = useState(true);
  // A drawing or a mockup measures itself as it appears, so details wait for their question and then stay.
  const [seen, setSeen] = useState(shown);
  if (shown && !seen) setSeen(true);
  return (
    <>
      <legend className={single && !question.detail ? "sr-only" : "mb-2 w-full break-words text-ink-950 dark:text-ink-50"}>
        <span className="flex min-w-0 items-baseline gap-1.5">
          {single ? <span className="sr-only">{question.text}</span> : (
            <>
              {numbered && (
                <span
                  aria-hidden="true"
                  className={`w-2.5 shrink-0 tabular-nums ${missing ? "text-amber-700 dark:text-amber-300" : "text-ink-400 dark:text-ink-500"}`}
                >
                  {index + 1}
                </span>
              )}
              <span className="min-w-0 title-type text-lg leading-tight">
                {yours ? <AskedOfYou text={question.text} /> : question.text}
                {question.multi && <ChooseAny />}
              </span>
            </>
          )}
          {question.detail && (
            <button
              type="button"
              aria-expanded={expanded}
              data-reader-changes={expanded}
              onClick={() => setExpanded(!expanded)}
              className={`ml-auto shrink-0 pointer-coarse:min-h-8 ${LINK_BUTTON}`}
            >
              {expanded ? "Hide details" : "Show details"}
            </button>
          )}
        </span>
      </legend>
      {question.detail && expanded && seen && (
        <div hidden={!shown} className={`request-prose mt-1.5 mb-2.5 ${single || !numbered ? "" : "ml-4"}`}>
          {/* A mockup or two to choose between shows as the page it is (T-1268); the asking event in the Task's messages shows it as code. */}
          <Markdown text={question.detail} htmlBlocks />
        </div>
      )}
    </>
  );
}
