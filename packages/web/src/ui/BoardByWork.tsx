/**
 * The Board's By work view (D-166 ③): one row per piece of work, the Doc its Tasks are labelled `outcome=` with,
 * saying where the ball is, then the Doc's status line, then how many of its Tasks are done. A row opens that Doc's
 * work on the Board (T-593). The rows come from `tasks/byWork.ts`; nothing is stored.
 */

import { keepPreviousData, useQueries } from "@tanstack/react-query";
import { useMemo } from "react";

import type { DocDto } from "@pier/shared/protocol";

import { hashForBoard } from "../routes.ts";
import { arrangeBoard, type BoardSources } from "../tasks/board.ts";
import { allCards, byWork, doneLabel, workStatus, type WorkBall, type WorkRow } from "../tasks/byWork.ts";
import { QUIET_BUTTON, REF } from "./bits.tsx";
import { useSession } from "./session.ts";

const BALL: Readonly<Record<WorkBall, { readonly mark: string; readonly words: string; readonly tone: string }>> = {
  running: { mark: "●", words: "At work", tone: "text-working dark:text-purple-300" },
  waiting: { mark: "◐", words: "Waiting", tone: "text-sky-800 dark:text-sky-300" },
  none: { mark: "○", words: "No next step", tone: "text-amber-800 dark:text-amber-300" },
  unknown: { mark: "○", words: "Next step not known yet", tone: "text-ink-500 dark:text-ink-400" },
};

/** Phrases a row shows before the rest is counted; all of them are in its tooltip. */
const MOVES_SHOWN = 4;

const MUTED = "text-ink-500 dark:text-ink-400";

/**
 * How many Tasks of each piece of work are done, read again only when the work's open Tasks change, not on every
 * change to any Task as the lists under `["tasks"]` are: the count is there for reference only.
 */
function useDoneCounts(rows: readonly WorkRow[]): ReadonlyMap<string, number> {
  const { api } = useSession();
  const results = useQueries({
    queries: rows.map((row) => ({
      queryKey: ["outcome-done", row.doc, row.refs.toSorted().join(",")],
      queryFn: async () => (await api.tasksOfOutcome(row.doc, "done")).tasks.length,
      staleTime: 5 * 60_000,
      placeholderData: keepPreviousData,
    })),
  });
  const counts = new Map<string, number>();
  rows.forEach((row, index) => {
    const done = results[index]?.data;
    if (done !== undefined) counts.set(row.doc, done);
  });
  return counts;
}

function Row({
  row,
  doc,
  done,
  home,
}: {
  readonly row: WorkRow;
  readonly doc: Pick<DocDto, "title" | "status_line"> | undefined;
  readonly done: number | undefined;
  readonly home: string | undefined;
}) {
  const ball = BALL[row.ball];
  const held = row.heldUp > 0 ? [`${row.heldUp} held up by earlier Tasks`] : [];
  const phrases = [...row.moves, ...held];
  const shown = phrases.slice(0, MOVES_SHOWN);
  const more = phrases.length - shown.length;
  const status = workStatus(doc?.status_line);
  return (
    <li data-work-row={row.doc} data-ball={row.ball}>
      <a
        href={hashForBoard(undefined, row.doc, home)}
        className="flex min-w-0 gap-2.5 px-3.5 py-3 transition-colors outline-none hover:bg-ink-50 focus-visible:ring-2 focus-visible:ring-signal-500 focus-visible:ring-inset dark:hover:bg-ink-800/60"
      >
        <span aria-hidden="true" className={`w-4 shrink-0 text-center text-[15px] leading-5 ${ball.tone}`}>
          {ball.mark}
        </span>
        <span className="flex min-w-0 flex-1 flex-col gap-1">
          <span className="flex min-w-0 items-baseline gap-2">
            <span className={REF}>{row.doc}</span>
            <span className="line-clamp-2 min-w-0 flex-1 text-[15px] font-semibold text-ink-900 sm:text-[14px] dark:text-ink-100" title={doc?.title}>
              {doc?.title ?? row.doc}
            </span>
            <span className={`shrink-0 text-xs tabular-nums ${MUTED}`}>{doneLabel(done, row.refs.length)}</span>
          </span>
          <span className="text-[13px] leading-[18px] text-ink-700 dark:text-ink-200" title={phrases.join("\n")}>
            <span className={`font-semibold ${ball.tone}`}>{ball.words}</span>
            {row.ball === "none" || row.ball === "unknown" ? ": " : " · "}
            {shown.join(" · ")}
            {more > 0 && <span className={MUTED}> · +{more} more</span>}
          </span>
          {status !== null && (
            <span className={`line-clamp-2 text-xs leading-[17px] ${MUTED}`} title={doc?.status_line ?? undefined}>
              {status}
            </span>
          )}
        </span>
      </a>
    </li>
  );
}

