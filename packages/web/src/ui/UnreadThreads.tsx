import { Menu } from "@base-ui/react/menu";
import { useRef } from "react";

import { Icon, ICON_LABEL_BUTTON, UnreadBadge, Working } from "@pier/design/bits";
import { POP, SURFACE } from "@pier/design/kit";

import type { ThreadWorkingSummary } from "../messages/threadSignals.ts";
import { describeUnreadThread, summarizeUnreadThreads, type UnreadThread } from "../messages/unreadThreadQueue.ts";

/**
 * The channel top bar's unread threads (T-1193): how many, and on a press the list of them in the order to read them,
 * each with what it is about, its newest message and how much is new. Choosing one opens it beside the channel.
 */
export function UnreadThreadsMenu({
  parent,
  queue,
  working,
  onOpen,
}: {
  readonly parent: string;
  readonly queue: readonly UnreadThread[];
  /** Agents at work in this conversation's threads, by the `conv_seq` each is under. */
  readonly working: ReadonlyMap<number, ThreadWorkingSummary>;
  onOpen(seq: number, opener: HTMLElement | null): void;
}) {
  const trigger = useRef<HTMLButtonElement | null>(null);
  const summary = summarizeUnreadThreads(queue, parent);
  if (summary === undefined) return null;
  return (
    <Menu.Root>
      <Menu.Trigger
        ref={trigger}
        data-header-unread-threads={summary.count}
        aria-label={summary.label}
        title={summary.label}
        className={ICON_LABEL_BUTTON}
      >
        <Icon name="thread" />
        <span className="strip-words max-sm:hidden">Threads</span>
        <UnreadBadge unread={{ count: summary.count, capped: false, mentioned: summary.mentioned }} />
        <Icon name="chevronDown" className="strip-words size-4 max-sm:hidden" />
      </Menu.Trigger>
      <Menu.Portal>
        <Menu.Positioner className="z-50 outline-none" sideOffset={4} align="end">
          <Menu.Popup data-unread-threads-list className={`${SURFACE} ${POP} w-[min(26rem,calc(100vw-1rem))] p-1`}>
            <p className="flex items-baseline gap-2 px-2.5 pt-1.5 pb-1 text-xs text-ink-500 dark:text-ink-400">
              <span className="font-semibold text-ink-700 dark:text-ink-200">Unread threads in {parent}</span>
              {summary.mentioned && <span className="ml-auto">Mentions first</span>}
            </p>
            <div className="max-h-[min(24rem,calc(var(--app-height,100dvh)-8rem))] overflow-y-auto overscroll-contain">
              {queue.map((thread) => (
                <Menu.Item
                  key={thread.seq}
                  data-unread-thread-row={thread.seq}
                  aria-label={describeUnreadThread(thread)}
                  onClick={() => onOpen(thread.seq, trigger.current)}
                  className="flex cursor-default items-start gap-2.5 rounded-lg px-2.5 py-2 outline-none select-none data-highlighted:bg-ink-100 dark:data-highlighted:bg-ink-700"
                >
                  <span className="mt-px w-7 shrink-0 font-mono text-xs leading-5 text-ink-500 tabular-nums dark:text-ink-400">
                    #{thread.seq}
                  </span>
                  <span className="min-w-0 flex-1">
                    <span className="flex min-w-0 items-center gap-2">
                      <span className="min-w-0 flex-1 truncate text-[13px] leading-5 font-medium text-ink-900 dark:text-ink-100">
                        {thread.topic ?? thread.latest?.text ?? thread.target}
                      </span>
                      {working.has(thread.seq) && <Working label={working.get(thread.seq)!.label} />}
                      <UnreadBadge unread={{ count: thread.unread, capped: thread.capped, mentioned: thread.mentioned }} unit="new" />
                    </span>
                    {thread.latest !== undefined && (
                      <span className="mt-0.5 block truncate text-xs leading-4 text-ink-500 dark:text-ink-400">
                        <span className="font-medium text-ink-600 dark:text-ink-300">{thread.latest.sender}</span>: {thread.latest.text}
                      </span>
                    )}
                  </span>
                </Menu.Item>
              ))}
            </div>
          </Menu.Popup>
        </Menu.Positioner>
      </Menu.Portal>
    </Menu.Root>
  );
}
