import type { ChannelView } from "../routes.ts";
import { Icon, QUIET_BUTTON } from "./bits.tsx";
import { ChannelViewPhoneRow, ChannelViewSwitch } from "./ChannelViewSwitch.tsx";

/* Only the lazily loaded Board and Docs use these, so they stay out of the channel page's first load. */

type ChannelPage = Exclude<ChannelView, "chat">;

/** Leaves the channel for the whole Board or every Doc, where the sidebar's Board and Docs lead. */
function AllChannelsLink({ href }: { readonly href: string }) {
  return (
    <a href={href} className={`${QUIET_BUTTON} shrink-0 gap-1 px-1.5 text-xs`}>
      <Icon name="back" className="size-3.5" />
      <span>All channels</span>
    </a>
  );
}

/**
 * The heading of a Board or Docs page narrowed to one channel: its name, then on a wide screen the switch to its
 * other views where the channel's own header has it, and the way out to all channels (`allHref`).
 */
export function ChannelViewHeading({ channel, current, allHref }: { readonly channel: `#${string}`; readonly current: ChannelPage; readonly allHref: string }) {
  return (
    <>
      <h1 className="page-title flex min-w-0 items-center gap-1 font-sans text-[17px] leading-tight font-semibold tracking-[-0.01em] max-[360px]:text-[15px] sm:text-lg">
        <Icon name="hash" className="size-4 shrink-0 text-ink-600 sm:size-5 dark:text-ink-300" />
        <span className="min-w-0 truncate">{channel.slice(1)}</span>
      </h1>
      <div className="flex shrink-0 items-center gap-2 max-sm:hidden">
        <ChannelViewSwitch channel={channel} current={current} />
        <AllChannelsLink href={allHref} />
      </div>
    </>
  );
}

/** The phone's line under the heading: the switch, and the way out to all channels at its right end. */
export function ChannelViewPhoneLine({
  channel,
  current,
  allHref,
  inHeader = false,
}: {
  readonly channel: `#${string}`;
  readonly current: ChannelPage;
  readonly allHref: string;
  readonly inHeader?: boolean;
}) {
  return (
    <ChannelViewPhoneRow channel={channel} current={current} inHeader={inHeader}>
      <AllChannelsLink href={allHref} />
    </ChannelViewPhoneRow>
  );
}
