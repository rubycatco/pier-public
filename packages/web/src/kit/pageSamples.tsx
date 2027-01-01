/** Samples of what only Pier's own pages use. Those of the shared controls are in packages/design/samples. */
import { useState } from "react";

import { BackLink, ChannelIcon, Icon, OUTLINE_BUTTON, PAGE_TITLE, PRIMARY_BUTTON, QUIET_BUTTON, REF_STUB } from "@pier/design/bits";
import { PierMark, Wordmark } from "@pier/design/brand";
import type { KitSample } from "@pier/design/samples";
import { Segmented } from "@pier/design/Segmented";

import { hashForChannelView, type ChannelView } from "../routes.ts";
import { Avatar } from "../ui/Avatar.tsx";
import { CHANNEL_STRIP, ChannelCells, ChannelViewPhoneRow } from "../ui/ChannelViewSwitch.tsx";
import { CalmSky, PageHeader } from "../ui/PageSky.tsx";
import { RefParts, RefStub } from "../ui/RefStub.tsx";
import { ReturningBackLink } from "../ui/ReturningBackLink.tsx";
import { ModelName } from "../ui/ModelName.tsx";
import { RuntimeIcon } from "../ui/RuntimeIcon.tsx";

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

/** A sample of Pier's own, from a file of the page, or a mark of Pier's that is for no other page. */
export type PageSample = Omit<KitSample, "from"> & { readonly from: `ui/${string}.tsx` | "@pier/design/brand" };

export const PAGE_SECTION: { readonly id: string; readonly title: string; readonly samples: readonly PageSample[] } = {
  id: "pages",
  title: "On Pier's own pages",
  samples: [
    {
      name: "PageHeader",
      from: "ui/PageSky.tsx",
      use: "Every page's top bar, with the calm sky: the same height everywhere, the title first, actions after it.",
      code: `<PageHeader>\n  <ReturningBackLink href="#/docs" label="Back to Docs" />\n  <h1 className={PAGE_TITLE}>Deploy notes</h1>\n</PageHeader>`,
      sample: (
        <PageHeader className="w-full">
          <BackLink href="#PageHeader" label="Back to Docs" always />
          <h1 className={PAGE_TITLE}>Deploy notes</h1>
          <button type="button" className={`${OUTLINE_BUTTON} ml-auto`}>
            Share
          </button>
        </PageHeader>
      ),
    },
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
    {
      name: "ReturningBackLink",
      from: "ui/ReturningBackLink.tsx",
      use: "A BackLink for pages opened from Activity or a list on a phone: it goes back in history (backTo.ts).",
      code: `<ReturningBackLink href="#/board" label="Back to Board" />`,
      sample: <ReturningBackLink href="#ReturningBackLink" label="Back to Board" always />,
    },
    {
      name: "Avatar",
      from: "ui/Avatar.tsx",
      use: "Name each person or agent beside their portrait. Pass an agent’s runtime for a badge with its name on hover. Omit it on stacked portraits and receipts.",
      code: `<Avatar handle={actor.handle} agent={actor.kind === "agent"} seed={actor.avatar_seed} runtime={actor.runtime} />`,
      sample: (
        <>
          <Avatar handle="ada" agent={false} size="small" />
          <Avatar handle="alice" agent={false} size="normal" />
          <Avatar handle="bob" agent size="tiny" runtime="claude" />
          <Avatar handle="bob" agent size="small" runtime="codex" />
          <Avatar handle="bob" agent size="normal" runtime="antigravity" />
          <Avatar handle="bob" agent size="medium" runtime="scripted" />
        </>
      ),
    },
    {
      name: "RefStub",
      from: "ui/RefStub.tsx",
      use: "A REF_STUB from the `text` of a reference, and a link with `href`. Its mark is a plain Task where the row says how the Task stands, and `live` shows how it stands now. In a line of text the words are RefParts, which Markdown does by itself.",
      code: `<RefStub text="T-42" href="#/t/T-42" />`,
      sample: (
        <>
          <RefStub text="T-42" />
          <RefStub text="D-12" href="#RefStub" />
          <RefStub text="#general:12" />
          <RefStub text="dm:alice+bob:7" />
          <p className="max-w-72 basis-full text-sm">
            Done in <a href="#RefStub" className={REF_STUB}><RefParts text="T-42:5" viewer="alice" /></a>, as{" "}
            <a href="#RefStub" className={REF_STUB}><RefParts text="D-12 §4「Before the release」" viewer="alice" /></a> asks.
          </p>
        </>
      ),
    },
    {
      name: "RuntimeIcon",
      from: "ui/RuntimeIcon.tsx",
      use: "A runtime's own product icon, light and dark where the brand has both; a terminal for one Pier does not know.",
      code: `<RuntimeIcon runtime={agent.runtime} />`,
      sample: (
        <>
          <RuntimeIcon runtime="claude" title="claude" />
          <RuntimeIcon runtime="codex" title="codex" />
          <RuntimeIcon runtime="unknown" title="unknown" />
        </>
      ),
    },
    {
      name: "ModelName",
      from: "ui/ModelName.tsx",
      use: "A model in a line of text: the icon of its runtime, its name and its effort. The pointer reads its full name.",
      code: `<ModelName model={task.model} />`,
      sample: (
        <>
          <ModelName model={{ name: "codex-gpt-6.3-astra-xhigh", runtime: "codex", effort: "xhigh" }} />
          <ModelName model={{ name: "claude-haiku-4.5", runtime: "claude", effort: null }} />
        </>
      ),
    },
    {
      name: "Wordmark",
      from: "@pier/design/brand",
      use: "Pier's name in pixels; clicking the beacon flashes PIER in Morse code.",
      code: `<Wordmark />`,
      sample: (
        <>
          <Wordmark compact />
          <Wordmark />
          <Wordmark large />
        </>
      ),
    },
    {
      name: "PierMark",
      from: "@pier/design/brand",
      use: "The lighthouse alone, where the name would not fit.",
      code: `<PierMark className="size-6 text-brand" />`,
      sample: <PierMark className="size-6.75 text-brand" />,
    },
  ],
};
