import { ChannelIcon, Icon, UnreadBadge, Working } from "@pier/design/bits";

import type { ActivityRowView } from "../activityFeed.ts";
import { isPlainLeftClick } from "../routes.ts";
import { Avatar } from "./Avatar.tsx";
import { formatTime } from "../time.ts";
import { LaterMenuSlot } from "./LazyLater.tsx";
import { RefStub } from "./RefStub.tsx";

interface MentionRowProps {
  readonly row: ActivityRowView;
  /** Whether a handle is an agent's, and its avatar seed, for the sender's avatar. */
  senderOf(handle: string): { readonly agent: boolean; readonly seed: string | null } | undefined;
  onRegisterRow(target: string, element: HTMLAnchorElement | null): void;
  onOpenTask(href: string, opener: HTMLElement | null): void;
}

/**
 * A mention of the reader, a message to them, or a request in a message for their decision (T-1186), waiting on them
 * (T-585): who wrote it and what, where, and how long ago; it opens at that message. Shown apart from the questions,
 * which hold up an agent.
 */
export function ActivityMentionRow({ row, senderOf, onRegisterRow, onOpenTask }: MentionRowProps) {
  const { needing, target } = row;
  const sender = needing?.senderHandle === undefined ? undefined : senderOf(needing.senderHandle);
  const why = needing === undefined ? undefined : needing.approval ? "asks for your approval" : needing.direct ? "messaged you" : "mentioned you";
  const where = row.title === target || `#${row.title}` === target ? undefined : row.title;
  const text = needing?.text ?? row.previewBody ?? row.title;

  return (
    <li
      data-request-target={target}
      className={`group relative transition-colors ${row.selected ? "bg-ink-100 dark:bg-ink-800" : "hover:bg-ink-50 dark:hover:bg-ink-800/60"}`}
    >
      <div className="flex items-start">
      <a
        href={row.href}
        ref={(element) => onRegisterRow(target, element)}
        title={[row.fullTitle, row.locator].filter(Boolean).join(" · ")}
        data-pane-link
        data-activity-target={target}
        data-activity-kind={row.kind}
        data-mention-row
        aria-current={row.selected ? "true" : undefined}
        onClick={(event) => {
          // A Task opens beside the list, at the message; anything else opens its conversation at the link's address.
          if (row.kind !== "task" || !isPlainLeftClick(event)) return;
          event.preventDefault();
          onOpenTask(row.href, event.currentTarget);
        }}
        className="flex min-h-14 min-w-0 flex-1 items-start gap-2.5 px-3 py-2.5 outline-none focus-visible:ring-2 focus-visible:ring-focus focus-visible:ring-inset @[34rem]:gap-3 @[34rem]:px-4"
      >
        <span aria-hidden className="mt-0.5 flex size-7 shrink-0 items-center justify-center">
          {needing?.senderHandle !== undefined
            ? <Avatar handle={needing.senderHandle} agent={sender?.agent ?? true} seed={sender?.seed} size="small" />
            : <Icon name={row.kind === "doc" ? "docs" : row.kind === "task" ? "task" : "at"} className="size-4 text-ink-500" />}
        </span>
        <span className="min-w-0 flex-1">
          <span className="flex min-w-0 items-center gap-x-1.5 max-md:flex-wrap text-xs leading-5 text-ink-500 dark:text-ink-400">
            {needing && (
              <span className="max-w-full shrink-0 wrap-anywhere">
                <span className="font-semibold text-ink-800 dark:text-ink-100">{needing.sender}</span> {why}
              </span>
            )}
            <span className="flex min-w-0 flex-1 items-center gap-1.5 max-md:basis-32">
              {row.isPrivate && <><ChannelIcon kind="private" className="size-3" /><span className="sr-only">Private channel</span></>}
              {target !== needing?.sender && <RefStub text={target} cut />}
              {where && <span className="min-w-0 flex-1 truncate">· {where}</span>}
              {row.workingLabel && <Working label={row.workingLabel} />}
            </span>
          </span>
          <span className="mt-0.5 line-clamp-2 text-sm leading-5 break-words text-ink-900 dark:text-ink-100">{text}</span>
        </span>
        <span className="flex shrink-0 flex-col items-end gap-1 pt-0.5">
          {needing?.age && (
            <time dateTime={needing.at} title={formatTime(needing.at)} className="text-xs leading-4 text-ink-500 tabular-nums dark:text-ink-400">
              {needing.age}
            </time>
          )}
          <UnreadBadge unread={row.unread} />
        </span>
      </a>
      {row.laterTarget && <LaterMenuSlot target={row.laterTarget} name={target} className="mt-2.5 mr-2 @[34rem]:mr-3" />}
      </div>
    </li>
  );
}
