import { useQueryClient } from "@tanstack/react-query";
import { useState, type MouseEvent, type Ref } from "react";

import type { TaskDto, TaskResponse, TaskWaitingOption } from "@pier/shared/protocol";
import { ANSWER_BUTTON, ANSWER_GRID, OptionRow, DECLINE_BUTTON, QUIET_BUTTON, SendsAtOnce } from "@pier/design/bits";
import { reportFailure } from "@pier/design/kit";

import { keepingDocChanges } from "../docs/docChangeLine.ts";
import { requestKeyForTask } from "../tasks/waitingPrompt.ts";
import { optionLabel } from "../tasks/waitingOptions.ts";
import { queryPrefix } from "../sync/queryRefresh.ts";
import { useAskDraft } from "./askDraft.ts";
import { messageOf, useSession } from "./session.ts";

/**
 * One tap answers with the option's text, or approves or declines with it as the note; "Other…" after them is for the
 * reader's own words. Each names the question it was shown for: asked again since, the server refuses it, and nothing is
 * decided on a request not seen. An approval uses a solid button and a refusal uses an outline. Decisions join the wrapping
 * row they are put in, so that what else can be done shares their line.
 */
export function WaitingOptionButtons({
  task,
  options,
  disabled = false,
  otherRef,
  onOther,
  onSending,
}: {
  readonly task: TaskDto;
  readonly options: readonly TaskWaitingOption[];
  readonly disabled?: boolean;
  readonly otherRef?: Ref<HTMLButtonElement> | undefined;
  onOther(event: MouseEvent<HTMLButtonElement>): void;
  /** While an answer is on its way, these must stay: they alone know that it is. */
  onSending?: ((sending: boolean) => void) | undefined;
}) {
  const { api, taskDrafts, refreshAfterMutation, fromKept = false } = useSession();
  const queries = useQueryClient();
  const [sending, setSending] = useState<string | undefined>(undefined);
  // The activity list may still have the old row after the answer is accepted.
  const [answered, setAnswered] = useState<string>();
  const request = requestKeyForTask(task);
  const question = JSON.stringify([task.ref, request]);
  const locked = disabled || fromKept || sending !== undefined || answered === question;
  // A preset would replace the note, including a condition collapsed with Escape on another view.
  const hasNote = useAskDraft(task, request).note !== "" && task.waiting_on === "approval";
  if (options.length === 0) return null;

  const choose = async (option: TaskWaitingOption): Promise<void> => {
    setSending(option.text);
    onSending?.(true);
    const asked = task.waiting_event_id === null ? {} : { waiting_event_id: task.waiting_event_id };
    try {
      const changed =
        option.decision === undefined
          ? await api.answerTask(task.ref, { answer: option.text, ...asked })
          : await api.decideTask(task.ref, option.decision === "approved" ? "approve" : "decline", { note: option.text, ...asked });
      setAnswered(question);
      queries.setQueryData<TaskResponse>(["tasks", "one", task.ref], keepingDocChanges(changed));
      taskDrafts.clearDecision(task.ref, request);
      void refreshAfterMutation(queryPrefix("tasks"), queryPrefix("inbox"));
    } catch (error) {
      reportFailure(`${task.ref} was not answered`, messageOf(error));
      void refreshAfterMutation(queryPrefix("tasks"));
    }
    setSending(undefined);
    onSending?.(false);
  };

  const tap = (option: TaskWaitingOption) => ({
    "data-waiting-option": option.decision ?? "answer",
    title: optionLabel(option),
    "aria-label": optionLabel(option),
    "aria-busy": sending === option.text,
    disabled: locked || hasNote,
    onClick: (event: MouseEvent<HTMLButtonElement>) => {
      event.stopPropagation();
      void choose(option);
    },
  });
  // A request offers answers or decisions, never both.
  if (options.every((option) => option.decision === undefined)) {
    return (
      <div className={ANSWER_GRID}>
        <SendsAtOnce />
        {options.map((option) => (
          <OptionRow key={JSON.stringify([task.waiting_event_id, option.text])} tap="send" text={option.text} detail={option.detail} {...tap(option)} />
        ))}
        <OptionRow ref={otherRef} tap="open" text="Other…" disabled={locked} onClick={onOther} />
      </div>
    );
  }
  return (
    <>
      {options.map((option) => (
        <button
          key={JSON.stringify([task.waiting_event_id, option.text])}
          type="button"
          className={option.decision === "approved" ? ANSWER_BUTTON : DECLINE_BUTTON}
          {...tap(option)}
        >
          {optionLabel(option)}
        </button>
      ))}
      {hasNote && <span className="text-xs">Open Other… to review or clear your saved note.</span>}
      <button ref={otherRef} type="button" className={QUIET_BUTTON} disabled={locked} onClick={onOther}>
        Other…
      </button>
    </>
  );
}
