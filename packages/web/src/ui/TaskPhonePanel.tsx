/**
 * A Task's page (`#/t/T-n`) on a phone. The whole overview pinned above the messages would take half the screen, and
 * nearly all of it once the keyboard is up, so a phone pins only one line (status and title) or, when the Task
 * waits for the signed-in person, the question and title together; the overview itself scrolls away at the top of the
 * messages, as in the Task pane beside the board.
 */
import { useState } from "react";

import { statusLabel } from "../tasks/board.ts";
import { CHIP, TONE } from "./bits.tsx";
import { openMentionsInLinks } from "./openMentions.ts";
import { ReferencesChip } from "./References.tsx";
import { TASK_STATUS_TONE, TaskOverview, useTaskActions } from "./TaskPanel.tsx";
import { useTaskStage } from "./TaskStage.tsx";
import { TaskWaitingBox } from "./TaskWaitingBox.tsx";

/** Pinned above a phone's Task messages: the full request when asked, otherwise a compact strip. */
export function TaskPhoneStrip({ taskRef }: { readonly taskRef: string }) {
  const { task, busy, mayDecide, answerable, deciding, note, asking, setDeciding, setNote, change } = useTaskActions(taskRef);
  // The one line says the step it is at (T-918); the whole line of steps is in the overview atop the messages.
  const step = useTaskStage(task)?.at;
  if (task === undefined) return null;
  const showWaiting = task.status === "waiting" && !asking && (task.waiting_note !== null || mayDecide || answerable);
  return (
    <section aria-label={`Task ${task.ref}`} className="shrink-0">
      {!(mayDecide || answerable) && (
        <div className="flex min-w-0 shrink-0 items-center gap-2 border-b border-ink-200/80 bg-ink-50/50 px-3 py-1.5 dark:border-ink-800 dark:bg-ink-900/50">
          <span className={`${CHIP} max-w-[55%] min-w-0 shrink-0 ${asking ? TONE.sea : TASK_STATUS_TONE[task.status]}`}><span className="truncate" title={step === undefined ? undefined : statusLabel(task)}>{step?.label ?? statusLabel(task)}</span></span>
          <p title={task.title} className="min-w-0 flex-1 truncate text-xs font-medium text-ink-700 dark:text-ink-300">
            {task.title}
          </p>
          <ReferencesChip refText={task.ref} compact onOpen={() => openMentionsInLinks(task.ref)} />
        </div>
      )}
      {showWaiting && (
        <TaskWaitingBox
          task={task}
          asking={false}
          mayDecide={mayDecide}
          answerable={answerable}
          deciding={deciding}
          note={note}
          busy={busy}
          setDeciding={setDeciding}
          setNote={setNote}
          onSubmitDecision={(choice) => void change(choice)}
          variant="phone"
        />
      )}
    </section>
  );
}

/** The Task's overview at the top of a phone's Task messages, scrolling away with them. */
export function TaskPhoneOverview({ taskRef }: { readonly taskRef: string }) {
  const actions = useTaskActions(taskRef);
  const [askOpen, setAskOpen] = useState(false);
  if (actions.task === undefined) return null;
  return (
    <TaskOverview
      actions={actions}
      askOpen={askOpen}
      onToggleAsk={() => setAskOpen((now) => !now)}
      onCloseAsk={() => setAskOpen(false)}
      inSidebar
    />
  );
}
