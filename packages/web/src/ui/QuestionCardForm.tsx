import { useQueryClient } from "@tanstack/react-query";
import { useCallback, useLayoutEffect, useRef, useState, useSyncExternalStore, type KeyboardEvent } from "react";

import { MAX_TASK_NOTE_LENGTH, type TaskDto, type TaskResponse, type TaskWaitingQuestion } from "@pier/shared/protocol";

import { Markdown } from "../messages/Markdown.tsx";
import {
  answerOfDrafts,
  answersOnTap,
  draftsFor,
  isAnswered,
  tapOption,
  tapOther,
  unansweredQuestions,
  type QuestionDraft,
} from "../tasks/questionCard.ts";
import { requestKeyForTask } from "../tasks/waitingPrompt.ts";
import { ALERT_TEXT, ANSWER_BUTTON, FIELD, OptionRow, QUIET_BUTTON, SendsAtOnce } from "./bits.tsx";
import { reportFailure } from "./kit.tsx";
import { useCompositionTracker } from "./KeyboardShortcuts.tsx";
import { messageOf, useSession } from "./session.ts";

/**
 * Lets nothing that sticks in the card cover what it is about, by the real heights: the row that sends, and the answers
 * under a question's details, stay in view only while they leave half of what scrolls to read in. The field of "Other…"
 * is brought above that row as it opens, as the row wraps, and once the software keyboard is up.
 */
function fitCard(card: HTMLDivElement | null) {
  let scroller = card?.parentElement;
  while (scroller && !/auto|scroll/.test(getComputedStyle(scroller).overflowY)) scroller = scroller.parentElement;
  if (!card || !scroller) return;
  const view = scroller;
  const measure = () => {
    const row = card.querySelector<HTMLElement>("[data-question-actions]:has([data-question-send])");
    const sending = row && row.offsetHeight <= view.clientHeight / 2 ? row.offsetHeight : 0;
    row?.toggleAttribute("data-in-view", sending > 0);
    card.style.setProperty("--send-height", `${sending}px`);
    for (const answers of card.querySelectorAll<HTMLElement>("[data-answers-under-details]")) {
      answers.toggleAttribute("data-in-view", answers.offsetHeight <= (view.clientHeight - sending) / 2);
    }
    const focused = document.activeElement;
    if (focused instanceof HTMLInputElement && card.contains(focused)) focused.scrollIntoView({ block: "nearest" });
  };
  measure();
  const observer = new ResizeObserver(measure);
  observer.observe(view);
  observer.observe(card);
  return () => observer.disconnect();
}

/**
 * A card of several questions asked at once (T-473): an option tapped for each, or their own words after "Other…",
 * sent together as one answer. With one question and one answer to choose, a tap answers at once, as a ready answer
 * does. Two questions stand side by side where the card is wide, one with details across it. The row that sends stays in
 * view at the bottom of what scrolls. Questions not answered are marked only once sending was tried. Without
 * `answerable`, the questions are shown to whoever else looks, and nothing can be chosen.
 */
