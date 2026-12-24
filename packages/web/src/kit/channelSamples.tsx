/** The sample of the strip over a channel's messages, its Board and its Docs (T-1762). */
import { useState } from "react";

import { hashForChannelView, type ChannelView } from "../routes.ts";
import { ChannelIcon, Icon, PAGE_TITLE, PRIMARY_BUTTON, QUIET_BUTTON } from "../ui/bits.tsx";
import { CHANNEL_STRIP, ChannelCells, ChannelViewPhoneRow } from "../ui/ChannelViewSwitch.tsx";
import { CalmSky } from "../ui/PageSky.tsx";
import { Segmented } from "../ui/Segmented.tsx";
import type { KitSection } from "./KitSamples.tsx";

const CHANNEL = "#infrastructure-incident-followup";
const VIEWS: readonly ChannelView[] = ["chat", "board", "docs"];

/** A page alone in the window, in a small window, and beside a wide pane. */
const WIDTHS = ["1040", "720", "400"] as const;
type Width = (typeof WIDTHS)[number];
const WIDTH_LABELS: Readonly<Record<Width, string>> = { "1040": "1040", "720": "720", "400": "400" };

function ChannelStripSample() {
  const [current, setCurrent] = useState<ChannelView>("chat");
  const [width, setWidth] = useState<Width>("720");
  return (
    <>
      <Segmented label="Width of the page in CSS pixels" options={WIDTHS} labels={WIDTH_LABELS} value={width} onChange={setWidth} />
      <div className="w-full overflow-x-auto">
        <div
          className="channel-top"
          style={{ width: `${width}px` }}
          onClick={(event) => {
            // There is no channel here to go to: a view's link only becomes the open one.
            const href = (event.target as Element).closest("a")?.getAttribute("href");
            if (href == null) return;
            event.preventDefault();
            const view = VIEWS.find((id) => hashForChannelView(CHANNEL, id) === href);
            if (view !== undefined) setCurrent(view);
          }}
        >
          <header className={CHANNEL_STRIP}>
            <ChannelIcon kind="channel" className="size-5 text-ink-600 dark:text-ink-300" />
            <h1 title={CHANNEL} className={`${PAGE_TITLE} min-w-0 truncate`}>{CHANNEL.slice(1)}</h1>
            <ChannelCells channel={CHANNEL} current={current} guide={{ doc: "D-1", title: "Release runbook", version: 1 }} />
            <div className="ml-auto flex items-center gap-1.5">
              <button type="button" className={QUIET_BUTTON} title="Mark all read">
                <Icon name="check" className="strip-icon size-4 sm:hidden" />
                <span className="strip-words max-sm:sr-only">Mark all read</span>
              </button>
              <button type="button" className={PRIMARY_BUTTON}>New Doc</button>
            </div>
          </header>
          <ChannelViewPhoneRow channel={CHANNEL} current={current} />
          <CalmSky />
        </div>
      </div>
    </>
  );
}

export const CHANNEL_SECTION: KitSection = {
  id: "channel",
  title: "The top of a channel",
  samples: [
    {
      name: "CHANNEL_STRIP",
      from: "ui/ChannelViewSwitch.tsx",
      use: "The header over a channel's messages, its Board and its Docs: its name, its views and its guide, then what belongs to the open view. The page's own width decides what fits.",
      code: `<div className="channel-top">
  <header className={CHANNEL_STRIP}>
    <ChannelIcon kind="channel" />
    <h1 className={\`\${PAGE_TITLE} min-w-0 truncate\`}>{name}</h1>
    <ChannelCells channel={channel} current="docs" guide={guide} />
    …
  </header>
  <ChannelViewPhoneRow channel={channel} current="docs" />
  <CalmSky />
</div>`,
      sample: <ChannelStripSample />,
    },
  ],
};