export function BoardByWork({
  sources,
  now,
  zone,
  docs,
  onWaitingOnMe,
  onAllWork,
  home,
}: {
  readonly sources: Omit<BoardSources, "closed">;
  /** The channel the Board is narrowed to (T-913): a row keeps it when it opens its Doc's work. */
  readonly home?: string | undefined;
  readonly now: number;
  readonly zone: string;
  readonly docs: readonly Pick<DocDto, "ref" | "title" | "status_line">[] | undefined;
  onWaitingOnMe(): void;
  onAllWork(): void;
}) {
  // "No next step" only on live data that would show a next step: Runs, the queue and every agent's wakes (a person's view).
  const confirmed =
    sources.viewerKind === "human" && sources.tasksFresh !== false && sources.runs !== undefined && sources.queued !== undefined && sources.wakes !== undefined;
  const view = useMemo(() => byWork(allCards(arrangeBoard({ ...sources, closed: [], now })), { now, zone, confirmed }), [sources, now, zone, confirmed]);
  const done = useDoneCounts(view.rows);
  const byRef = useMemo(() => new Map((docs ?? []).map((doc) => [doc.ref, doc])), [docs]);
  const { footer } = view;
  const button = `${QUIET_BUTTON} px-1 text-xs tabular-nums`;
  return (
    <div data-board-by-work className="min-h-0 flex-1 overflow-y-auto px-3 pt-2.5 pb-4 sm:px-4">
      {view.rows.length === 0 ? (
        <p className={`mx-auto max-w-sm py-8 text-center text-sm ${MUTED}`}>
          No open Task is labelled with the Doc of its work yet. Label one <code>outcome=D-n</code> to see that work here.
        </p>
      ) : (
        <ul className="mx-auto max-w-[60rem] divide-y divide-ink-200/80 overflow-hidden rounded-lg bg-white ring-1 ring-ink-200 dark:divide-ink-800 dark:bg-ink-900 dark:ring-ink-800">
          {view.rows.map((row) => (
            <Row key={row.doc} row={row} doc={byRef.get(row.doc)} done={done.get(row.doc)} home={home} />
          ))}
        </ul>
      )}
      <p data-board-by-work-footer className={`mx-auto mt-2 flex max-w-[60rem] flex-wrap items-center gap-x-1 gap-y-1 text-xs ${MUTED}`}>
        <button type="button" className={`${button} ${footer.onYou > 0 ? "font-semibold text-signal-700 dark:text-signal-300" : ""}`} onClick={onWaitingOnMe}>
          Waiting on you {footer.onYou}
        </button>
        <span aria-hidden="true">·</span>
        <button type="button" className={button} onClick={onAllWork} title="Open Tasks of no Doc's work, not in Backlog">
          Standalone {footer.standalone}
        </button>
        <span aria-hidden="true">·</span>
        <button type="button" className={button} onClick={onAllWork} title="Tasks of no Doc's work that only wait for their own repeating wake">
          Routine {footer.routine}
        </button>
        <span aria-hidden="true">·</span>
        <button type="button" className={button} onClick={onAllWork} title="Tasks of no Doc's work put off for more than a day">
          Back later {footer.backLater}
        </button>
      </p>
    </div>
  );
}
