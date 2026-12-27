import { useCallback, useEffect, useRef, useState } from "react";

import type { InboxEntry, TaskDto, TaskReportDto } from "@pier/shared/protocol";
import { YouDot } from "@pier/design/bits";

import { waitsForMe } from "../messages/activity.ts";
import { keepRead, readThrough, REPORT_SEEN_AFTER_MS, reportLead, reportSentence, type ReadReports } from "../messages/taskReports.ts";
import { queryPrefix } from "../sync/queryRefresh.ts";
import { waitsOnMeNow } from "../tasks/board.ts";
import { usePaneCovered } from "./PaneContext.ts";
import { usePageVisible, useSession } from "./session.ts";
import { RefStub } from "./RefStub.tsx";

/** Of a line, how much must be in view: all of it, but for what rounding to device pixels takes off. */
const IN_VIEW = 0.95;

/**
 * The lines of `reports`, the oldest first. `onSeen` is told of each that stayed in view for `REPORT_SEEN_AFTER_MS`
 * while the page was visible; without it, the lines only show.
 */
export function TaskReportLines({
  reports,
  taskFor,
  onSeen,
}: {
  readonly reports: readonly TaskReportDto[];
  taskFor(ref: string): TaskDto | undefined;
  readonly onSeen?: ((seq: number) => void) | undefined;
}) {
  const { me } = useSession();
  const box = useReportVisibility<HTMLSpanElement>(reports, onSeen);
  return (
    <span ref={box} data-task-reports={reports.length} className="flex min-w-0 flex-col gap-0.5">
      {reports.map((report) => {
        const request = report.status === "waiting" && taskFor(report.task_ref);
        const yours = !!request && waitsForMe(request, me.handle, report.waiting_on);
        return (
          <span
            key={report.seq}
            data-task-report={report.seq}
            data-task-report-status={report.status}
            title={reportSentence(report, yours)}
            className="line-clamp-2 min-w-0 break-words @line/messages:line-clamp-1"
          >
            <RefStub text={report.task_ref} />{" "}
            <span className={yours ? "font-semibold text-you" : undefined}>
              {request && waitsOnMeNow(request, me.handle) && <span className="mr-1 inline-flex align-text-bottom"><YouDot /></span>}
              {reportLead(report, yours)}{report.text !== "" && `: ${report.text}`}
            </span>
          </span>
        );
      })}
    </span>
  );
}

/** Observe only the visible report rows, never an enclosing thread or a neighboring reply. */
function useReportVisibility<T extends HTMLElement>(
  reports: readonly TaskReportDto[], onSeen?: (seq: number) => void,
) {
  const box = useRef<T>(null);
  const latest = useRef(onSeen);
  useEffect(() => {
    latest.current = onSeen;
  });
  // IntersectionObserver still sees rows underneath a floating pane.
  const covered = usePaneCovered();
  const { fromKept } = useSession();
  const watching = usePageVisible() && !covered && !fromKept && onSeen !== undefined;
  const shown = reports.map((report) => report.seq).join();
  useEffect(() => {
    const lines = box.current;
    if (!watching || !shown || lines === null) return;
    const timers = new Map<Element, ReturnType<typeof setTimeout>>();
    const observer = new IntersectionObserver((changes) => {
      for (const { target, intersectionRatio } of changes) {
        clearTimeout(timers.get(target));
        timers.delete(target);
        if (intersectionRatio < IN_VIEW) continue;
        timers.set(target, setTimeout(() => latest.current?.(Number((target as HTMLElement).dataset.taskReport)), REPORT_SEEN_AFTER_MS));
      }
    }, { threshold: IN_VIEW });
    const eligible = new Set(shown.split(","));
    for (const line of lines.querySelectorAll<HTMLElement>(":scope > [data-task-report]")) {
      if (eligible.has(line.dataset.taskReport!)) observer.observe(line);
    }
    return () => {
      observer.disconnect();
      for (const timer of timers.values()) clearTimeout(timer);
    };
  }, [watching, shown]);
  return box;
}

/**
 * Reads a thread's Task reports as they are seen where it is listed (`readThrough`), with the request that opening it
 * makes. `read` holds, by conversation id, what was read here, so it stays in view until the page is left.
 */
export function useReadReports(): {
  readonly read: ReadonlyMap<string, ReadReports>;
  onSeen(entry: InboxEntry, seq: number): void;
} {
  const { api, refreshAfterMutation } = useSession();
  const [read, setRead] = useState<ReadonlyMap<string, ReadReports>>(() => new Map());
  const seen = useRef(new Map<string, Set<number>>());
  const marked = useRef(new Map<string, number>());
  const onSeen = useCallback((entry: InboxEntry, seq: number): void => {
    const { id, target } = entry.conversation;
    const here = seen.current.get(id) ?? new Set();
    seen.current.set(id, here.add(seq));
    const through = readThrough(entry.task_reports ?? [], here);
    const before = marked.current.get(id) ?? 0;
    if (through === undefined || through <= before) return;
    marked.current.set(id, through);
    api.markRead(target, through).then(
      () => {
        setRead((current) => new Map(current).set(id, keepRead(current.get(id), entry, through)));
        void refreshAfterMutation(queryPrefix("inbox"));
      },
      (error: unknown) => {
        // Tried again when one is seen next: nothing was asked for here, so nothing is said of it either.
        marked.current.set(id, before);
        console.error("Marking Task reports read failed:", error);
      },
    );
  }, [api, refreshAfterMutation]);
  return { read, onSeen };
}
