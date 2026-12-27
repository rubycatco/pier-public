/**
 * The heading of one piece of work when the desk is grouped By work (D-166 ③): the Doc its Tasks are labelled
 * `outcome=` with, where the ball is, the Doc's status line, and how many of its Tasks are done. It opens that Doc's
 * work on the Board (T-593). The rows come from `tasks/byWork.ts`; nothing is stored.
 */

import { keepPreviousData, useQueries } from "@tanstack/react-query";

import type { DocDto } from "@pier/shared/protocol";
import type { IconName } from "@pier/design/icons";
import { Icon } from "@pier/design/bits";

import { openFrom } from "../backTo.ts";
import { hashForBoard, isPlainLeftClick } from "../routes.ts";
import { doneLabel, workStatus, type WorkBall, type WorkRow } from "../tasks/byWork.ts";
import { useSession } from "./session.ts";
import { RefStub } from "./RefStub.tsx";

const BALL: Readonly<Record<WorkBall, { readonly mark: IconName; readonly words: string; readonly tone: string }>> = {
  running: { mark: "dot", words: "At work", tone: "text-working dark:text-purple-300" },
  waiting: { mark: "working", words: "Waiting", tone: "text-ink-600 dark:text-ink-300" },
  nobody: { mark: "todo", words: "Nobody on it", tone: "text-amber-800 dark:text-amber-300" },
  unknown: { mark: "todo", words: "Not known here yet", tone: "text-ink-500 dark:text-ink-400" },
};

/** Phrases a row shows before the rest is counted; all of them are in its tooltip. */
const MOVES_SHOWN = 4;

const MUTED = "text-ink-500 dark:text-ink-400";

/**
 * How many Tasks of each piece of work are done, read again only when the work's open Tasks change, not on every
 * change to any Task as the lists under `["tasks"]` are: the count is there for reference only.
 */
export function useDoneCounts(rows: readonly WorkRow[]): ReadonlyMap<string, number> {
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

/** A piece of work's heading: open its work on the Board from it. */
export function WorkHeading({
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
  const href = hashForBoard(undefined, row.doc, home);
  const { fromKept = false } = useSession();
  const ball = BALL[row.ball];
  const held = row.heldUp > 0 ? [`${row.heldUp} held up by earlier Tasks`] : [];
  const phrases = [...row.moves, ...held];
  const shown = phrases.slice(0, MOVES_SHOWN);
  const more = phrases.length - shown.length;
  const status = workStatus(doc?.status_line);
  return (
    <div data-work-row={row.doc} data-ball={row.ball}>
      <a
        href={href}
        onClick={(event) => {
          if (!isPlainLeftClick(event)) return;
          event.preventDefault();
          openFrom(href, location.hash);
        }}
        className="flex min-w-0 gap-2.5 rounded-md px-1 py-1 max-sm:px-2 transition-colors outline-none hover:bg-ink-100 focus-visible:ring-2 focus-visible:ring-focus dark:hover:bg-ink-800/60"
      >
        <Icon name={ball.mark} className={`h-5 w-4 p-0.5 ${ball.tone}`} />
        <span className="flex min-w-0 flex-1 flex-col gap-1">
          <span className="flex min-w-0 items-baseline gap-2">
            <RefStub text={row.doc} />
            <span className="line-clamp-2 min-w-0 flex-1 text-[15px] font-semibold text-ink-900 sm:text-[14px] dark:text-ink-100" title={doc?.title}>
              {doc?.title ?? row.doc}
            </span>
            <span className={`shrink-0 text-xs tabular-nums ${MUTED}`}>{doneLabel(done, row.refs.length)}</span>
          </span>
          <span className="text-[13px] leading-[18px] text-ink-700 dark:text-ink-200" title={phrases.join("\n")}>
            {/* What the browser kept never knows it, and the server's answer is a moment away. */}
            {!(fromKept && row.ball === "unknown") && (
              <>
                <span className={`font-semibold ${ball.tone}`}>{ball.words}</span>
                {row.ball === "unknown" ? ": " : " · "}
              </>
            )}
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
    </div>
  );
}

