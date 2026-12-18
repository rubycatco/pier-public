import { useQueryClient } from "@tanstack/react-query";
import { useCallback, useRef, useState, useSyncExternalStore, type KeyboardEvent } from "react";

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
import { FIELD, Icon, PRIMARY_BUTTON, QUIET_BUTTON } from "./bits.tsx";
import { reportFailure } from "./kit.tsx";
import { useCompositionTracker } from "./KeyboardShortcuts.tsx";
import { messageOf, useSession } from "./session.ts";

const OPTION =
  "inline-flex max-w-full items-start gap-1.5 rounded-md border px-2.5 py-1 text-left text-xs font-medium shadow-xs transition-colors disabled:cursor-not-allowed disabled:opacity-50";
const OPTION_OFF =
  "border-ink-200 bg-white text-ink-700 hover:bg-ink-50 hover:text-ink-900 dark:border-ink-700 dark:bg-ink-800/60 dark:text-ink-200 dark:hover:bg-ink-800 dark:hover:text-white";
const OPTION_ON =
  "border-signal-600 bg-white text-ink-950 ring-1 ring-inset ring-signal-600 dark:border-signal-400 dark:bg-ink-900 dark:text-white dark:ring-signal-400";

/**
 * A card of several questions asked at once (T-473): an option tapped for each, or their own words after "Other…",
 * sent together as one answer. With one question and one answer to choose, a tap answers at once, as a ready answer
 * does. Questions not answered are marked only once sending was tried. Without `answerable`, the questions are shown
 * to whoever else looks, and nothing can be chosen.
 */
export function QuestionCardForm({
  task,
  questions,
  answerable,
  stacked = false,
  disabled = false,
  onAnswerInWords,
}: {
  readonly task: TaskDto;
  readonly questions: readonly TaskWaitingQuestion[];
  readonly answerable: boolean;
  readonly stacked?: boolean;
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
  const fieldsets = useRef<(HTMLFieldSetElement | null)[]>([]);
  const composition = useCompositionTracker();
  const onTap = answersOnTap(questions);
  const unanswered = unansweredQuestions(drafts);
  const locked = !answerable || disabled || sending;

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

  return (
    <div className={stacked ? "space-y-1.5" : "mt-3 space-y-3"} data-question-card={task.ref}>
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
            className="min-w-0"
          >
            <QuestionHeading key={request} question={question} index={index} missing={missing} />
            <div className={stacked ? "mt-1 grid grid-cols-1 gap-1 pl-4" : "mt-1.5 flex flex-wrap items-start gap-1.5 pl-4"} role={question.multi === true ? "group" : "radiogroup"} aria-label={question.text}>
              {question.options.map((option) => {
                const on = draft.chosen.includes(option.text);
                return (
                  <button
                    key={option.text}
                    type="button"
                    role={question.multi === true ? "checkbox" : "radio"}
                    aria-checked={on}
                    data-question-option={option.text}
                    disabled={locked}
                    className={`${OPTION} ${on ? OPTION_ON : OPTION_OFF}`}
                    onClick={() => {
                      const next = tapOption(question, draft, option.text);
                      if (onTap) {
                        void send([next]);
                        return;
                      }
                      change(index, next);
                    }}
                  >
                    {question.multi === true ? (
                      <Icon name={on ? "check" : "plus"} className={`mt-px size-3.5 ${on ? "text-signal-700 dark:text-signal-300" : "text-ink-400"}`} />
                    ) : (
                      on && <Icon name="check" className="mt-px size-3.5 text-signal-700 dark:text-signal-300" />
                    )}
                    <span className="min-w-0">
                      <span className="block break-words">{option.text}</span>
                      {option.detail !== undefined && (
                        <span className="block text-[11px] font-normal break-words text-ink-500 dark:text-ink-400">{option.detail}</span>
                      )}
                    </span>
                  </button>
                );
              })}
              <button
                type="button"
                role={question.multi === true ? "checkbox" : "radio"}
                aria-checked={draft.writing}
                data-question-other=""
                disabled={locked}
                className={`${OPTION} ${draft.writing ? OPTION_ON : OPTION_OFF}`}
                onClick={() => change(index, tapOther(question, draft))}
              >
                Other…
              </button>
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
                className={`${FIELD} mt-1.5 ml-4 w-[calc(100%-1rem)]`}
              />
            )}
            {missing && (
              <p className="mt-1 pl-4 text-xs font-medium text-amber-800 dark:text-amber-300" role="alert">
                {draft.writing ? "Write your answer first." : "Choose an option, or write your own."}
              </p>
            )}
          </fieldset>
        );
      })}
      {answerable && (
        <div className="flex flex-wrap items-center gap-1.5">
          {(!onTap || drafts[0]?.writing === true) && (
            <button type="button" className={PRIMARY_BUTTON} disabled={locked} aria-busy={sending} onClick={submit} data-question-send="">
              {questions.length === 1 ? "Send answer" : "Send answers"}
            </button>
          )}
          {questions.length > 1 && (
            <span className="text-xs text-ink-500 tabular-nums dark:text-ink-400">
              {questions.length - unanswered.length} of {questions.length} answered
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
          <Markdown text={question.detail} />
        </div>
      )}
    </>
  );
}
