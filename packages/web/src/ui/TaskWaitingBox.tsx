import { useCallback, useContext, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent, type MouseEvent } from "react";

import { MAX_TASK_NOTE_LENGTH, MAX_TASK_RESULT_LENGTH, type TaskDto } from "@pier/shared/protocol";

import { enterKeyAction } from "../keyboard.ts";
import { Markdown } from "../messages/Markdown.tsx";
import type { TaskReplyChoice } from "../tasks/taskFormDrafts.ts";
import { answerButtonLabel, answersOnTap } from "../tasks/questionCard.ts";
import { approvesImmediately, createRequestClickGuard } from "../tasks/approval.ts";
import { foldsOnPhone, offeredOptions } from "../tasks/waitingOptions.ts";
import { requestKeyForTask, splitWaitingPrompt, waitingHeading } from "../tasks/waitingPrompt.ts";
import { DANGER_BUTTON, FIELD, formatTime, Icon, OUTLINE_BUTTON, PRIMARY_BUTTON, QUIET_BUTTON } from "./bits.tsx";
import { useCompositionTracker, useEscapeLayer } from "./KeyboardShortcuts.tsx";
import { QuestionCardForm } from "./QuestionCardForm.tsx";
import { ReferencesChip } from "./References.tsx";
import { AllContextButton } from "./decisionContextOpen.tsx";
import { DecisionDiscuss, useDiscussElsewhere } from "./DiscussRequest.tsx";
import { useCoarsePointer, useKeyboardViewport, useSession } from "./session.ts";
import { SetPinnedRequest } from "./TaskUpdates.tsx";
import { WaitingOptionButtons } from "./WaitingOptions.tsx";
import { WhoText } from "./Who.tsx";

const BOX = "rounded-lg px-3.5 py-3 ring-1 ring-inset";
export const QUESTION_BOX = {
  person: `${BOX} bg-signal-50/45 ring-signal-600/20 dark:bg-signal-950/30 dark:ring-signal-400/25`,
  agent: `${BOX} bg-ink-50 ring-ink-200 dark:bg-ink-800/40 dark:ring-ink-700/60`,
} as const;

const REPLY_PLACEHOLDER: Record<TaskReplyChoice, string> = {
  answer: "Your answer resumes the Task.",
  approve: "A note for the agent, such as a condition (optional)",
  decline: "Why not, or what to do instead (optional)",
  discuss: "What should the agent check or change?",
};
/** Written after "Other…" next to ready options to approve or decline: the decision is chosen with the note. */
const EITHER_DECISION_PLACEHOLDER = "Add a note, then approve or decline.";
const REPLY_SUBMIT: Record<TaskReplyChoice, string> = { answer: "Answer", approve: "Approve", decline: "Decline", discuss: "Send back" };
const REPLY_LABEL: Record<TaskReplyChoice, string> = {
  answer: "Answer",
  approve: "Note with the approval",
  decline: "Reason for declining",
  discuss: "What to discuss first",
};

