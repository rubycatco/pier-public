import { useQuery } from "@tanstack/react-query";
import { useContext, useMemo, useState, type ReactNode } from "react";

import { groupTaskView, parseTaskView, TASK_VIEW_LIMIT, type TaskDto, type TaskView } from "@pier/shared/protocol";
import { ALERT_TEXT, segmentClass, SEGMENT_GROUP } from "@pier/design/bits";

import { hashForTarget, navigateHash } from "../routes.ts";
import { LIVE_QUERY_STALE_TIME } from "../sync/queryRefresh.ts";
import { cardFor } from "../tasks/board.ts";
import { Card } from "../ui/BoardCard.tsx";
import { PaneContext, widePaneLayout } from "../ui/PaneContext.ts";
import { messageOf, useDisplayTimeZone, useNow, useSession } from "../ui/session.ts";
import { useLiveWork } from "../ui/useLiveWork.ts";

/**
 * A `pier-view` block (T-705; `taskView.ts` in the shared protocol) shown as the Tasks it selects,
 * live, in Board cards that answer nothing: a Task is answered on its own page. What is wrong with the block, or
 * that nothing matches, is said under its source. Notes go after the code, never before it: text before the code
 * in the block would shift every quote of its source (`docSelection.ts`). `code` is the block as code.
 */
export function TaskViewFigure({ source, code }: { readonly source: string; readonly code: ReactNode }) {
  const parsed = useMemo(() => parseTaskView(source), [source]);
  const [showSource, setShowSource] = useState(false);
  if (!parsed.ok) return <Noted code={code} note={parsed.message} tone="error" />;
  return <LiveView view={parsed.view} code={code} showSource={showSource} onShowSource={setShowSource} />;
}

function LiveView({
  view,
  code,
  showSource,
  onShowSource,
}: {
  readonly view: TaskView;
  readonly code: ReactNode;
  readonly showSource: boolean;
  onShowSource(show: boolean): void;
}) {
  const { api } = useSession();
  // Under `["tasks", ...]`, so a change to any Task reads it again, as the Board's lists are.
  const tasks = useQuery({ queryKey: ["tasks", "view", view.query], queryFn: () => api.taskView(view.query), staleTime: LIVE_QUERY_STALE_TIME });
  if (tasks.error !== null) {
    const message = messageOf(tasks.error);
    return <Noted code={code} note={view.filterLine === undefined ? message : `Line ${view.filterLine} (filter): ${message}`} tone="error" />;
  }
  if (tasks.data?.tasks.length === 0) return <Noted code={code} note="No Tasks match this view." tone="quiet" />;
  return (
    <figure className="task-view" data-task-view-block>
      <div className={`${SEGMENT_GROUP} mb-1.5`} role="group" aria-label="Show Task view as">
        {/* Labels drawn from data-label (index.css), as an html block's: text here would be part of the block when a passage of its source is quoted. */}
        <button type="button" aria-label="Live" data-label="Live" aria-pressed={!showSource} className={`html-block-mode ${segmentClass(!showSource)}`} onClick={() => onShowSource(false)} />
        <button type="button" aria-label="Source" data-label="Source" aria-pressed={showSource} className={`html-block-mode ${segmentClass(showSource)}`} onClick={() => onShowSource(true)} />
      </div>
      {showSource ? (
        code
      ) : tasks.data === undefined ? (
        <p data-task-view className="text-sm text-ink-500 dark:text-ink-300">Loading Tasks…</p>
      ) : (
        <Groups view={view} tasks={tasks.data.tasks} truncated={tasks.data.truncated} />
      )}
    </figure>
  );
}

/** The block's source with a line under it. */
function Noted({ code, note, tone }: { readonly code: ReactNode; readonly note: string; readonly tone: "error" | "quiet" }) {
  return (
    <figure className="task-view" data-task-view-block>
      {code}
      <p data-task-view className={`mt-1 text-sm ${tone === "error" ? ALERT_TEXT : "text-ink-500 dark:text-ink-300"}`}>
        {note}
      </p>
    </figure>
  );
}

function Groups({ view, tasks, truncated }: { readonly view: TaskView; readonly tasks: readonly TaskDto[]; readonly truncated: boolean }) {
  const { me } = useSession();
  const { sources, agents } = useLiveWork();
  const now = useNow(true);
  const { effective: displayTimeZone } = useDisplayTimeZone();
  const pane = useContext(PaneContext);
  const groups = useMemo(() => groupTaskView(tasks, view), [tasks, view]);
  const wakes = sources.wakes;
  const open = (ref: string, opener?: HTMLElement | null): void => {
    const hash = hashForTarget(ref);
    if (pane !== null && widePaneLayout()) pane.show(hash, opener ?? undefined);
    else navigateHash(hash);
  };
  const columns = view.layout === "columns";
  // The list clips its cards to its rounded corners; the first and last card are rounded to its inner radius, so a
  // selected or focused card's ring follows the corner instead of being cut by it.
  const list =
    "rounded-lg border-hairline bg-paper dark:bg-ink-900 [&>li:first-child>div]:rounded-t-[calc(var(--radius-lg)-1px)] [&>li:last-child>div]:rounded-b-[calc(var(--radius-lg)-1px)]";
  return (
    <div data-task-view className="font-sans text-sm leading-normal">
      <div className={columns ? "flex snap-x items-start gap-3 overflow-x-auto pb-2" : "flex flex-col gap-4"}>
        {groups.map((group) => (
          <section key={group.key} aria-label={group.title} className={columns ? "flex max-h-[32rem] w-64 shrink-0 snap-start flex-col" : ""}>
            <h3 className="task-view-title flex items-center gap-1.5 px-1 pb-1 font-semibold text-ink-900 dark:text-ink-50">
              <span className="min-w-0 truncate">{group.title}</span>
              <span className="text-xs font-medium tabular-nums text-ink-500 dark:text-ink-300">{group.tasks.length}</span>
            </h3>
            <ul className={`task-view-list min-h-0 flex-auto divide-y divide-hairline overflow-y-auto border ${list}`}>
              {group.tasks.map((task) => (
                <Card
                  key={task.id}
                  card={cardFor(task, sources.inbox, sources.runs, sources.queued, me.handle, {
                    wakes: wakes?.filter((wake) => wake.conversation.id === task.workroom_conversation_id),
                    background: sources.background,
                    agents: sources.agents,
                    viewerKind: sources.viewerKind,
                    tasksFresh: sources.tasksFresh,
                    now,
                  })}
                  me={me}
                  agents={agents}
                  runs={sources.runs}
                  now={now}
                  displayTimeZone={displayTimeZone}
                  selected={false}
                  onRegisterCard={() => undefined}
                  onSelectCard={(ref) => open(ref)}
                  inView={view.show}
                />
              ))}
            </ul>
          </section>
        ))}
      </div>
      {truncated && <p className="mt-1 text-xs text-ink-500 dark:text-ink-300">Only the {TASK_VIEW_LIMIT} newest matching Tasks are shown.</p>}
    </div>
  );
}