export function QuestionCardForm({
  task,
  questions,
  answerable,
  disabled = false,
  onAnswerInWords,
}: {
  readonly task: TaskDto;
  readonly questions: readonly TaskWaitingQuestion[];
  readonly answerable: boolean;
  readonly disabled?: boolean;
  onAnswerInWords(): void;
}) {
  const { api, taskDrafts } = useSession();
  const queries = useQueryClient();
  const request = requestKeyForTask(task);
  const subscribe = useCallback((notify: () => void) => taskDrafts.subscribe(task.ref, notify), [taskDrafts, task.ref]);
  const held = useSyncExternalStore(subscribe, () => taskDrafts.get(task.ref).picks);
  const drafts = draftsFor(questions, held?.request === request ? held.drafts : undefined);
  const [triedFor, setTriedFor] = useState<string | null | undefined>(undefined);
  const tried = triedFor !== undefined && triedFor === request;
  const [sending, setSending] = useState(false);
  const card = useRef<HTMLDivElement>(null);
  const fieldsets = useRef<(HTMLFieldSetElement | null)[]>([]);
  useLayoutEffect(() => fitCard(card.current), [request]);
  const composition = useCompositionTracker();
  const onTap = answersOnTap(questions);
  const unanswered = unansweredQuestions(drafts);
  const locked = !answerable || disabled || sending;
  // To whoever else looks, nothing is sent: the options read as any other question's.
  const sendsOnTap = onTap && answerable;

  const send = async (answering: readonly QuestionDraft[]): Promise<void> => {
    setSending(true);
    const asked = task.waiting_event_id === null ? {} : { waiting_event_id: task.waiting_event_id };
    try {
      const changed = await api.answerTask(task.ref, { answer: answerOfDrafts(questions, answering), ...asked });
      queries.setQueryData<TaskResponse>(["tasks", "one", task.ref], changed);
      taskDrafts.clearDecision(task.ref, request);
      void queries.invalidateQueries({ queryKey: ["tasks"] });
      void queries.invalidateQueries({ queryKey: ["inbox"] });
    } catch (error) {
      reportFailure(`${task.ref} was not answered`, messageOf(error));
      void queries.invalidateQueries({ queryKey: ["tasks"] });
    }
    setSending(false);
  };

  const submit = (): void => {
    if (locked) return;
    if (unanswered.length > 0) {
      setTriedFor(request);
      const first = fieldsets.current[unanswered[0] ?? 0];
      const control = first?.querySelector<HTMLElement>("input[type=text]") ?? first?.querySelector<HTMLElement>("[data-question-option]");
      // The question with it, where both fit.
      for (const each of [first, first?.querySelector("legend")]) each?.scrollIntoView({ block: "nearest" });
      control?.scrollIntoView({ block: "nearest" });
      control?.focus({ preventScroll: true });
      return;
    }
    void send(drafts);
  };

  const change = (index: number, next: QuestionDraft): void => {
    const all = drafts.map((draft, each) => (each === index ? next : draft));
    taskDrafts.writePicks(task.ref, all, request);
  };

  const onOtherKeyDown = (event: KeyboardEvent<HTMLInputElement>): void => {
    if (event.key !== "Enter" || event.shiftKey || composition.isComposingKey(event.nativeEvent)) return;
    event.preventDefault();
    submit();
  };

  const tap = (question: TaskWaitingQuestion) => (question.multi === true ? "any" : sendsOnTap ? "send" : "one");
  return (
    <div ref={card} className="@container/questions not-first:mt-2.5" data-question-card={task.ref}>
      <div className="grid grid-cols-1 gap-x-8 gap-y-3 @min-[40rem]/questions:grid-cols-2">
        {questions.map((question, index) => {
          const draft = drafts[index] ?? { chosen: [], writing: false, other: "" };
          const missing = tried && !isAnswered(draft);
          return (
            <fieldset
              key={`${index}:${question.text}`}
              ref={(node) => {
                fieldsets.current[index] = node;
              }}
              data-question-index={index}
              aria-invalid={missing || undefined}
              className={`min-w-0 ${question.detail ? "col-span-full" : ""}`}
            >
              <QuestionHeading key={request} question={question} index={index} missing={missing} />
              <div data-answers-under-details={question.detail ? "" : undefined}>
                <div className="max-w-xl pl-3" role={tap(question) === "one" ? "radiogroup" : "group"} aria-label={question.text}>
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
                      onClick={() => {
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
                  enterKeyHint="send"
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
      {answerable && (
        <div data-question-actions="" className="flex flex-wrap items-center gap-1.5">
          {(!onTap || drafts[0]?.writing === true) && (
            <button type="button" className={ANSWER_BUTTON} disabled={locked} aria-busy={sending} onClick={submit} data-question-send="">
              {questions.length === 1 ? "Send answer" : "Send answers"}
            </button>
          )}
          {questions.length > 1 && (
            <span className="text-xs text-ink-500 tabular-nums dark:text-ink-400">
              {questions.length - unanswered.length} of {questions.length}
              {/* Beside a phone's narrowest cards the row stays one line. */}
              <span className="@max-[21rem]/questions:sr-only"> answered</span>
            </span>
          )}
          <button type="button" className={`${QUIET_BUTTON} ml-auto`} disabled={locked} onClick={onAnswerInWords}>
            Answer in words…
          </button>
        </div>
      )}
    </div>
  );
}

/** Keep the material and all its interactive controls outside the buttons that can send an answer. */
function QuestionHeading({ question, index, missing }: {
  readonly question: TaskWaitingQuestion;
  readonly index: number;
  readonly missing: boolean;
}) {
  const [expanded, setExpanded] = useState(true);
  return (
    <>
      <legend className="w-full text-sm font-medium break-words text-ink-900 dark:text-ink-100">
        <span className="flex min-w-0 items-baseline gap-1.5">
          <span
            aria-hidden="true"
            className={`w-2.5 shrink-0 tabular-nums ${missing ? "text-amber-700 dark:text-amber-300" : "text-ink-400 dark:text-ink-500"}`}
          >
            {index + 1}
          </span>
          <span className="min-w-0">
            {question.text}
            {question.multi === true && <span className="ml-1.5 text-xs font-normal text-ink-500 dark:text-ink-400">choose any</span>}
          </span>
          {question.detail && (
            <button
              type="button"
              aria-expanded={expanded}
              onClick={() => setExpanded(!expanded)}
              className="ml-auto shrink-0 cursor-pointer text-xs font-medium text-signal-900 underline decoration-signal-400 underline-offset-2 hover:text-signal-950 pointer-coarse:-my-1.5 pointer-coarse:py-1.5 dark:text-signal-200 dark:decoration-signal-600 dark:hover:text-white"
            >
              {expanded ? "Hide details" : "Show details"}
            </button>
          )}
        </span>
      </legend>
      {question.detail && expanded && (
        <div className="request-prose mt-1.5 mb-2.5 ml-4">
          {/* A mockup or two to choose between shows as the page it is (T-1268); the asking event in the Task's messages shows it as code. */}
          <Markdown text={question.detail} htmlBlocks />
        </div>
      )}
    </>
  );
}