function TaskDecisionForm({
  deciding,
  note,
  busy,
  eitherDecision = false,
  onChangeNote,
  onSubmit,
  onCancel,
}: {
  readonly deciding: TaskReplyChoice;
  readonly note: string;
  readonly busy: boolean;
  /** Approve and Decline both, for a note written after "Other…": the person chooses which with it. */
  readonly eitherDecision?: boolean;
  onChangeNote(next: string): void;
  onSubmit(choice: TaskReplyChoice): void;
  onCancel(): void;
}) {
  const either = eitherDecision && deciding !== "answer" && deciding !== "discuss";
  const coarsePointer = useCoarsePointer();
  const composition = useCompositionTracker();
  const form = useRef<HTMLDivElement>(null);
  const { visualHeightPx } = useKeyboardViewport();
  // Keep the confirmation beside its note after the software keyboard reduces the available height.
  useLayoutEffect(() => {
    if (form.current?.contains(document.activeElement)) form.current.scrollIntoView({ block: "nearest" });
  }, [visualHeightPx]);
  // An answer, or a discussion, is its words: empty, it withdraws nothing.
  const canSubmit = !busy && ((deciding !== "answer" && deciding !== "discuss") || note.trim() !== "");

  const onKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>): void => {
    if (composition.isComposingKey(event.nativeEvent)) return;
    const action = enterKeyAction(event.nativeEvent, { coarsePointer, canSubmit });
    if (action === "passthrough") return;
    event.preventDefault();
    // Enter decides nothing when the note may go either way: the person taps which.
    if (action === "submit" && !either) onSubmit(deciding);
  };

  return (
    <div ref={form}>
      <textarea
        rows={2}
        autoFocus
        enterKeyHint={coarsePointer ? "enter" : "send"}
        value={note}
        readOnly={busy}
        onChange={(event) => onChangeNote(event.target.value)}
        onCompositionStart={composition.onCompositionStart}
        onCompositionEnd={composition.onCompositionEnd}
        onKeyUp={composition.onKeyUp}
        onBlur={composition.onBlur}
        onKeyDown={onKeyDown}
        maxLength={deciding === "answer" ? MAX_TASK_RESULT_LENGTH : MAX_TASK_NOTE_LENGTH}
        placeholder={either ? EITHER_DECISION_PLACEHOLDER : REPLY_PLACEHOLDER[deciding]}
        aria-label={either ? "Note with the decision" : REPLY_LABEL[deciding]}
        className={`${FIELD} w-full resize-y`}
      />
      {deciding === "discuss" && (
        <p className="mt-1 text-xs text-ink-600 dark:text-ink-300">
          Sending this closes the request without approval. The agent can ask again.
        </p>
      )}
      <div className="mt-2 flex flex-wrap gap-1.5">
        {either ? (
          <>
            <button type="button" data-send-decision className={PRIMARY_BUTTON} disabled={!canSubmit} onClick={() => onSubmit("approve")}>
              <Icon name="check" />
              Approve
            </button>
            <button type="button" data-send-decision className={DANGER_BUTTON} disabled={!canSubmit} onClick={() => onSubmit("decline")}>
              <Icon name="close" />
              Decline
            </button>
            <button type="button" data-send-decision className={OUTLINE_BUTTON} disabled={!canSubmit || note.trim() === ""} onClick={() => onSubmit("discuss")}>
              <Icon name="thread" />
              Send back for discussion
            </button>
          </>
        ) : (
          <button
            type="button"
            data-send-decision
            className={deciding === "decline" ? DANGER_BUTTON : PRIMARY_BUTTON}
            disabled={!canSubmit}
            onClick={() => onSubmit(deciding)}
          >
            {REPLY_SUBMIT[deciding]}
          </button>
        )}
        <button type="button" className={QUIET_BUTTON} disabled={busy} onClick={onCancel}>
          Not yet
        </button>
      </div>
    </div>
  );
}

/** Capture before any reply button, including a preset or the next card's button under the pointer. */
export function useRequestGuard(key: string) {
  const [allow] = useState(createRequestClickGuard);
  return {
    onClickCapture(event: MouseEvent) {
      // A fast tap on Continue reply or a navigation button cannot send anything.
      const sends = event.target instanceof Element &&
        !!event.target.closest("[data-send-decision], [data-waiting-option], [data-question-option], [data-request-option]");
      if (!allow(key, event, sends)) {
        event.preventDefault();
        event.stopPropagation();
      }
    },
    onKeyDownCapture(event: KeyboardEvent) {
      if (event.repeat && event.key === "Enter" && event.target instanceof HTMLButtonElement) event.preventDefault();
    },
  };
}

