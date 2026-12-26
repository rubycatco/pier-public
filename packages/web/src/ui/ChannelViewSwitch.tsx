import type { ReactNode } from "react";

import type { ChannelGuideDto } from "@pier/shared/protocol";
import { HEADER, REF_STUB } from "@pier/design/bits";

import { hashForChannelView, hashForDoc, type ChannelView } from "../routes.ts";

/**
 * The header over a channel's messages, its Board and its Docs: `ChannelCells` run from its top to its lower edge. It
 * and the phone's row of views go in a `channel-top`, whose width decides what fits, with the page's sky last. In the
 * strip a narrow page leaves out `strip-words` and shows a `strip-icon` a phone has in their place.
 */
export const CHANNEL_STRIP = `${HEADER} channel-strip`;

/** A part of the strip on a wide screen, with a line before it from the strip's top down to the water. */
const CELL = "hidden items-center self-stretch border-l border-hairline [border-image:linear-gradient(var(--color-hairline)_calc(100%-8px),transparent_0)_1] sm:flex";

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
}: {
  readonly channel: `#${string}`;
  readonly current: ChannelView;
  readonly phone?: boolean;
}) {
  return (
    <nav aria-label={`What to show of ${channel}`} className={phone ? "channel-phone-tabs" : `channel-tabs ml-2 ${CELL}`}>
      {VIEWS.map((view) => (
        <a
          key={view.id}
          href={hashForChannelView(channel, view.id)}
          aria-current={view.id === current ? "page" : undefined}
          className={phone ? undefined : `relative grid place-items-center self-stretch px-3.5 text-[13px] hover:bg-ink-100 focus-visible:-outline-offset-2 dark:hover:bg-ink-800 ${view.id === current ? "font-semibold text-ink-950 dark:text-ink-50" : "font-medium text-ink-600 dark:text-ink-300"}`}
        >
          {view.label}
          {!phone && view.id === current && <span className="absolute inset-x-0 -bottom-px h-0.5 bg-current" />}
        </a>
      ))}
    </nav>
  );
}

/**
 * On a wide screen the top of a channel is one strip in three cells (T-1762), the same on all three views: the name,
 * then here what to look at, then the Doc to read first as the stub of a ticket. Lines from the strip's top to the
 * water part them. The page's header takes `CHANNEL_STRIP`.
 */
export function ChannelCells({
  channel,
  current,
  guide,
}: {
  readonly channel: `#${string}`;
  readonly current: ChannelView;
  readonly guide: ChannelGuideDto | null | undefined;
}) {
  return (
    <>
      <ChannelViewSwitch channel={channel} current={current} />
      {guide != null && (
        <div className={`channel-guide -ml-2 pl-4 ${CELL}`}>
          <a data-pane-link href={hashForDoc(guide.doc)} title={guide.title} className={`${REF_STUB} inline-flex items-center`}>
            <span data-ref-mark="word" className="font-sans">Guide</span>{" "}
            {guide.doc}
          </a>
        </div>
      )}
    </>
  );
}

/**
 * On a phone the switch has a line of its own under the channel's header (T-913), so the channel's name keeps the
 * title line and the switch stays where it is on all three views. `children` go at its right end.
 */
export function ChannelViewPhoneRow({
  channel,
  current,
  children,
}: {
  readonly channel: `#${string}`;
  readonly current: ChannelView;
  readonly children?: ReactNode;
}) {
  return (
    // It gives its room back to the messages while the phone's keyboard is open, as the bottom navigation does.
    <div data-channel-views={current} className="flex shrink-0 items-center justify-between gap-2 border-b border-hairline px-3 sm:hidden max-[360px]:px-2 [html[data-keyboard-open=true]_&]:hidden">
      <ChannelViewSwitch channel={channel} current={current} phone />
      {children}
    </div>
  );
}
