import type { ReactNode } from "react";

import { hashForChannelView, type ChannelView } from "../routes.ts";
import { SEGMENT_GROUP, segmentClass } from "./bits.tsx";

const VIEWS: readonly { readonly id: ChannelView; readonly label: string }[] = [
  { id: "chat", label: "Chat" },
  { id: "board", label: "Board" },
  { id: "docs", label: "Docs" },
];

/**
 * One channel's three views (T-913): its messages, the Board of the Tasks whose Home it is, and its Docs. Each is a
 * link, so the channel stays in the address and a view can be bookmarked or opened in a new tab.
 */
export function ChannelViewSwitch({
  channel,
  current,
  phone = false,
  className = "",
}: {
  readonly channel: `#${string}`;
  readonly current: ChannelView;
  readonly phone?: boolean;
  readonly className?: string;
}) {
  const group = phone ? "channel-phone-tabs" : `${SEGMENT_GROUP} shrink-0 flex-nowrap ${className}`;
  return (
    <nav aria-label={`What to show of ${channel}`} className={group}>
      {VIEWS.map((view) => (
        <a
          key={view.id}
          href={hashForChannelView(channel, view.id)}
          aria-current={view.id === current ? "page" : undefined}
          className={phone ? undefined : segmentClass(view.id === current)}
        >
          {view.label}
        </a>
      ))}
    </nav>
  );
}

/**
 * On a phone the switch has a line of its own under the channel's header (T-913), so the channel's name keeps the
 * title line and the switch stays where it is on all three views. `children` go at its right end; `inHeader` when it
 * is inside a header that draws its own lower edge.
 */
export function ChannelViewPhoneRow({
  channel,
  current,
  children,
  inHeader = false,
}: {
  readonly channel: `#${string}`;
  readonly current: ChannelView;
  readonly children?: ReactNode;
  readonly inHeader?: boolean;
}) {
  const edge = inHeader ? "pb-2" : "border-b border-ink-200 bg-white dark:border-ink-800 dark:bg-ink-950/60";
  return (
    // It gives its room back to the messages while the phone's keyboard is open, as the bottom navigation does.
    <div data-channel-views={current} className={`flex shrink-0 items-center justify-between gap-2 px-3 sm:hidden max-[360px]:px-2 [html[data-keyboard-open=true]_&]:hidden ${edge}`}>
      <ChannelViewSwitch channel={channel} current={current} phone />
      {children}
    </div>
  );
}
