import type { ChannelsResponse } from "@pier/shared/protocol";
import { ChannelIcon, Icon, PAGE_TITLE, QUIET_BUTTON } from "@pier/design/bits";

import type { ChannelView } from "../routes.ts";
import { ChannelCells, ChannelViewPhoneRow } from "./ChannelViewSwitch.tsx";

export { CHANNEL_STRIP } from "./ChannelViewSwitch.tsx";

/* Only the lazily loaded Board and Docs use these, so they stay out of the channel page's first load. */

type ChannelPage = Exclude<ChannelView, "chat">;

/** Leaves the channel for the whole Board or every Doc, where the sidebar's Board and Docs lead. */
function AllChannelsLink({ href, className = "" }: { readonly href: string; readonly className?: string }) {
  return (
    <a href={href} aria-label="All channels" title="All channels" className={`${QUIET_BUTTON} shrink-0 gap-1 px-1.5 text-xs ${className}`}>
      <Icon name="back" className="size-3.5" />
      <span>All<span className="strip-words"> channels</span></span>
    </a>
  );
}

/**
 * The heading of a Board or Docs page narrowed to one channel: the same strip as over the channel's messages, so that
 * nothing moves from one view to another, then the way out to all channels (`allHref`) at the right end, before what the
 * page puts there. `info` is the channel as the list of channels has it, once that is here.
 */
export function ChannelViewHeading({ channel, current, info, allHref }: {
  readonly channel: `#${string}`;
  readonly current: ChannelPage;
  readonly info: ChannelsResponse["channels"][number] | undefined;
  readonly allHref: string;
}) {
  return (
    <>
      <ChannelIcon kind={info?.kind === "private" ? "private" : "channel"} className={`size-4 text-ink-600 sm:size-5 dark:text-ink-300 ${current === "docs" ? "max-sm:-mr-1" : ""}`} />
      <h1 title={channel} className={`${PAGE_TITLE} min-w-0 truncate`}>{channel.slice(1)}</h1>
      <ChannelCells channel={channel} current={current} guide={info?.guide} />
      <AllChannelsLink href={allHref} className="channel-all ml-auto max-sm:hidden" />
    </>
  );
}

/** The phone's line under the heading: the switch, and the way out to all channels at its right end. */
export function ChannelViewPhoneLine({
  channel,
  current,
  allHref,
}: {
  readonly channel: `#${string}`;
  readonly current: ChannelPage;
  readonly allHref: string;
}) {
  return (
    <ChannelViewPhoneRow channel={channel} current={current}>
      <AllChannelsLink href={allHref} />
    </ChannelViewPhoneRow>
  );
}
