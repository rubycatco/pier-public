import { useQueryClient } from "@tanstack/react-query";
import { useCallback, useState, useSyncExternalStore } from "react";

import type { TaskDto, TaskResponse, TaskWaitingOption } from "@pier/shared/protocol";

import { requestKeyForTask } from "../tasks/waitingPrompt.ts";
import { optionLabel } from "../tasks/waitingOptions.ts";
import { Icon, OPTION_BUTTON, OptionLabel, OUTLINE_BUTTON, PRIMARY_BUTTON } from "./bits.tsx";
import { reportFailure } from "./kit.tsx";
import { messageOf, useSession } from "./session.ts";

/**
 * One tap answers with the option's text, or approves or declines with it as the note. Each names the question
 * it was shown for: asked again since, the server refuses it, and nothing is decided on a request not seen.
 */
export function WaitingOptionButtons({
  task,
  options,
  compact = false,
  disabled = false,
}: {
  readonly task: TaskDto;
  readonly options: readonly TaskWaitingOption[];
  readonly compact?: boolean;
  readonly disabled?: boolean;
}) {
  const { api, taskDrafts } = useSession();
  const queries = useQueryClient();
  const [sending, setSending] = useState<string | undefined>(undefined);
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

  return (
    <>
      {options.map((option) => {
        const declines = option.decision === "declined";
        const approves = option.decision === "approved";
        const style = approves ? PRIMARY_BUTTON : declines ? OUTLINE_BUTTON : OPTION_BUTTON;
        return (
          <button
            key={JSON.stringify([task.waiting_event_id, option.text])}
            type="button"
            data-waiting-option={option.decision ?? "answer"}
            title={optionLabel(option)}
            aria-label={optionLabel(option)}
            aria-busy={sending === option.text}
            className={`${style} max-w-full`}
            disabled={disabled || hasNote || sending !== undefined}
            onClick={(event) => {
              event.stopPropagation();
              void choose(option);
            }}
          >
            {approves && <Icon name="check" className={compact ? "size-3.5" : "size-4"} />}
            {declines && <Icon name="close" className={`${compact ? "size-3.5" : "size-4"} text-red-600 dark:text-red-400`} />}
            <OptionLabel text={option.text} detail={option.detail} />
            {(approves || declines) && (
              <span aria-hidden="true" className="text-[0.7rem] font-normal uppercase tracking-wide opacity-70">
                {approves ? "Approve" : "Decline"}
              </span>
            )}
          </button>
        );
      })}
      {hasNote && <span className="text-xs">Open Other… to review or clear your saved note.</span>}
    </>
  );
}
