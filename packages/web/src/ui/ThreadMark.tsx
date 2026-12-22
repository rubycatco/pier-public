import { describeThreadUnreadMark, type ThreadUnreadMark } from "../messages/threadInbox.ts";
import { Icon } from "./bits.tsx";

/**
 * Beside a channel or direct conversation in the sidebar: threads under it have new replies (T-655). Kept apart from
 * the row's own unread count; coral, or red when a reply mentions the reader.
 */
export function ThreadMark({ mark, open }: { readonly mark: ThreadUnreadMark | undefined; readonly open: boolean }) {
  if (mark === undefined || mark.threads <= 0) return null;
  const label = describeThreadUnreadMark(mark);
  const tone = mark.mentioned
    ? open ? "text-red-200" : "text-red-600 dark:text-red-400"
    : open ? "text-signal-200" : "text-signal-600 dark:text-signal-400";
  return (
    <span role="img" aria-label={label} title={label} data-thread-mark={mark.mentioned ? "mentioned" : "unread"} className={`relative inline-flex shrink-0 ${tone}`}>
      <Icon name="thread" monochrome className="size-3.5" />
      <span aria-hidden="true" className="absolute -top-0.5 -right-0.5 size-1.5 rounded-full bg-current" />
    </span>
  );
}
