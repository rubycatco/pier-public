/**
 * A Doc's progress (T-593): the Tasks labelled `outcome=<the Doc>`, as `tasks/outcome.ts` sums them up, above the
 * Doc's text. Shown only when there are some; whether the goal is reached is the Doc's own status line.
 */

import { useState } from "react";

import { hashForBoard, hashForDocLinks, switchViewOnClick } from "../routes.ts";
import { decisionsLabel, outcomeLine, outcomeSummary, OUTCOME_ROWS_SHOWN, waitsLabel, type OutcomeRow } from "@pier/shared/protocol";
import { CHIP, REF, TONE } from "./bits.tsx";
import { formatFullDateTime } from "../time.ts";
import { useDisplayTimeZone, useOutcomeTasks, useSession } from "./session.ts";
import { TASK_STATUS_TONE } from "./TaskPanel.tsx";
import { PlaceLink, TaskLink } from "./TaskLink.tsx";
import { Who } from "./Who.tsx";

const MUTED = "text-ink-500 dark:text-ink-400";

const RELEASE_TEXT = { listed: " · on this server", unlisted: " · not in this build" } as const;

function Row({ row, me, timeZone }: { readonly row: OutcomeRow; readonly me: string; readonly timeZone: string }) {
  const { task } = row;
  const decided = decisionsLabel(row.decisions);
  const decisionsTitle = row.decisions
    .map((each) => `${each.decision} by ${each.decided_by} at ${formatFullDateTime(each.decided_at, timeZone)}${each.request === null ? "" : `: ${each.request.split("\n")[0]}`}`)
    .join("\n");
  return (
    <li data-outcome-task={task.ref} className="flex min-w-0 flex-col gap-0.5 py-1.5">
      <div className="flex min-w-0 items-center gap-1.5">
        <TaskLink taskRef={task.ref} className={`${REF} hover:border-ink-500`} />
        <span className={`${CHIP} shrink-0 ${TASK_STATUS_TONE[task.status]}`}>{task.status.replace("_", " ")}</span>
        <span className="min-w-0 truncate text-ink-800 dark:text-ink-100" title={task.title}>
          {task.title}
        </span>
      </div>
      <div className={`flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 text-xs ${MUTED}`}>
        {task.assignee !== null && <Who handle={task.assignee} />}
        {row.waits !== undefined && (
          <span className={row.group === "you" ? "font-medium text-amber-700 dark:text-amber-300" : undefined} title={row.waits.note ?? undefined}>
            {waitsLabel(row.waits, me)}
          </span>
        )}
        {row.heldUpBy.length > 0 && <span>held up by {row.heldUpBy.join(", ")}</span>}
        {row.prs.map((pr) =>
          pr.url === null ? (
            <span key={pr.name} className={`${CHIP} ${TONE.neutral}`}>{pr.name}</span>
          ) : (
            <a key={pr.name} href={pr.url} target="_blank" rel="noreferrer" className={`${CHIP} ${pr.state === "merged" ? TONE.emerald : TONE.sea}`}>
              {pr.name} {pr.state}
              {pr.release === undefined ? "" : RELEASE_TEXT[pr.release]}
            </a>
          ),
        )}
        {decided !== null && <span title={decisionsTitle}>{decided}</span>}
      </div>
    </li>
  );
}

export function OutcomeProgress({ docRef }: { readonly docRef: string }) {
  const { me } = useSession();
  const { effective: timeZone } = useDisplayTimeZone();
  const tasks = useOutcomeTasks(docRef);
  const [all, setAll] = useState(false);
  if (tasks.error !== null) {
    return <p className={`mx-auto mb-4 max-w-[51rem] text-xs ${MUTED}`}>The progress of {docRef} could not be read.</p>;
  }
  const found = tasks.data?.tasks;
  if (found === undefined || found.length === 0) return null;
  const summary = outcomeSummary(found, me.handle, tasks.data?.truncated === true);
  const shown = all ? summary.rows : summary.rows.slice(0, OUTCOME_ROWS_SHOWN);
  return (
    <section
      aria-label={`Progress of ${docRef}`}
      data-outcome-progress={docRef}
      className="mx-auto mb-4 max-w-[51rem] rounded-lg bg-ink-50/70 px-3 py-2 font-sans ring-1 ring-ink-200 dark:bg-ink-800/40 dark:ring-ink-700"
    >
      <div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1">
        <h2 className="text-xs font-semibold tracking-wide text-ink-600 uppercase dark:text-ink-300">Progress</h2>
        <span className="flex gap-3">
          <PlaceLink href={hashForBoard(undefined, docRef)} className={`text-xs ${MUTED} underline underline-offset-2 hover:text-ink-800 dark:hover:text-ink-100`}>
            Board
          </PlaceLink>
          <a
            href={hashForDocLinks(docRef)}
            onClick={switchViewOnClick(hashForDocLinks(docRef))}
            className={`text-xs ${MUTED} underline underline-offset-2 hover:text-ink-800 dark:hover:text-ink-100`}
          >
            Map
          </a>
        </span>
      </div>
      <p data-outcome-line className="mt-0.5 text-sm text-ink-800 dark:text-ink-100">
        {outcomeLine(summary)}
      </p>
      <ul className="mt-1 divide-y divide-ink-200/70 dark:divide-ink-700/70">
        {shown.map((row) => (
          <Row key={row.task.ref} row={row} me={me.handle} timeZone={timeZone} />
        ))}
      </ul>
      {summary.rows.length > OUTCOME_ROWS_SHOWN && (
        <button type="button" onClick={() => setAll((now) => !now)} className={`mt-1 text-xs ${MUTED} underline underline-offset-2`}>
          {all ? "Show fewer" : `Show all ${summary.rows.length}`}
        </button>
      )}
      <p className={`mt-1 text-xs ${MUTED}`}>
        Tasks labelled <code>outcome={docRef}</code>. Whether the goal is reached is for the Doc to say.
      </p>
    </section>
  );
}
