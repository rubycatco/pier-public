import { useQueryClient } from "@tanstack/react-query";
import { useCallback, useState, useSyncExternalStore, type MouseEvent, type Ref } from "react";

import type { TaskDto, TaskResponse, TaskWaitingOption } from "@pier/shared/protocol";

import { requestKeyForTask } from "../tasks/waitingPrompt.ts";
import { optionLabel } from "../tasks/waitingOptions.ts";
import { ANSWER_BUTTON, Icon, OptionLabel, OptionRow, OUTLINE_BUTTON, QUIET_BUTTON, SendsAtOnce } from "./bits.tsx";
import { reportFailure } from "./kit.tsx";
import { messageOf, useSession } from "./session.ts";

/**
 * One tap answers with the option's text, or approves or declines with it as the note; "Other…" after them is for the
 * reader's own words. Each names the question it was shown for: asked again since, the server refuses it, and nothing is
 * decided on a request not seen. Answers are rows one under the other; what approves or declines is a button.
 */
export function WaitingOptionButtons({
  task,
  options,
  disabled = false,
  otherRef,
  onOther,
}: {
  readonly task: TaskDto;
  readonly options: readonly TaskWaitingOption[];
  readonly disabled?: boolean;
  readonly otherRef?: Ref<HTMLButtonElement> | undefined;
  onOther(event: MouseEvent<HTMLButtonElement>): void;
}) {
  const { api, taskDrafts } = useSession();
  const queries = useQueryClient();
  const [sending, setSending] = useState<string | undefined>(undefined);
  // The activity list may still have the old row after the answer is accepted.
  const [answered, setAnswered] = useState<string>();
  const question = JSON.stringify([task.ref, requestKeyForTask(task)]);
  const locked = disabled || sending !== undefined || answered === question;
  const subscribe = useCallback((notify: () => void) => taskDrafts.subscribe(task.ref, notify), [taskDrafts, task.ref]);
  const draft = useSyncExternalStore(subscribe, () => taskDrafts.get(task.ref));
  // A preset would replace the note, including a condition collapsed with Escape on another view.
  const hasNote = task.waiting_on === "approval" && draft.noteRequest === requestKeyForTask(task) && draft.note !== "";
  if (options.length === 0) return null;

  const choose = async (option: TaskWaitingOption): Promise<void> => {
    setSending(option.text);
    const asked = task.waiting_event_id === null ? {} : { waiting_event_id: task.waiting_event_id };
    try {
      const changed =
        option.decision === undefined
          ? await api.answerTask(task.ref, { answer: option.text, ...asked })
          : await api.decideTask(task.ref, option.decision === "approved" ? "approve" : "decline", { note: option.text, ...asked });
      setAnswered(question);
      queries.setQueryData<TaskResponse>(["tasks", "one", task.ref], changed);
      taskDrafts.clearDecision(task.ref, requestKeyForTask(task));
      void queries.invalidateQueries({ queryKey: ["tasks"] });
      void queries.invalidateQueries({ queryKey: ["inbox"] });
    } catch (error) {
      reportFailure(`${task.ref} was not answered`, messageOf(error));
      void queries.invalidateQueries({ queryKey: ["tasks"] });
    }
    setSending(undefined);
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
      <div className="w-full max-w-xl">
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
      {options.map((option) => {
        const approves = option.decision === "approved";
        return (
          <button
            key={JSON.stringify([task.waiting_event_id, option.text])}
            type="button"
            className={`${approves ? ANSWER_BUTTON : OUTLINE_BUTTON} max-w-full`}
            {...tap(option)}
          >
            <Icon name={approves ? "check" : "close"} className="size-3.5" />
            <OptionLabel text={option.text} detail={option.detail} />
            <span aria-hidden="true" className="text-[0.7rem] font-normal uppercase tracking-wide opacity-70">
              {approves ? "Approve" : "Decline"}
            </span>
          </button>
        );
      })}
      {hasNote && <span className="text-xs">Open Other… to review or clear your saved note.</span>}
      <button ref={otherRef} type="button" className={QUIET_BUTTON} disabled={locked} onClick={onOther}>
        Other…
      </button>
    </>
  );
}
