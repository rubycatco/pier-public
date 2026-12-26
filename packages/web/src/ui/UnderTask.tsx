/**
 * A Task that waits on the reader, open under the line of a Doc that names it (T-1725), to be answered without leaving
 * the Doc. It answers what waited when the reader opened it, a card for each thing the Task asked. A request that has
 * ended has no button left, and a new one shows only when asked for, so nothing changes under the finger. What is
 * written is kept with the Task's drafts, for when the panel closes with its line.
 */

import { useEffect, useLayoutEffect, useState, useSyncExternalStore, type ReactNode } from "react";

import { OUTLINE_BUTTON } from "@pier/design/bits";

import type { UnderTaskItem } from "../docs/docUnder.ts";
import { hashForTarget } from "../routes.ts";
import { requestsNow } from "../tasks/requestNow.ts";
import { useSession, useTask } from "./session.ts";
import { Checking, CouldNotCheck, decidedOnTask, RequestLeft, ReviewOnTask, TaskReply } from "./TaskReply.tsx";
import { UnderFrame } from "./UnderFrame.tsx";

const PART = "px-3 py-2.5";

export function UnderTask({ taskRef, requests: clicked, onClose }: UnderTaskItem & { onClose(): void }) {
  const { me, ownReplies } = useSession();
  const [requests, setRequests] = useState(clicked);
  const [openedAt] = useState(() => Date.now());
  const { data, dataUpdatedAt, isError, refetch } = useTask(taskRef);
  // The page may hold a copy from a while ago, such as the one its hover card read.
  useEffect(() => {
    // Put off and brought back, the same request is asked again: a reply sent before no longer counts.
    for (const request of clicked) ownReplies.forgetSent(request);
    void refetch({ cancelRefetch: false });
  }, [clicked, ownReplies, refetch]);
  const own = useSyncExternalStore(ownReplies.subscribe, () => requests.map((request) => ownReplies.get(request)).join());
  const sending = own.includes("sending");
  const task = data?.task;
  const now = task === undefined || dataUpdatedAt < openedAt ? undefined : requestsNow(task, requests, me.handle);
  const waits = now?.waits.map((ask) => ask.waiting_event_id!) ?? [];
  const answered = now !== undefined && waits.length === 0 && !now.later && own.split(",").every((reply) => reply === "sent");
  // While another still waits, one that ended just goes. The last one says that it did, unless the reader answered it here.
  if (waits.length > 0 && waits.length < requests.length) setRequests(waits);
  useLayoutEffect(() => {
    if (answered) onClose();
  }, [answered, onClose]);

  const others = sending ? [] : now?.others ?? [];
  let body: ReactNode;
  if (isError) body = <div className={PART}><CouldNotCheck taskRef={taskRef} /></div>;
  else if (task === undefined || now === undefined) body = <div className={PART}><Checking /></div>;
  else {
    body = (
      <>
        {now.waits.map((ask) => (
          <div key={ask.waiting_event_id} data-under-request={ask.waiting_event_id} className={PART}>
            {decidedOnTask(ask) ? <ReviewOnTask taskRef={taskRef} /> : <TaskReply task={ask} variant="under" />}
          </div>
        ))}
        {others.length > 0 ? (
          <div data-under-request={requests.join()} className={PART}>
            <p role="status">
              {task.waiting_by ?? "The agent"} asks something else {waits.length > 0 ? "too." : "now. This request no longer waits on you."}
            </p>
            <button type="button" className={`${OUTLINE_BUTTON} mt-2`} onClick={() => setRequests([...waits, ...others])}>
              {others.length > 1 ? "Show the new requests" : "Show the new request"}
            </button>
          </div>
        ) : waits.length === 0 && <div className={PART}><RequestLeft sending={sending} /></div>}
      </>
    );
  }

  return (
    <UnderFrame about={taskRef} href={hashForTarget(taskRef)} asks={!isError && waits.length > 0} title={task?.title} onClose={onClose} data-under-task={taskRef}>
      <div className="divide-y divide-hairline">{body}</div>
    </UnderFrame>
  );
}
