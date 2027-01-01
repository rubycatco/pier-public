import { useCallback, useContext, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type KeyboardEvent, type MouseEvent } from "react";

import { MAX_TASK_NOTE_LENGTH, MAX_TASK_RESULT_LENGTH, type TaskDto } from "@pier/shared/protocol";
import {
  ANSWER_BUTTON,
  DECLINE_BUTTON,
  FIELD,
  Icon,
  LINK_BUTTON,
  QUESTION_BOX,
  QUIET_BUTTON,
} from "@pier/design/bits";

import { enterKeyAction } from "../keyboard.ts";
import type { TaskReplyChoice } from "../tasks/taskFormDrafts.ts";
import { waitsOnMeNow } from "../tasks/board.ts";
import { answerButtonLabel } from "../tasks/questionCard.ts";
import { approvesImmediately } from "../tasks/approval.ts";
import { canFold, offeredOptions } from "../tasks/waitingOptions.ts";
import { requestKeyForTask, splitWaitingPrompt, waitingHeading } from "../tasks/waitingPrompt.ts";
import { formatTime } from "../time.ts";
import { mayReply, useAskActions } from "./askActions.ts";
import { useCompositionTracker, useEscapeLayer } from "./KeyboardShortcuts.tsx";
import { QuestionCardForm, QuestionTitle } from "./QuestionCardForm.tsx";
import { ReferencesChip } from "./References.tsx";
import { useReaderChanges, useRequestGuard, useRequestsGuard } from "./requestGuard.ts";
import { crowdsMessages, keepReply, PINNED_HEADING, usePinnedRequest } from "./requestLayout.ts";
import { AllContextButton } from "./decisionContextOpen.tsx";
import { DecisionDiscuss, useDiscussElsewhere } from "./DiscussRequest.tsx";
import { useCoarsePointer, useCompactViewport, useSession } from "./session.ts";
import { RequestText } from "./RequestText.tsx";
import { SetPinnedRequest } from "./TaskUpdates.tsx";
import { WaitingOptionButtons } from "./WaitingOptions.tsx";
import { WhoText } from "./Who.tsx";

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
  pinned,
  alone,
  onChangeNote,
  onSubmit,
  onCancel,
}: {
  readonly deciding: TaskReplyChoice;
  readonly note: string;
  readonly busy: boolean;
  /** Approve and Decline both, for a note written after "Other…": the person chooses which with it. */
  readonly eitherDecision?: boolean;
  /** Above a Task's messages, on its own or among others it asks (`keepReply`). */
  readonly pinned: boolean;
  readonly alone: boolean;
  onChangeNote(next: string): void;
  onSubmit(choice: TaskReplyChoice): void;
  onCancel(): void;
}) {
  const either = eitherDecision && deciding !== "answer" && deciding !== "discuss";
  const coarsePointer = useCoarsePointer();
  const composition = useCompositionTracker();
  const form = useRef<HTMLDivElement>(null);
  const field = useRef<HTMLTextAreaElement>(null);
  // Focused without the browser's own scrolling, which would come before it is settled where the reply stands.
  useLayoutEffect(() => field.current?.focus({ preventScroll: true }), []);
  useLayoutEffect(() => keepReply(form.current, { pinned, alone }), [pinned, alone]);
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
    <div ref={form} data-request-reply className="mt-2.5 scroll-my-3">
      <textarea
        ref={field}
        rows={2}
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
      <div className="mt-2 flex flex-wrap items-center gap-2">
        {either ? (
          <>
            <button type="button" data-send-decision className={ANSWER_BUTTON} disabled={!canSubmit} onClick={() => onSubmit("approve")}>
              Approve
            </button>
            <button type="button" data-send-decision className={DECLINE_BUTTON} disabled={!canSubmit} onClick={() => onSubmit("decline")}>
              Decline
            </button>
            <button type="button" data-send-decision className={DECLINE_BUTTON} disabled={!canSubmit || note.trim() === ""} onClick={() => onSubmit("discuss")}>
              Send back for discussion
            </button>
          </>
        ) : (
          <button
            type="button"
            data-send-decision
            className={deciding === "decline" || deciding === "discuss" ? DECLINE_BUTTON : ANSWER_BUTTON}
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

/** How the one thing `task` asks (`asksOf`) begins, in two lines. */
export function FoldedRequest({ task }: { readonly task: TaskDto }) {
  const { me } = useSession();
  const yours = waitsOnMeNow(task, me.handle);
  const text = task.waiting_note?.trim() ?? "";
  const [question, ...more] = task.waiting_on === "answer" ? (task.waiting_questions ?? []) : [];
  const only = more.length === 0 ? question : undefined;
  if (!only && text === "") return null;
  return (
    <div className="request-prose mt-1 line-clamp-2">
      {only ? <QuestionTitle question={only} yours={yours} /> : <RequestText task={task} text={text} requestLead youDot={yours} />}
    </div>
  );
}

type Variant = "banner" | "card" | "under" | "phone" | "dock" | "board";

/** One thing a Task asks (`asksOf`), with what answers it. */
export function TaskWaitingBox({
  task,
  variant,
  stacked,
}: {
  readonly task: TaskDto;
  /** Both the Board and the "All context" dock show the request above these controls. `under` has its frame around it. */
  readonly variant: Variant;
  /** Among others the Task asks, which scroll together: only the first says the Task's title, and none is pinned while a reply is written. */
  readonly stacked?: { readonly first: boolean; readonly writing: boolean } | undefined;
}) {
  const { busy, mayDecide, answerable, deciding, note, setDeciding: decide, setNote: write, send } = useAskActions(task);
  const [changes, noteChange] = useReaderChanges();
  const setDeciding = useCallback((choice: TaskReplyChoice | undefined): void => {
    noteChange();
    decide(choice);
  }, [decide, noteChange]);
  const setNote = (next: string): void => {
    noteChange();
    write(next);
  };
  const onSubmitDecision = (choice: TaskReplyChoice): void => void send(choice);
  const request = requestKeyForTask(task);
  const { me, taskDrafts } = useSession();
  const phone = variant === "phone";
  const compact = useCompactViewport();
  // Beside the Board or a channel and on the Task's page: as it opened, however the window changes under the reader.
  const [wide] = useState(!compact && (variant === "banner" || variant === "card"));
  const hasDecisionControls = mayDecide || answerable;
  const approval = task.waiting_on === "approval";
  const options = offeredOptions(task, { answerable, mayDecide });
  // Several questions asked at once (T-473): the one asked answers them on the card; anyone else may look at them.
  const questions = task.waiting_on === "answer" ? (task.waiting_questions ?? []) : [];
  // On a phone a long request opens folded, so the Task's own conversation stays in view (T-711). On a wider screen only
  // one that leaves the conversation too little does, and "Show less" folds any (T-2051).
  // Long as written, even where ready answers have it shown whole.
  const long = useMemo(() => splitWaitingPrompt(task.waiting_note, { whole: false }).hasMore, [task.waiting_note]);
  const foldable = canFold({ long, questions: questions.length, options });
  // Few words can take much room too, such as three long ready answers in a narrow pane.
  const [tall, setTall] = useState(false);
  const folds = hasDecisionControls && (phone || wide) && (foldable || tall);
  const picked = taskDrafts.get(task.ref, request).picks !== undefined;
  // A phone's folded card opens where a reply was already begun on it: a reply box opened from elsewhere, or answers
  // picked on its questions (after a reload too). A wide one is open until it proves too tall.
  const [toggledFor, setToggledFor] = useState<string | null>(() =>
    folds && (wide || (deciding !== undefined && !stacked) || picked) ? request : null,
  );
  const toggleFor = (next: string | null): void => {
    noteChange();
    setToggledFor(next);
  };
  const [seenDeciding, setSeenDeciding] = useState(deciding);
  // A reply begun beside other requests stays open as it is once this is the only one left.
  const [begunBeside, setBegunBeside] = useState(deciding !== undefined && stacked !== undefined);
  // The answer controls stay after Later, and on an approval asked of someone else. The red dot does not.
  const waitsNow = waitsOnMeNow(task, me.handle);
  const toggled = toggledFor !== null && toggledFor === request;
  const immediate = mayDecide && approvesImmediately(task, note);
  const asksQuestions = questions.length > 0;
  const question = questions.length === 1 ? questions[0] : undefined;
  const whole = approval || options.length > 0;
  const prompt = useMemo(() => splitWaitingPrompt(task.waiting_note, { whole }), [task.waiting_note, whole]);
  // Choosing a reply opens a folded card; "Show less" folds it again, the reply kept, until it is opened again. On a phone,
  // beside others, it folds the card instead: how the request begins stays in sight above the reply and the keyboard. An
  // approval stays open: nothing sends a decision from a card that shows only part of what it decides.
  if (deciding !== seenDeciding) {
    setSeenDeciding(deciding);
    setBegunBeside(deciding !== undefined && stacked !== undefined);
    if (folds && deciding !== undefined) setToggledFor(phone && stacked && !approval ? null : request);
  }
  const expanded = folds ? toggled : hasDecisionControls ? !toggled : toggled;
  const folded = folds && !expanded;
  const writingFolded = phone && folded && !approval && deciding !== undefined && (stacked !== undefined || begunBeside);
  const guard = useRequestGuard(JSON.stringify([task.ref, request, folded, deciding]), request);
  const cardRef = useRef<HTMLDivElement>(null);
  const settled = useRef(false);
  // Before it is drawn, and only once: what comes later, such as another request, another height or Later, folds nothing
  // the reader may be reading. A reply begun here or elsewhere keeps it open.
  useLayoutEffect(() => {
    if (settled.current) return;
    settled.current = true;
    if (!wide || !hasDecisionControls) return;
    const begun = taskDrafts.takeOpening(task.ref, request) || deciding !== undefined || picked || note !== "";
    if (!cardRef.current || !crowdsMessages(cardRef.current, { beside: foldable })) return;
    setTall(true);
    setToggledFor(begun ? request : null);
  });
  // An answer on its way is known only to what sent it, so that stays until the answer is in or has failed.
  const [sending, setSending] = useState(false);
  // The button pressed goes as the card folds or opens: the focus it had goes to the one that undoes it.
  const foldButton = useRef<HTMLButtonElement>(null);
  const openButton = useRef<HTMLButtonElement>(null);
  const hadFocus = useRef(false);
  const holdFocus = ({ currentTarget }: MouseEvent): void => {
    hadFocus.current = currentTarget === document.activeElement;
  };
  useLayoutEffect(() => {
    if (!hadFocus.current) return;
    hadFocus.current = false;
    // A reply that opened has taken it.
    if (!cardRef.current?.contains(document.activeElement)) (folded ? openButton : foldButton).current?.focus({ preventScroll: true });
  }, [folded]);
  const heading = waitingHeading(task);
  const shownText = expanded ? prompt.full : prompt.headline;
  const board = variant === "board";
  const controlsOnly = board || variant === "dock";
  const isBanner = variant === "banner" || phone;
  const headRef = useRef<HTMLDivElement>(null);
  usePinnedRequest(headRef, isBanner && stacked?.writing !== true, `${request} ${deciding ?? ""}`);
  const setPinned = useContext(SetPinnedRequest);
  useLayoutEffect(() => {
    if (!setPinned || controlsOnly || !hasDecisionControls || folded || !task.waiting_event_id ||
        !shownText || shownText !== prompt.full) return;
    const id = task.waiting_event_id;
    setPinned(id, shownText);
    return () => setPinned(id, undefined);
  }, [setPinned, controlsOnly, hasDecisionControls, folded, task.waiting_event_id, shownText, prompt.full]);
  // On the Task's page the message box below already asks a follow-up; taking the request to its Home is one tap here.
  const elsewhere = useDiscussElsewhere(task);
  const discussHere = (variant === "card" || variant === "under" || isBanner) && hasDecisionControls && elsewhere !== undefined;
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

  // One folded away is not what Escape is meant for.
  useEscapeLayer(hasDecisionControls && deciding !== undefined && !busy && (!folded || writingFolded), cancelDecision, "overlay");

  useLayoutEffect(() => {
    if (!hasDecisionControls || deciding !== undefined || pendingFocusChoiceRef.current === undefined) {
      return;
    }
    const target = decisionButtonRefs.current[pendingFocusChoiceRef.current];
    pendingFocusChoiceRef.current = undefined;
    target?.focus({ preventScroll: true });
  }, [hasDecisionControls, deciding]);

  const openFolded = (event: MouseEvent): void => {
    holdFocus(event);
    // A plain question opens straight to its answer box; anything else opens to read and choose.
    toggleFor(request);
    if (deciding === undefined && answerable && options.length === 0 && !asksQuestions) setDeciding("answer");
  };

  /** Above a Task's messages, on the page and on a phone. */
  const pinned = `mx-3 text-sm text-ink-900 dark:text-ink-100 ${
    hasDecisionControls ? QUESTION_BOX.frame : "bg-ink-50/70 dark:bg-ink-800/60"
  }`;

  const head = (
    <>
      {isBanner && hasDecisionControls && stacked?.first !== false && (
        <div className={`mb-1.5 flex gap-2 ${phone ? "items-center" : "items-start"}`}>
          <h2
            title={phone ? task.title : undefined}
            className={`min-w-0 flex-1 title-type text-[15px] leading-tight ${phone ? "truncate" : "break-words"}`}
          >
            {task.title}
          </h2>
          {phone && <ReferencesChip refText={task.ref} variant="compact" />}
        </div>
      )}
      {!controlsOnly && (
      <div className="flex flex-wrap items-baseline justify-between gap-x-2 gap-y-0.5">
        <p className={`min-w-0 text-[13px] break-words font-semibold ${hasDecisionControls ? "text-you" : "text-ink-700 dark:text-ink-200"}`}>
          <Icon name="thread" className="mr-1 inline size-3.5 align-[-2px]" />
          <WhoText text={heading} />
          {task.waiting_since !== null && (
            <span className="text-xs font-normal text-ink-500 dark:text-ink-400">
              {" · "}
              <time className="whitespace-nowrap" dateTime={task.waiting_since}>{formatTime(task.waiting_since)}</time>
            </span>
          )}
        </p>
        <span className="ml-auto" />
        {task.waiting_note !== null && <AllContextButton task={task} className="-my-1 last:-mr-2" />}
        {(folds ? expanded || writingFolded : prompt.hasMore && (deciding !== undefined || hasDecisionControls)) && (
          <button
            ref={foldButton}
            type="button"
            aria-expanded={expanded}
            disabled={folds && (busy || sending)}
            onClick={(event) => {
              if (folds) holdFocus(event);
              toggleFor(toggled ? null : request);
            }}
            className={LINK_BUTTON}
          >
            {expanded ? "Show less" : "Show full request"}
          </button>
        )}
      </div>
      )}
    </>
  );

  const form = deciding !== undefined && (
    <TaskDecisionForm
      deciding={deciding}
      note={note}
      busy={busy}
      eitherDecision={mayDecide && options.length > 0}
      pinned={isBanner || variant === "card"}
      alone={!stacked}
      onChangeNote={setNote}
      onSubmit={onSubmitDecision}
      onCancel={cancelDecision}
    />
  );

  const body = folded ? (
    <>
      {/* Fold visually so links and references still belong to the complete Markdown document. */}
      <FoldedRequest task={task} />
      {writingFolded ? form : (
        <div className="mt-2 flex flex-wrap items-center gap-2">
          <button ref={openButton} type="button" aria-expanded={false} className={ANSWER_BUTTON} disabled={busy} onClick={openFolded}>
            {asksQuestions ? answerButtonLabel(questions.length) : mayDecide ? "Decide…" : "Answer…"}
          </button>
          {discussButton}
        </div>
      )}
    </>
  ) : (
    <>
      {!board && question && <QuestionTitle question={question} yours={waitsNow} />}
      {shownText !== null && !controlsOnly && (
        <div className="request-prose mt-1">
          <RequestText task={task} chat text={shownText} requestLead={!asksQuestions && hasDecisionControls} youDot={!asksQuestions && waitsNow} tldr={!hasDecisionControls} />
        </div>
      )}
      {board && mayDecide && deciding === undefined && note === "" && options.length > 0 && (
        <p className="mb-1.5 text-xs text-ink-500 dark:text-ink-400">Preset decisions take effect immediately.</p>
      )}
      {asksQuestions && deciding === undefined && (
        <QuestionCardForm task={task} questions={questions} answerable={answerable} disabled={busy} onAnswerInWords={() => setDeciding("answer")} onSending={setSending} />
      )}
      {form || (
        (mayDecide || (prompt.hasMore && !hasDecisionControls) || (answerable && !asksQuestions) || discussHere) && (
          <div data-request-actions={controlsOnly || asksQuestions ? undefined : ""} className={`${board ? "" : "mt-2.5"} flex flex-wrap items-center gap-2`}>
            {options.length > 0 && (
              <WaitingOptionButtons
                task={task}
                options={options}
                disabled={busy}
                otherRef={(node) => {
                  decisionButtonRefs.current[answerable ? "answer" : "approve"] = node;
                }}
                onOther={() => setDeciding(answerable ? "answer" : "approve")}
                onSending={setSending}
              />
            )}
            {answerable && options.length === 0 && !asksQuestions && (
              <button
                ref={(node) => {
                  decisionButtonRefs.current.answer = node;
                }}
                type="button"
                className={ANSWER_BUTTON}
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
                    className={ANSWER_BUTTON}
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
                  className={immediate ? QUIET_BUTTON : ANSWER_BUTTON}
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
                  className={DECLINE_BUTTON}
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
                onClick={() => toggleFor(toggled ? null : request)}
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
      ref={cardRef}
      {...guard}
      data-task-waiting={task.ref}
      data-request-card={request ?? ""}
      data-reader-changes={changes}
      data-folded={folds ? String(folded) : undefined}
      className={
        board || variant === "under"
          ? "text-sm"
          : variant === "dock"
          ? // Under All context, whose height follows what it holds on a wide screen: a share of the window, not of the view.
            // The dialog is its frame, so it has the dark line on its open side only.
            "max-h-[calc(var(--app-height,100dvh)*0.45)] shrink-0 overflow-y-auto border-t-2 border-line px-4 py-3 text-sm"
          : isBanner
          ? // As tall as what it says: the column it stands in keeps some of the messages in view, and it scrolls only past that.
            // Beside others, that column scrolls them together.
            `${hasDecisionControls || stacked ? "" : "max-h-[calc(var(--app-height,100dvh)*0.46)]"} ${stacked ? "shrink-0" : "min-h-0 overflow-y-auto overscroll-contain"} px-3 pt-2.5 pb-3 sm:px-4 ${pinned}`
          : `mt-3 ${hasDecisionControls ? QUESTION_BOX.yours : QUESTION_BOX.others}`
      }
    >
      {isBanner ? <div ref={headRef} data-request-heading className={`-mt-2.5 pt-2.5 ${PINNED_HEADING} data-in-view:-top-2.5`}>{head}</div> : head}
      {body}
      {variant === "dock" && <DecisionDiscuss key={request} task={task} />}
    </div>
  );
}

/**
 * What a Task asks, a card for each, the oldest first: those the reader can answer, then the rest. Each is answered on
 * its own and stays as it is while another is. One alone looks as it always has.
 */
export function TaskRequests({ asks, variant }: { readonly asks: readonly TaskDto[]; readonly variant: Extract<Variant, "banner" | "card" | "phone"> }) {
  const { me, taskDrafts } = useSession();
  const list = useRef<HTMLDivElement>(null);
  const guard = useRequestsGuard(list);
  const ref = asks[0]?.ref ?? "";
  const subscribe = useCallback((notify: () => void) => taskDrafts.subscribe(ref, notify), [taskDrafts, ref]);
  const writing = useSyncExternalStore(subscribe, () => asks.some((ask) => taskDrafts.get(ref, requestKeyForTask(ask)).decision !== undefined));
  const several = asks.length > 1;
  const ordered = [...asks.filter((ask) => mayReply(ask, me.handle)), ...asks.filter((ask) => !mayReply(ask, me.handle))];
  const pinned = variant !== "card";
  return (
    <div ref={list} {...guard} data-task-requests={asks.length} className={pinned ? `flex min-h-0 flex-col ${several ? "gap-2 overflow-y-auto overscroll-contain" : ""}` : undefined}>
      {ordered.map((ask, index) => (
        <TaskWaitingBox key={requestKeyForTask(ask)} task={ask} variant={variant} stacked={several ? { first: index === 0, writing } : undefined} />
      ))}
    </div>
  );
}
