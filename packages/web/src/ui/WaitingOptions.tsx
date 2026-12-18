import { useQueryClient } from "@tanstack/react-query";
import { useState } from "react";

import type { TaskDto, TaskResponse, TaskWaitingOption } from "@pier/shared/protocol";

import { requestKeyForTask } from "../tasks/waitingPrompt.ts";
import { optionLabel } from "../tasks/waitingOptions.ts";
import { Icon, OUTLINE_BUTTON, PRIMARY_BUTTON } from "./bits.tsx";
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

  const size = compact ? " px-2.5 py-1 text-xs" : "";
  return (
    <>
      {options.map((option) => {
        const declines = option.decision === "declined";
        const approves = option.decision === "approved";
        const style = approves
          ? PRIMARY_BUTTON
          : declines
            ? OUTLINE_BUTTON
            : `${OUTLINE_BUTTON} border-ink-300 font-semibold dark:border-ink-500/70 dark:bg-ink-950/60 dark:text-ink-50 dark:hover:bg-ink-800`;
        return (
          <button
            key={option.text}
            type="button"
            data-waiting-option={option.decision ?? "answer"}
            title={optionLabel(option)}
            aria-label={optionLabel(option)}
            aria-busy={sending === option.text}
            className={`${style}${size} max-w-full text-left`}
            disabled={disabled || sending !== undefined}
            onClick={(event) => {
              event.stopPropagation();
              void choose(option);
            }}
          >
            {approves && <Icon name="check" className={compact ? "size-3.5" : "size-4"} />}
            {declines && <Icon name="close" className={`${compact ? "size-3.5" : "size-4"} text-red-600 dark:text-red-400`} />}
            {option.detail === undefined ? (
              <span className="min-w-0 break-words">{option.text}</span>
            ) : (
              <span className="flex min-w-0 flex-col items-start">
                <span className="break-words">{option.text}</span>
                <span className="text-[11px] font-normal break-words opacity-70">{option.detail}</span>
              </span>
            )}
            {(approves || declines) && (
              <span aria-hidden="true" className="text-[0.7rem] font-normal uppercase tracking-wide opacity-70">
                {approves ? "Approve" : "Decline"}
              </span>
            )}
          </button>
        );
      })}
    </>
  );
}
