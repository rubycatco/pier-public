import type { MouseEvent } from "react";

import type { InboxEntry, TaskDto } from "@pier/shared/protocol";
import { ChannelIcon, CHIP, Icon, TONE, UnreadBadge, Working } from "@pier/design/bits";

import { activityByline, type ActivityKind, type ActivityRowView } from "../activityFeed.ts";
import { isPlainLeftClick } from "../routes.ts";
import { formatTime } from "../time.ts";
import { TaskReportLines } from "./TaskReports.tsx";
import { Who } from "./Who.tsx";
import { RefStub } from "./RefStub.tsx";

const KIND_ICON: Readonly<Record<ActivityKind, "thread" | "task" | "docs">> = {
  thread: "thread",
  chat: "thread",
  task: "task",
  doc: "docs",
};

function ActivitySource({ row }: { readonly row: ActivityRowView }) {
  return (
    <span className="activity-source">
      {row.ref && <RefStub text={row.ref} />}
      {row.versionLabel && <span className="shrink-0">{row.versionLabel}</span>}
      {row.isPrivate && <><ChannelIcon kind="private" className="size-3" /><span className="sr-only">Private channel</span></>}
      {row.locator && <span className="truncate">{row.locator}</span>}
    </span>
  );
}

function ActivityProgress({ row }: { readonly row: ActivityRowView }) {
  if (!row.workingLabel && !row.chips.length) return null;
  return (
    <span className="activity-progress">
      {row.workingLabel && (
        <span className="inline-flex min-w-0 items-center gap-1.5 font-medium text-working">
          <Working label={row.workingLabel} />
          <span aria-hidden className="wrap-anywhere">{row.workingLabel}</span>
        </span>
      )}
      {row.chips.map((chip) => (
        <span key={chip.label} title={chip.title} className={`${CHIP} max-w-full wrap-anywhere ${TONE[chip.tone]}`}>
          {chip.tone === "emerald" && <Icon name="check" className="size-3.5 md:hidden" />}
          {chip.label.startsWith("External") && <Icon name="clock" className="size-3.5 md:hidden" />}
          {chip.label}
        </span>
      ))}
    </span>
  );
}

type ReportSeen = (entry: InboxEntry, seq: number) => void;

interface PreviewProps {
  readonly row: ActivityRowView;
  /** A Task's report on the row was seen: the thread is read through it (T-1051). */
  readonly onReportSeen: ReportSeen;
  taskFor(ref: string): TaskDto | undefined;
}

function ActivityPreview({ row, onReportSeen, taskFor }: PreviewProps) {
  const { reports, reportsIn } = row;
  if (reports !== undefined) {
    return (
      <span className="activity-preview activity-reports">
        <TaskReportLines reports={reports} taskFor={taskFor} onSeen={reportsIn && row.unread ? (seq) => onReportSeen(reportsIn, seq) : undefined} />
      </span>
    );
  }
  if (!row.previewBody) return null;
  const by = activityByline(row);
  return (
    <span className="activity-preview" title={row.preview}>
      {by && <strong>{by.startsWith("@") ? <Who handle={by.slice(1)} size="icon" /> : by}: </strong>}
      {row.previewBody}
    </span>
  );
}

export function ActivityRow({
  row,
  onRegisterRow,
  onOpenTask,
  onReportSeen,
  taskFor,
}: PreviewProps & {
  onRegisterRow(target: string, element: HTMLAnchorElement | null): void;
  onOpenTask(href: string, opener: HTMLElement | null): void;
}) {
  const handleClick =
    row.kind === "task"
      ? (event: MouseEvent<HTMLAnchorElement>): void => {
          if (!isPlainLeftClick(event)) return;
          event.preventDefault();
          onOpenTask(row.href, event.currentTarget);
        }
      : undefined;

  return (
    <li>
      <a
        ref={(element) => onRegisterRow(row.target, element)}
        href={row.href}
        title={row.fullTitle}
        data-pane-link
        data-activity-target={row.target}
        data-activity-kind={row.kind}
        data-highlighted={row.highlighted || undefined}
        aria-current={row.selected ? "true" : undefined}
        onClick={handleClick}
        className="activity-row min-h-11 transition-colors focus-visible:ring-2 focus-visible:ring-focus focus-visible:ring-inset focus-visible:outline-none"
      >
        <span className="activity-kind"><Icon name={KIND_ICON[row.kind]} /></span>
        <span className="activity-title">{row.title}</span>
        <span className="activity-stamp">
          {row.timestamp && <time dateTime={row.timestamp} title={formatTime(row.timestamp)}>{row.timeLabel ?? formatTime(row.timestamp)}</time>}
          <UnreadBadge unread={row.unread} className={row.unread?.mentioned ? "" : "activity-unread"} />
        </span>
        <span className="activity-details">
          <span className="activity-meta">
            <ActivitySource row={row} />
            <ActivityProgress row={row} />
          </span>
          <ActivityPreview row={row} onReportSeen={onReportSeen} taskFor={taskFor} />
        </span>
      </a>
    </li>
  );
}
