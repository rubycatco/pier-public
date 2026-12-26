/**
 * The controls that answer one thing a Task asks away from its own page: on Decisions, which shows the request beside
 * them (`board`), and under a line of a Doc, with the request itself (`under`).
 */

import { useState, type ReactNode } from "react";

import type { TaskDto } from "@pier/shared/protocol";
import { LINK, OUTLINE_BUTTON } from "@pier/design/bits";

import { asksOf } from "../tasks/asks.ts";
import { requestKeyForTask } from "../tasks/waitingPrompt.ts";
import { mayReply } from "./askActions.ts";
import { useRequestGuard } from "./requestGuard.ts";
import { useSession, useTask } from "./session.ts";
import { TaskLink } from "./TaskLink.tsx";
import { FoldedRequest, TaskWaitingBox } from "./TaskWaitingBox.tsx";

export function CouldNotCheck({ taskRef }: { readonly taskRef: string }) {
  return <TaskLink taskRef={taskRef} className={LINK}>Could not check the request. Open the Task to retry.</TaskLink>;
}

export const Checking = () => <p className="text-sm" role="status">Checking the request…</p>;

/** What stopping or starting a whole computer asks for is decided on the Task, with all it says about it in view. */
export const decidedOnTask = ({ waiting_action: action }: TaskDto): boolean => action?.kind === "pause_runner" || action?.kind === "resume_runner";

export function ReviewOnTask({ taskRef }: { readonly taskRef: string }) {
  return <TaskLink taskRef={taskRef} className={OUTLINE_BUTTON}>Review on Task…</TaskLink>;
}

/** In place of a request that ended while the reader had it open, so that no button there can answer anything. */
export function RequestLeft({ sending, children }: { readonly sending: boolean; readonly children?: ReactNode }) {
  return (
    <>
      <p role="status" className="text-sm">
        {sending ? "Sending your reply…" : "This request no longer waits on you. It may have been answered, withdrawn or put off."}
      </p>
      {!sending && children}
    </>
  );
}

/** `task` is one of `asksOf`. Never mount an auto-focused form from a saved draft until its author chooses to resume it. */
export function TaskReply({ task, variant }: { readonly task: TaskDto; readonly variant: "board" | "under" }) {
  const { me, taskDrafts } = useSession();
  const request = requestKeyForTask(task);
  // The list can be older than the Task. Answer only what it asks now.
  const detail = useTask(task.ref);
  const ask = detail.data && asksOf(detail.data.task).find((each) => requestKeyForTask(each) === request);
  const [resume, setResume] = useState(() => {
    const saved = taskDrafts.get(task.ref, request);
    return saved.decision !== undefined || saved.picks !== undefined || saved.note !== "";
  });
  // The form comes up under the finger that pressed Continue reply: a second tap sends nothing.
  const guard = useRequestGuard(JSON.stringify([request, resume]));
  if (detail.isError) return <CouldNotCheck taskRef={task.ref} />;
  if (!ask || !mayReply(ask, me.handle)) return <Checking />;
  return (
    <div className="contents" {...guard}>
      {resume ? (
        <>
          {/* A Task can ask several things: say which one the reply is to. */}
          {variant === "under" && <div className="mb-2"><FoldedRequest task={ask} /></div>}
          <button type="button" className={OUTLINE_BUTTON} onClick={() => setResume(false)}>Continue reply</button>
        </>
      ) : <TaskWaitingBox task={ask} variant={variant} />}
    </div>
  );
}