export function TaskWaitingBox({
  task,
  asking,
  mayDecide,
  answerable,
  deciding,
  note,
  busy,
  setDeciding,
  setNote,
  onSubmitDecision,
  variant,
}: {
  readonly task: TaskDto;
  readonly asking: boolean;
  readonly mayDecide: boolean;
  readonly answerable: boolean;
  readonly deciding: TaskReplyChoice | undefined;
  readonly note: string;
  readonly busy: boolean;
  setDeciding(choice: TaskReplyChoice | undefined): void;
  setNote(note: string): void;
  onSubmitDecision(choice: TaskReplyChoice): void;
  /** Both the Board and the "All context" dock show the request above these controls. */
  readonly variant: "banner" | "card" | "phone" | "dock" | "board";
}) {
  const request = requestKeyForTask(task);
  const { taskDrafts } = useSession();
  // A phone's folded card opens where a reply was already begun on it: a reply box opened from elsewhere, or answers
  // picked on its questions (after a reload too). Only a folding card reads this; any other is open on a phone.
  const [toggledFor, setToggledFor] = useState<string | null>(() =>
    variant === "phone" && request !== null && (deciding !== undefined || taskDrafts.get(task.ref).picks?.request === request) ? request : null,
  );
  const [seenDeciding, setSeenDeciding] = useState(deciding);
  const hasDecisionControls = mayDecide || answerable;
  const toggled = toggledFor !== null && toggledFor === request;
  const options = offeredOptions(task, { answerable, mayDecide });
  const immediate = mayDecide && approvesImmediately(task, note);
  // Several questions asked at once (T-473): the one asked answers them on the card; anyone else may look at them.
  const questions = task.waiting_on === "answer" ? (task.waiting_questions ?? []) : [];
  const asksQuestions = questions.length > 0;
  const whole = task.waiting_action != null || options.length > 0;
  const prompt = useMemo(() => splitWaitingPrompt(task.waiting_note, { whole }), [task.waiting_note, whole]);
  const phone = variant === "phone";
  // On a phone a long request opens folded, so the Task's own conversation stays in view (T-711).
  // Long as written, even where ready answers have it shown whole.
  const long = useMemo(() => splitWaitingPrompt(task.waiting_note, { whole: false }).hasMore, [task.waiting_note]);
  const folds = phone && hasDecisionControls && foldsOnPhone({ long, questions: questions.length, options });
  // Choosing a reply opens a folded card; "Show less" folds it again, the reply kept, until it is opened again.
  if (deciding !== seenDeciding) {
    setSeenDeciding(deciding);
    if (folds && deciding !== undefined) setToggledFor(request);
  }
  const expanded = folds ? toggled : hasDecisionControls ? !toggled : toggled;
  const folded = folds && !expanded;
  const guard = useRequestGuard(JSON.stringify([task.ref, request, folded, deciding]));
  const heading = waitingHeading(task);
  const shownText = expanded ? prompt.full : prompt.headline;
  const board = variant === "board";
  const controlsOnly = board || variant === "dock";
  const isBanner = variant === "banner" || phone;
  const setPinned = useContext(SetPinnedRequest);
  useLayoutEffect(() => {
    if (!setPinned || controlsOnly || !hasDecisionControls || folded || !task.waiting_event_id ||
        !shownText || shownText !== prompt.full) return;
    setPinned({ id: task.waiting_event_id, text: shownText });
    return () => setPinned(undefined);
  }, [setPinned, controlsOnly, hasDecisionControls, folded, task.waiting_event_id, shownText, prompt.full]);
  // On the Task's page the message box below already asks a follow-up; taking the request to its Home is one tap here.
  const elsewhere = useDiscussElsewhere(task);
  const discussHere = (variant === "card" || isBanner) && hasDecisionControls && elsewhere !== undefined;
  const discussButton = discussHere && (
    <button
      type="button"
      className={`${QUIET_BUTTON} -mr-2 ml-auto`}
      disabled={busy}
      onClick={elsewhere.open}
      title="Open a draft in the conversation and keep this request open."
    >
      <Icon name={elsewhere.icon} className="size-3.5" />
      {elsewhere.label}
    </button>
  );
  const decisionButtonRefs = useRef<Partial<Record<TaskReplyChoice, HTMLButtonElement | null>>>({});
  const pendingFocusChoiceRef = useRef<TaskReplyChoice | undefined>(undefined);
  const cancelDecision = useCallback(() => {
    if (deciding !== undefined) pendingFocusChoiceRef.current = deciding;
    setDeciding(undefined);
  }, [deciding, setDeciding]);

  useEscapeLayer(hasDecisionControls && deciding !== undefined && !busy, cancelDecision, "overlay");

  useLayoutEffect(() => {
    if (!hasDecisionControls || deciding !== undefined || pendingFocusChoiceRef.current === undefined) {
      return;
    }
    const target = decisionButtonRefs.current[pendingFocusChoiceRef.current];
    pendingFocusChoiceRef.current = undefined;
    target?.focus({ preventScroll: true });
  }, [hasDecisionControls, deciding]);

  const openFolded = (): void => {
    // A plain question opens straight to its answer box; anything else opens to read and choose.
    setToggledFor(request);
    if (deciding === undefined && answerable && options.length === 0 && !asksQuestions) setDeciding("answer");
  };

  const head = (
    <>
      {isBanner && hasDecisionControls && (
        <div className={`mb-1.5 flex gap-2 ${phone ? "items-center" : "items-start"}`}>
          <h2
            title={phone ? task.title : undefined}
            className={`min-w-0 flex-1 font-bold ${phone ? "truncate text-[15px] leading-snug" : "text-[17px] leading-snug break-words"}`}
          >
            {task.title}
          </h2>
          {phone && <ReferencesChip refText={task.ref} variant="compact" />}
        </div>
      )}
      {!controlsOnly && (
      <div className="flex flex-wrap items-baseline justify-between gap-x-2 gap-y-0.5">
        <p className={`min-w-0 text-[13px] break-words font-semibold ${asking ? "text-ink-700 dark:text-ink-200" : "text-signal-900 dark:text-signal-200"}`}>
          <Icon name="thread" className="mr-1 inline size-3.5 align-[-2px]" />
          <WhoText text={heading} />
          {task.waiting_since !== null && (
            <span className="text-xs font-normal text-ink-500 dark:text-ink-400">
              {" · "}
              <time dateTime={task.waiting_since}>{formatTime(task.waiting_since)}</time>
            </span>
          )}
        </p>
        <span className="ml-auto" />
        {task.waiting_note !== null && <AllContextButton taskRef={task.ref} className="-my-1 last:-mr-2" />}
        {(folds ? expanded : prompt.hasMore && (deciding !== undefined || hasDecisionControls)) && (
          <button
            type="button"
            aria-expanded={expanded}
            onClick={() => setToggledFor(toggled ? null : request)}
            className="cursor-pointer text-xs font-medium text-signal-900 underline decoration-signal-400 underline-offset-2 hover:text-signal-950 dark:text-signal-200 dark:decoration-signal-600 dark:hover:text-white"
          >
            {expanded ? "Show less" : "Show full request"}
          </button>
        )}
      </div>
      )}
    </>
  );

  const body = folded ? (
    <>
      {/* Its first two lines, as written: a headline cut out of it may need more, or break its Markdown. */}
      {prompt.full !== null && (
        <div className="request-prose mt-1.5 line-clamp-2">
          <Markdown text={prompt.full} tldr />
        </div>
      )}
      <div className="mt-2 flex flex-wrap items-center gap-2">
        <button type="button" className={`${PRIMARY_BUTTON} px-2.5 py-1 text-xs`} disabled={busy} onClick={openFolded}>
          {asksQuestions ? answerButtonLabel(questions.length) : mayDecide ? "Decide…" : "Answer…"}
        </button>
        {discussButton}
      </div>
    </>
  ) : (
    <>
      {shownText !== null && !controlsOnly && (
        <div className="request-prose mt-1.5">
          <Markdown chat text={shownText} tldr />
        </div>
      )}
      {board && deciding === undefined && !(mayDecide && note !== "") && (options.length > 0 || answersOnTap(questions)) && (
        <p className="mb-1.5 text-xs text-ink-500 dark:text-ink-400">
          {mayDecide ? "Preset decisions take effect immediately." : "Preset replies send immediately."}
        </p>
      )}
      {asksQuestions && deciding === undefined && (
        <QuestionCardForm stacked={board} task={task} questions={questions} answerable={answerable} disabled={busy} onAnswerInWords={() => setDeciding("answer")} />
      )}
      {deciding !== undefined ? (
        <div className="mt-2.5">
          <TaskDecisionForm
            deciding={deciding}
            note={note}
            busy={busy}
            eitherDecision={mayDecide && options.length > 0}
            onChangeNote={setNote}
            onSubmit={onSubmitDecision}
            onCancel={cancelDecision}
          />
        </div>
      ) : (
        (mayDecide || (prompt.hasMore && !hasDecisionControls) || (answerable && !asksQuestions) || discussHere) && (
          <div className={board && options.length > 0 ? "grid grid-cols-1 gap-1" : "mt-2.5 flex flex-wrap items-center gap-2"}>
            {options.length > 0 && (
              <>
                <WaitingOptionButtons task={task} options={options} compact={isBanner} disabled={busy} />
                <button
                  ref={(node) => {
                    decisionButtonRefs.current[answerable ? "answer" : "approve"] = node;
                  }}
                  type="button"
                  className={isBanner ? `${QUIET_BUTTON} px-2.5 py-1 text-xs` : QUIET_BUTTON}
                  disabled={busy}
                  onClick={() => setDeciding(answerable ? "answer" : "approve")}
                >
                  Other…
                </button>
              </>
            )}
            {answerable && options.length === 0 && !asksQuestions && (
              <button
                ref={(node) => {
                  decisionButtonRefs.current.answer = node;
                }}
                type="button"
                className={isBanner ? `${PRIMARY_BUTTON} px-2.5 py-1 text-xs` : PRIMARY_BUTTON}
                disabled={busy}
                onClick={() => setDeciding("answer")}
              >
                Answer…
              </button>
            )}
            {mayDecide && options.length === 0 && (
              <>
                {immediate && (
                  <button
                    key="approve-now"
                    data-send-decision
                    type="button"
                    className={PRIMARY_BUTTON}
                    disabled={busy}
                    onClick={() => onSubmitDecision("approve")}
                  >
                    Approve
                  </button>
                )}
                <button
                  key="review-approval"
                  ref={(node) => {
                    decisionButtonRefs.current.approve = node;
                  }}
                  type="button"
                  className={immediate ? QUIET_BUTTON : PRIMARY_BUTTON}
                  disabled={busy}
                  onClick={() => setDeciding("approve")}
                >
                  {immediate ? "With note…" : "Approve…"}
                </button>
                <button
                  ref={(node) => {
                    decisionButtonRefs.current.decline = node;
                  }}
                  type="button"
                  className={OUTLINE_BUTTON}
                  disabled={busy}
                  onClick={() => setDeciding("decline")}
                >
                  Decline…
                </button>
                <button
                  ref={(node) => {
                    decisionButtonRefs.current.discuss = node;
                  }}
                  type="button"
                  className={QUIET_BUTTON}
                  disabled={busy}
                  title="Send the request back to the agent without approving it."
                  onClick={() => setDeciding("discuss")}
                >
                  Send back for discussion…
                </button>
              </>
            )}
            {discussButton}
            {prompt.hasMore && !hasDecisionControls && (
              <button
                type="button"
                aria-expanded={expanded}
                onClick={() => setToggledFor(toggled ? null : request)}
                className={`${QUIET_BUTTON} px-2 py-1 text-xs font-medium`}
              >
                {expanded ? "Show less" : "Show full request"}
              </button>
            )}
          </div>
        )
      )}
    </>
  );

  return (
    <div
      key={request}
      {...guard}
      data-task-waiting={task.ref}
      data-folded={folds ? String(folded) : undefined}
      className={
        board
          ? "text-sm"
          : variant === "dock"
          ? // Under All context, whose height follows what it holds on a wide screen: a share of the window, not of the view.
            "max-h-[calc(var(--app-height,100dvh)*0.45)] shrink-0 overflow-y-auto border-t border-signal-200/70 bg-signal-50/60 px-4 py-3 text-sm dark:border-signal-900/60 dark:bg-signal-950/30"
          : phone
          ? // Open, it takes under half the height, its head stays put and the rest scrolls: the messages keep the other half.
            "flex max-h-[calc(var(--app-height,100dvh)*0.45)] shrink-0 flex-col border-b border-signal-200/70 bg-signal-50/45 text-sm text-ink-900 dark:border-signal-900/60 dark:bg-signal-950/25 dark:text-ink-100"
          : isBanner
          ? `${asksQuestions ? "max-h-[calc(var(--app-height,100dvh)*0.72)]" : "max-h-[calc(var(--app-height,100dvh)*0.46)]"} shrink-0 overflow-y-auto border-b border-signal-200/70 bg-signal-50/45 px-4 py-2.5 text-sm text-ink-900 dark:border-signal-900/60 dark:bg-signal-950/25 dark:text-ink-100`
          : `mt-3 ${asking ? QUESTION_BOX.agent : QUESTION_BOX.person}`
      }
    >
      {phone ? (
        <>
          <div className="shrink-0 px-4 pt-2.5">{head}</div>
          <div className="min-h-0 overflow-y-auto overscroll-contain px-4 pb-2.5">{body}</div>
        </>
      ) : (
        <>
          {head}
          {body}
          {variant === "dock" && <DecisionDiscuss key={request} task={task} />}
        </>
      )}
    </div>
  );
}
