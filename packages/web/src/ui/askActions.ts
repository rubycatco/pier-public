import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useCallback, useEffect, useState } from "react";

import type { TaskDto, TaskResponse } from "@pier/shared/protocol";
import { reportFailure } from "@pier/design/kit";

import { ApiError } from "../api/client.ts";
import { keepingDocChanges } from "../docs/docChangeLine.ts";
import { replacedRequests } from "../messages/handoff.ts";
import { openTimeline, timelineKey } from "../messages/timelineStore.ts";
import { queryPrefix } from "../sync/queryRefresh.ts";
import { mayAnswer, mayDecideApproval } from "../tasks/board.ts";
import { activeDecisionFor, type TaskReplyChoice } from "../tasks/taskFormDrafts.ts";
import { requestKeyForTask } from "../tasks/waitingPrompt.ts";
import { useAskDraft } from "./askDraft.ts";
import { messageOf, useSession } from "./session.ts";

/** Whether `me` can answer or decide what the Task asks: any of it, or the one thing of one of `asksOf`. */
export const mayReply = (task: TaskDto, me: string): boolean => mayDecideApproval(task) || mayAnswer(task, me);

export interface AskActions {
  readonly busy: boolean;
  readonly mayDecide: boolean;
  readonly answerable: boolean;
  readonly deciding: TaskReplyChoice | undefined;
  readonly note: string;
  setDeciding(choice: TaskReplyChoice | undefined): void;
  setNote(note: string): void;
  send(choice: TaskReplyChoice): Promise<void>;
}

/**
 * The reader's reply to one thing a Task asks: `task` is one of `asksOf`. Its draft, and sending it, are its own, so
 * that nothing here touches what else the Task asks.
 */
export function useAskActions(task: TaskDto): AskActions {
  const { api, me, taskDrafts, refreshAfterMutation, fromKept = false } = useSession();
  const queries = useQueryClient();
  const [busy, setBusy] = useState(false);
  const { ref, waiting_event_id: eventId } = task;
  const request = requestKeyForTask(task);
  const mayDecide = mayDecideApproval(task);
  const answerable = mayAnswer(task, me.handle);
  const { choice: deciding, note } = activeDecisionFor(useAskDraft(task, request), request, mayDecide || answerable);

  // What was begun for a question goes on to the same one put anew. The workroom says for certain whether it was, as
  // far as the page around has loaded it: no draft is given to a question that only came after.
  const workroom = useQuery({ queryKey: timelineKey(ref), queryFn: () => openTimeline(api, ref), enabled: false, staleTime: Infinity, gcTime: 0 }).data?.messages;
  useEffect(() => {
    if (deciding === "answer" && workroom !== undefined) taskDrafts.takeOver(ref, request, replacedRequests(workroom, eventId));
  }, [deciding, workroom, taskDrafts, ref, request, eventId]);

  const send = async (choice: TaskReplyChoice): Promise<void> => {
    setBusy(true);
    const words = note.trim();
    // The reply is to the question shown: asked again since, the server refuses it, and decides nothing.
    const asked = eventId === null ? {} : { waiting_event_id: eventId };
    try {
      const changed =
        choice === "answer" || choice === "discuss"
          ? await api.answerTask(ref, { answer: words, ...asked })
          : await api.decideTask(ref, choice, { ...(words === "" ? {} : { note: words }), ...asked });
      queries.setQueryData<TaskResponse>(["tasks", "one", ref], keepingDocChanges(changed));
      taskDrafts.clearDecision(ref, request);
      void refreshAfterMutation(queryPrefix("tasks"), queryPrefix("inbox"));
    } catch (error) {
      // Keep the draft, but do not leave a stale question on screen while waiting for a socket event.
      if (error instanceof ApiError && error.status === 409) {
        void refreshAfterMutation(queryPrefix("tasks"), queryPrefix("inbox"));
      }
      reportFailure(`${ref} was not changed`, messageOf(error));
    }
    setBusy(false);
  };

  return {
    busy: busy || fromKept, mayDecide, answerable, deciding, note, send,
    setDeciding: useCallback((choice: TaskReplyChoice | undefined) => taskDrafts.chooseDecision(ref, choice, request), [taskDrafts, ref, request]),
    setNote: useCallback((next: string) => taskDrafts.writeNote(ref, next, request), [taskDrafts, ref, request]),
  };
}
