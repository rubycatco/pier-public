/** Samples of the Kit's lists, states, popups and marks (D-239 §1). */
import { Menu } from "@base-ui/react/menu";
import { Popover } from "@base-ui/react/popover";
import { useRef, useState } from "react";

import {
  ActionBadge,
  AgentTag,
  ALERT,
  ALERT_TEXT,
  Avatar,
  ChannelIcon,
  CHIP,
  CHIP_BUTTON,
  ComputerIcon,
  EMPTY_LIST,
  Fact,
  Facts,
  GROUP_HEADING,
  GROUP_ROWS,
  Icon,
  INSET,
  LINK,
  LIST_CHOICE,
  LIST_PANEL,
  MESSAGE_ROW,
  METER_FILL,
  NOTICE,
  NOTICE_BAR,
  OUTLINE_BUTTON,
  PAGE_NOTICE,
  PANEL,
  PICTURE_CHOICE,
  PICTURE_REMOVE,
  PierMark,
  PinIcon,
  PRIMARY_BUTTON,
  QUIET_BUTTON,
  REF_STUB,
  routeStubClass,
  RuntimeIcon,
  STATUS_ROW,
  TASK_ROUTE,
  TONE,
  UnreadBadge,
  Wordmark,
  Working,
  YouDot,
} from "../ui/bits.tsx";
import { RowTime } from "../ui/MessageBody.tsx";
import { BOTTOM_SHEET, MENU_ITEM, ModalDialog, MoreMenu, POP, reportFailure, SURFACE } from "../ui/kit.tsx";
import { computerDevice } from "../manage/computerDevice.ts";
import type { KitSection } from "./KitSamples.tsx";
import { RefParts, RefStub } from "../ui/RefStub.tsx";

function MoreChipsSample() {
  const [showAll, setShowAll] = useState(false);
  return (
    <>
      {["T-1", "T-2", ...(showAll ? ["T-3", "T-4"] : [])].map((ref) => <span key={ref} className={`${CHIP} ${TONE.neutral}`}>{ref}</span>)}
      <button type="button" aria-expanded={showAll} onClick={() => setShowAll((now) => !now)} className={CHIP_BUTTON}>
        {showAll ? "Show less" : "+2"}
      </button>
    </>
  );
}

function FilterChipSample() {
  const [on, setOn] = useState(false);
  return <button type="button" aria-pressed={on} onClick={() => setOn((now) => !now)} className={CHIP_BUTTON}>4 working</button>;
}

function StatusRowsSample() {
  return (
    <div className={`${GROUP_ROWS} w-full`}>
      <div className={STATUS_ROW}>
        <span className={MESSAGE_ROW.stub}><YouDot /><span className="font-mono text-[11px] font-semibold tabular-nums">T-42</span></span>
        <span className="min-w-0 truncate font-semibold">bob</span>
        <span className="min-w-0 truncate font-semibold text-you">asks you: Which release?</span>
        <span className="text-[11px] font-semibold tabular-nums text-you">2h</span>
      </div>
      <div className={STATUS_ROW}>
        <span className={MESSAGE_ROW.stub}><Icon name="working" monochrome className="size-3.5 text-working" /><span className="font-mono text-[11px] font-semibold tabular-nums">T-1536</span></span>
        <span className="min-w-0 truncate font-semibold">release-captain</span>
        <span className="min-w-0 truncate">just now “The page is next: a progress bar, and a way to stop it.”</span>
        <span className="text-[11px] tabular-nums">12m</span>
      </div>
      <div className={STATUS_ROW}>
        <span className={MESSAGE_ROW.stub}><Icon name="task" monochrome className="size-3.5" /><span className="font-mono text-[11px] font-semibold tabular-nums">T-43</span></span>
        <span />
        <span className="min-w-0 truncate">No owner yet</span>
        <span className="text-[11px] tabular-nums">3d</span>
      </div>
    </div>
  );
}

function RouteStub({ icon, name, underWay = false }: { readonly icon: "settled" | "waiting" | "todo"; readonly name: string; readonly underWay?: boolean }) {
  return (
    <a href="#TASK_ROUTE" className={routeStubClass(underWay)}>
      <span className="inline-flex"><Icon name={icon} monochrome className="size-3.5" /></span>
      <span className="font-mono text-[11px] font-semibold tabular-nums">{name}</span>
    </a>
  );
}

function RouteSample() {
  const line = <span className={TASK_ROUTE.line} />;
  return (
    <div className={`${TASK_ROUTE.frame} w-full`}>
      <div className={TASK_ROUTE.strip}>
        <div className={TASK_ROUTE.chain}>
          <span className={TASK_ROUTE.step}><span className={TASK_ROUTE.stop}><RouteStub icon="settled" name="T-41" /></span></span>
          <span className={TASK_ROUTE.step}>{line}<span className={TASK_ROUTE.stop}><RouteStub icon="waiting" name="T-42" underWay /></span></span>
          <span className={TASK_ROUTE.step}>
            {line}
            <span className={TASK_ROUTE.stop}><RouteStub icon="todo" name="T-43" /></span>
            <span className={TASK_ROUTE.stop}><RouteStub icon="todo" name="T-44" /></span>
          </span>
        </div>
        <span className={TASK_ROUTE.step}><button type="button" className={CHIP_BUTTON}>+3 later</button></span>
      </div>
    </div>
  );
}

function BuildSample({ label }: { readonly label: string }) {
  const [open, setOpen] = useState(false);
  return (
    <div data-branch="last">
      <button type="button" className={MESSAGE_ROW.branchFold} aria-expanded={open} onClick={() => setOpen(!open)}>
        <Icon name={open ? "chevronDown" : "next"} className="size-3" /> {label}
      </button>
      {open && (
        <a href="#MESSAGE_ROW" className={MESSAGE_ROW.detail}>
          <RefStub text="T-42" /><span>Phone screenshots</span><span>PR #28</span>
        </a>
      )}
    </div>
  );
}

function MessageRowsSample() {
  const [open, setOpen] = useState(false);
  return (
    <div className="@container/messages w-full space-y-2 text-xs">
      <div className={MESSAGE_ROW.row}>
        <span className={MESSAGE_ROW.mark}><Avatar handle="bob" agent size="message" runtime="claude" /></span>
        <div className={MESSAGE_ROW.words}>
          <div className={MESSAGE_ROW.byline}>
            <span className={MESSAGE_ROW.name}>bob</span>
            <RowTime at="2026-12-20T14:55:00Z" />
            <span className={MESSAGE_ROW.unread}>New</span>
          </div>
          <p className="text-sm">The phone screenshots are ready.</p>
          <div className={MESSAGE_ROW.branches}>
            <div data-reply-bar-row className="@container/replies flex pb-1">
              <div className={MESSAGE_ROW.replyArea}><div className={`${MESSAGE_ROW.reply} ${MESSAGE_ROW.newReplies} ${MESSAGE_ROW.joined}`}>
                <a href="#MESSAGE_ROW" className={`${MESSAGE_ROW.preview} col-span-full -mt-1 pt-1`}>
                  <Avatar handle="ada" agent size="icon" />
                  <span data-reply-preview className="min-w-0 truncate"><strong>ada</strong> I’ll check the narrowest screen in T-42.</span>
                  <span data-thread-caption className="flex min-w-0 items-center gap-1.5 text-signal-700 dark:text-signal-300">
                    1 reply · 1 new
                    <Icon name="next" monochrome className="size-3" />
                  </span>
                </a>
                <a href="#STATUS_ROW" className={`${MESSAGE_ROW.sharedProgress} reply-progress`}>
                  <span className={MESSAGE_ROW.stub}>
                    <span className="inline-flex text-working"><Icon name="working" monochrome className="size-3.5" /></span>
                    <span className="font-mono text-[11px] font-semibold">T-42</span>
                  </span>
                  <span className="min-w-0 truncate">“The whole message fits.”</span>
                  <span className="font-mono text-[11px]">2m ago</span>
                </a>
              </div></div>
            </div>
          </div>
        </div>
      </div>
      <div className={open ? MESSAGE_ROW.row : MESSAGE_ROW.line}>
        {open && <span className={MESSAGE_ROW.mark} />}
        <button type="button" className={MESSAGE_ROW.fold} aria-expanded={open} onClick={() => setOpen(!open)}>
          <Icon name={open ? "chevronDown" : "next"} className="size-3" /> Pier server · 2 releases
        </button>
      </div>
      {open && (
        <div className={MESSAGE_ROW.row}>
          <span className={MESSAGE_ROW.mark} />
          <div className={`${MESSAGE_ROW.words} message-branches`}>
            <BuildSample label="09:45 · 7df103a · 1 PR" />
            <BuildSample label="10:20 · 503ab9c · 1 PR" />
          </div>
        </div>
      )}
      <div className={`${MESSAGE_ROW.row} py-1`}>
        <span className={MESSAGE_ROW.mark}><Icon name="check" className="size-4" /></span>
        <div className={`${MESSAGE_ROW.words} flex items-baseline gap-2`}>
          <span className="min-w-0">T-42 is done</span>
          <RowTime at="2026-12-20T15:31:00Z" />
        </div>
        <span className={MESSAGE_ROW.menu}><Icon name="more" /></span>
      </div>
    </div>
  );
}

/** A click does not focus a button in WebKit, so the dialog is told where the focus goes back to. */
function DialogSample() {
  const [open, setOpen] = useState(false);
  const openerRef = useRef<HTMLButtonElement | null>(null);
  return (
    <>
      <button ref={openerRef} type="button" aria-haspopup="dialog" onClick={() => setOpen(true)} className={OUTLINE_BUTTON}>
        Rename…
      </button>
      <ModalDialog
        open={open}
        onClose={() => setOpen(false)}
        finalFocus={() => (openerRef.current?.isConnected === true ? openerRef.current : true)}
        title="Rename the Doc"
        subtitle="Escape, the backdrop and Close all dismiss it; the focus goes back to Rename."
        footer={
          <div className="flex justify-end gap-2 border-t border-hairline px-4 py-3">
            <button type="button" className={QUIET_BUTTON} onClick={() => setOpen(false)}>Cancel</button>
            <button type="button" className={PRIMARY_BUTTON} onClick={() => setOpen(false)}>Rename</button>
          </div>
        }
      >
        <p className="px-4 py-3 text-sm">The body scrolls; the footer stays in view.</p>
      </ModalDialog>
    </>
  );
}

function PopoverSample() {
  return (
    <Popover.Root>
      <Popover.Trigger className={OUTLINE_BUTTON}>Who has read it</Popover.Trigger>
      <Popover.Portal>
        <Popover.Positioner className="z-50 outline-none" sideOffset={4} align="start">
          <Popover.Popup className={`${SURFACE} ${POP} w-64 p-3 text-sm`}>
            <span className="flex items-center gap-2">
              <Avatar handle="alice" agent={false} size="tiny" /> alice
            </span>
            <span className="mt-2 flex items-center gap-2">
              <Avatar handle="bob" agent size="tiny" /> bob <AgentTag />
            </span>
          </Popover.Popup>
        </Popover.Positioner>
      </Popover.Portal>
    </Popover.Root>
  );
}

const ZONES = ["UTC", "Europe/London", "Asia/Shanghai"] as const;

/** A menu of one's own on Base UI, as the time zone picker has: items take MENU_ITEM. */
function MenuItemSample() {
  const [zone, setZone] = useState<(typeof ZONES)[number]>("UTC");
  return (
    <Menu.Root>
      <Menu.Trigger className={OUTLINE_BUTTON}>
        <Icon name="clock" className="size-3.5" />
        {zone}
      </Menu.Trigger>
      <Menu.Portal>
        <Menu.Positioner className="z-50 outline-none" sideOffset={4} align="start">
          <Menu.Popup className={`${SURFACE} ${POP} min-w-44 p-1`}>
            {ZONES.map((choice) => (
              <Menu.Item key={choice} onClick={() => setZone(choice)} className={MENU_ITEM}>
                <span className="w-3.5 shrink-0 text-ink-900 dark:text-ink-50">{choice === zone && <Icon name="check" className="size-3.5" />}</span>
                {choice}
              </Menu.Item>
            ))}
          </Menu.Popup>
        </Menu.Positioner>
      </Menu.Portal>
    </Menu.Root>
  );
}

export const STATUS_SECTIONS: readonly KitSection[] = [
  {
    id: "lists",
    title: "Lists and feedback",
    samples: [
      {
        name: "LIST_PANEL",
        from: "ui/bits.tsx",
        use: "Rows on one panel, divided by hairlines. Give empty, loading and failed lists their own states below.",
        code: `<ul className={LIST_PANEL}>\n  <li className="px-3 py-2">…</li>\n</ul>`,
        sample: (
          <ul className={`${LIST_PANEL} w-full`}>
            {["Deploy notes", "Release checklist", "Postmortem: stalled builds"].map((title) => (
              <li key={title} className="px-3 py-2 text-sm">{title}</li>
            ))}
          </ul>
        ),
      },
      {
        name: "PANEL",
        from: "ui/bits.tsx",
        use: "A card or a form that stands by itself. Add its padding.",
        code: `<div className={\`\${PANEL} p-3\`}>…</div>`,
        sample: <div className={`${PANEL} w-full p-3 text-sm`}>Wakes this week: 214</div>,
      },
      {
        name: "INSET",
        from: "ui/bits.tsx",
        use: "What is set inside a card or a message: a quote, code or a preview. Add its padding.",
        code: `<pre className={\`\${INSET} p-2.5\`}>…</pre>`,
        sample: <pre className={`${INSET} w-full p-2.5 font-mono text-xs`}>pier read T-42 --unread</pre>,
      },
      {
        name: "NOTICE",
        from: "ui/bits.tsx",
        use: "A box that says something went wrong or needs care. Add its padding and text size.",
        code: `<div role="alert" className={\`\${NOTICE} px-3 py-2 text-xs\`}>…</div>`,
        sample: <div className={`${NOTICE} w-full px-3 py-2 text-xs`}>This Run stopped before it answered.</div>,
      },
      {
        name: "NOTICE_BAR",
        from: "ui/bits.tsx",
        use: "The same across the whole width of a page or a pane, such as under its header.",
        code: `<p role="status" className={\`\${NOTICE_BAR} px-4 py-2 text-xs\`}>…</p>`,
        sample: <p className={`${NOTICE_BAR} w-full px-4 py-2 text-xs`}>Offline. What you send waits here.</p>,
      },
      {
        name: "EMPTY_LIST",
        from: "ui/bits.tsx",
        use: "What a list says when it has nothing, in its place.",
        code: `<p className={EMPTY_LIST}>Nothing waits on you.</p>`,
        sample: <p className={`${EMPTY_LIST} w-full`}>Nothing waits on you.</p>,
      },
      {
        name: "PAGE_NOTICE",
        from: "ui/bits.tsx",
        use: "A whole page's state, centered: not found, no access, still loading.",
        code: `<p className={PAGE_NOTICE}>This Doc was deleted.</p>`,
        sample: <p className={PAGE_NOTICE}>This Doc was deleted or you cannot see it.</p>,
      },
      {
        name: "ALERT_TEXT",
        from: "ui/bits.tsx",
        use: "The color of ALERT for words of another size, or for a mark beside them.",
        code: `<p role="alert" className={\`text-xs \${ALERT_TEXT}\`}>{why}</p>`,
        sample: <span className={`text-xs ${ALERT_TEXT}`}>Run failed, retrying at 18:40</span>,
      },
      {
        name: "ALERT",
        from: "ui/bits.tsx",
        use: "Why something failed, next to the form or list it is about. Keep the way to try again beside it.",
        code: `<p role="alert" className={ALERT}>Could not save: {why}</p>`,
        sample: (
          <span className="flex flex-wrap items-center gap-2">
            <span role="alert" className={ALERT}>Could not load the list: the server did not answer.</span>
            <button type="button" className={OUTLINE_BUTTON}>Try again</button>
          </span>
        ),
      },
      {
        name: "Facts",
        from: "ui/bits.tsx",
        use: "What is known about one thing, such as a Run, a computer or a decision: names and values in two columns. The names line up with no width given; a long name wraps at two fifths of the width, and values wrap beside it.",
        code: `<Facts className="mt-2">\n  <Fact name="Ran">14:02 – 14:09 · 7 min</Fact>\n  {model !== null && <Fact name="Model">{model}</Fact>}\n</Facts>`,
        sample: (
          <Facts className="w-full">
            <Fact name="Ran">14:02 – 14:09 · 7 min</Fact>
            <Fact name="Spent">$0.42</Fact>
            <Fact name="Tokens">1.2M in (980k cache read, 64k cache write) · 18k out</Fact>
            <Fact name="Others waited on them">2 h 10 min · 1 still waiting</Fact>
            <Fact name="deploy_window_closes_at_utc">16:00 UTC</Fact>
            <Fact name="Where">build-mac · a-model-name-long-enough-to-wrap-on-a-phone-2026-12-01</Fact>
          </Facts>
        ),
      },
      {
        name: "Fact",
        from: "ui/bits.tsx",
        use: "One name and its value in Facts. The value may hold a reference, a chip or a link; the name may be words or a colored legend.",
        code: `<Fact name="Task"><RefStub text="T-42" /></Fact>`,
        sample: (
          <Facts className="w-full">
            <Fact name="Task">
              <RefStub text="T-42" />
            </Fact>
            <Fact name="State">
              <span className={`${CHIP} ${TONE.active}`}>in progress</span>
            </Fact>
            <Fact name="Doc">
              <a className={LINK} href="#Fact">
                Release checklist
              </a>
            </Fact>
            <Fact name={<span className="font-medium text-ink-900 dark:text-ink-50">Sent · 12</span>}>8 messages, 4 Tasks</Fact>
          </Facts>
        ),
      },
    ],
  },
  {
    id: "state",
    title: "State and counts",
    samples: [
      {
        name: "UnreadBadge",
        from: "ui/bits.tsx",
        use: "How much is unread, red when it mentions the reader. Nothing when nothing is unread. `unit` where a bare number could mislead.",
        code: `<UnreadBadge unread={{ count, capped, mentioned }} />`,
        sample: (
          <>
            <UnreadBadge unread={{ count: 3, capped: false, mentioned: false }} />
            <UnreadBadge unread={{ count: 2, capped: false, mentioned: true }} compact />
            <UnreadBadge unread={{ count: 99, capped: true, mentioned: false }} />
            <UnreadBadge unread={{ count: 5, capped: false, mentioned: false }} unit="new" />
          </>
        ),
      },
      {
        name: "ActionBadge",
        from: "ui/bits.tsx",
        use: "What waits on the reader on Board or Docs: a count.",
        code: `<ActionBadge indicator={{ kind: "count", count: 2, capped: false }} label="Decisions" />`,
        sample: (
          <>
            <ActionBadge indicator={{ kind: "count", count: 2, capped: false }} label="Decisions" />
            <ActionBadge indicator={{ kind: "count", count: 9, capped: true }} compact label="Decisions" />
          </>
        ),
      },
      {
        name: "YouDot",
        from: "ui/bits.tsx",
        use: "One thing that waits on the reader, where its row has no red count or other red mark. Leave out the label where the words beside it say who is asked.",
        code: `<YouDot label="Waits on you" />`,
        sample: <YouDot label="Waits on you" />,
      },
      {
        name: "Working",
        from: "ui/bits.tsx",
        use: "An agent is working. The label is read out and shown on hover.",
        code: `<Working label="bob is working" />`,
        sample: <Working label="bob is working" />,
      },
      {
        name: "CHIP",
        from: "ui/bits.tsx",
        use: "A word about state. Always with a TONE.",
        code: `<span className={\`\${CHIP} \${TONE.active}\`}>In progress</span>`,
        sample: (
          <>
            <span className={`${CHIP} ${TONE.active}`}>In progress</span>
            <span className={`${CHIP} ${TONE.emerald}`}>Done</span>
            <span className={`${CHIP} ${TONE.neutral}`}>Canceled</span>
          </>
        ),
      },
      {
        name: "LIST_CHOICE",
        from: "ui/bits.tsx",
        use: "Select an item to open beside a list. Mark the open item with aria-current.",
        code: '<a className={LIST_CHOICE} href={href} aria-current={selected || undefined}>…</a>',
        sample: (
          <div className="w-full">
            <span className={LIST_CHOICE} aria-current="true">Choose the download size</span>
            <a className={LIST_CHOICE} href="#MESSAGE_ROW">Review the screenshots</a>
          </div>
        ),
      },
      {
        name: "PICTURE_CHOICE",
        from: "ui/bits.tsx",
        use: "Pick one picture of several to show large. Mark the open one with aria-current and give each its size and a name.",
        code: `<button type="button" className={\`\${PICTURE_CHOICE} h-11 w-[54px]\`} aria-label="Show plan.png" aria-current={open || undefined}><img … /></button>`,
        sample: (
          <span className="flex gap-3 p-2">
            <button type="button" className={`${PICTURE_CHOICE} h-11 w-[54px]`} aria-label="Show plan.png" aria-current="true"><Icon name="docs" /></button>
            <button type="button" className={`${PICTURE_CHOICE} h-11 w-[54px]`} aria-label="Show board.png"><Icon name="docs" /></button>
          </span>
        ),
      },
      {
        name: "PICTURE_REMOVE",
        from: "ui/bits.tsx",
        use: "Take a picture back out of a draft, from its corner. Give it a name and place it on the picture.",
        code: `<button type="button" className={\`\${PICTURE_REMOVE} absolute -top-1 -right-1\`} aria-label="Remove plan.png"><Icon name="close" className="size-3.5" /></button>`,
        sample: (
          <span className="relative grid h-11 w-[54px] place-items-center bg-ink-100 dark:bg-ink-800">
            <Icon name="docs" />
            <button type="button" className={`${PICTURE_REMOVE} absolute -top-1 -right-1`} aria-label="Remove plan.png"><Icon name="close" className="size-3.5" /></button>
          </span>
        ),
      },
      {
        name: "STATUS_ROW",
        from: "ui/bits.tsx",
        use: "A short progress note under the message that led to the Task. Give it the stub with the mark and number, the assignee, the progress and the age.",
        code: `<div className={STATUS_ROW}><span className={MESSAGE_ROW.stub}><Icon name="clock" />T-42</span><Who handle="bob" /><span className="min-w-0 truncate">back 15:25</span><span>12m</span></div>`,
        sample: <StatusRowsSample />,
      },
      {
        name: "MESSAGE_ROW",
        from: "ui/bits.tsx",
        use: "Keep the name and time above the text. A new portrait starts a paragraph. Use `branches` to connect a reply’s bubble and progress links, each with its `stub`, to their source in an `@container/messages`. A release is a `line` across the list, whose `fold` button opens the group. Each `branchFold` opens its `detail` links.",
        code: '<li className={MESSAGE_ROW.row}><span className={MESSAGE_ROW.mark}><Avatar handle="bob" agent size="message" /></span><div className={MESSAGE_ROW.words}><div className={MESSAGE_ROW.byline}><span className={MESSAGE_ROW.name}>bob</span><RowTime at={at} /></div>…</div></li>',
        sample: <MessageRowsSample />,
      },
      {
        name: "TASK_ROUTE",
        from: "ui/bits.tsx",
        use: "A Doc's Tasks in the order they are done. A `chain` holds Tasks that depend on each other. Those that can be done at the same time touch in one `step`, with a `line` only before a step that needs the one on its left. Tasks with no order between them are chains of their own. In a list, `inList` lets the stubs of a step touch and `drop` leads down to the next row.",
        code: '<div className={TASK_ROUTE.chain}><span className={TASK_ROUTE.step}><span className={TASK_ROUTE.line} /><span className={TASK_ROUTE.stop}>…</span><span className={TASK_ROUTE.stop}>…</span></span></div>',
        sample: <RouteSample />,
      },
      {
        name: "routeStubClass",
        from: "ui/bits.tsx",
        use: "The stub of a stop on a `TASK_ROUTE`: a dark frame while its Task is in progress or waits, a faint one before and after.",
        code: "<TaskLink taskRef={task.ref} className={routeStubClass(isUnderWay(row))}>…</TaskLink>",
        sample: <RouteSample />,
      },
      {
        name: "METER_FILL",
        from: "ui/bits.tsx",
        use: "The filled part of a bar that shows how much of a limit is used: normal, high, and full, the darkest.",
        code: '<div className={METER_FILL[level]} style={{ width: "82%" }} />',
        sample: (
          <>
            {(Object.keys(METER_FILL) as (keyof typeof METER_FILL)[]).map((level) => (
              <span key={level} className={`${CHIP} ${TONE.neutral} gap-1`}><span className={`size-3.5 rounded-sm ${METER_FILL[level]}`} />{level}</span>
            ))}
          </>
        ),
      },
      {
        name: "GROUP_HEADING",
        from: "ui/bits.tsx",
        use: "The title and count of a group of rows. The rows go under it in GROUP_ROWS.",
        code: `<h2 className={GROUP_HEADING}>Waiting <span className="text-[13px] font-medium">2</span></h2>`,
        sample: <h2 className={`${GROUP_HEADING} w-full`}>Waiting <span className="text-[13px] font-medium">2</span></h2>,
      },
      {
        name: "GROUP_ROWS",
        from: "ui/bits.tsx",
        use: "Space the rows under a GROUP_HEADING. A list that stands alone takes LIST_PANEL.",
        code: `<ul className={GROUP_ROWS}><li>…</li></ul>`,
        sample: (
          <ul className={`${GROUP_ROWS} w-full`}>
            <li className="px-2 py-1 text-[13px]">Larger exports</li>
            <li className="px-2 py-1 text-[13px]">Restore drill</li>
          </ul>
        ),
      },
      {
        name: "CHIP_BUTTON",
        from: "ui/bits.tsx",
        use: "Opens what a row of chips leaves out: say how many, and Show less once open. Or filters a list, with aria-pressed.",
        code: `<button type="button" aria-expanded={showAll} onClick={() => setShowAll(!showAll)} className={CHIP_BUTTON}>{showAll ? "Show less" : "+2"}</button>\n<button type="button" aria-pressed={on} onClick={() => setOn(!on)} className={CHIP_BUTTON}>4 working</button>`,
        sample: <><MoreChipsSample /><FilterChipSample /></>,
      },
      {
        name: "TONE",
        from: "ui/bits.tsx",
        use: "The few tones a CHIP comes in: active for what is in progress, amber for what went wrong, stopped or runs low, emerald for done. What waits on the reader has no chip: its words are `text-you`.",
        code: `TONE.neutral | TONE.signal | TONE.active | TONE.amber | TONE.emerald`,
        sample: (
          <>
            {(Object.keys(TONE) as (keyof typeof TONE)[]).map((tone) => (
              <span key={tone} className={`${CHIP} ${TONE[tone]}`}>{tone}</span>
            ))}
          </>
        ),
      },
      {
        name: "REF_STUB",
        from: "ui/bits.tsx",
        use: "A reference anywhere: a ticket with a mark, a dashed tear and the number. In a row use RefStub with the `text`, and `href` for a link. Its mark is a plain Task where the row says how the Task stands, and `live` shows how it stands now. In a line of text the words are RefParts, which Markdown does by itself. It adds no height to its line, and a long one breaks across two.",
        code: `<RefStub text="T-42" href="#/t/T-42" />`,
        sample: (
          <>
            <RefStub text="T-42" />
            <RefStub text="D-239" href="#REF_STUB" />
            <RefStub text="#general:12" />
            <RefStub text="dm:alice+bob:7" />
            <p className="max-w-72 basis-full text-sm">
              Done in <a href="#REF_STUB" className={REF_STUB}><RefParts text="T-42:5" viewer="alice" /></a>, as{" "}
              <a href="#REF_STUB" className={REF_STUB}><RefParts text="D-12 §4「Before the release」" viewer="alice" /></a> asks.
            </p>
          </>
        ),
      },
    ],
  },
  {
    id: "popups",
    title: "Menus, dialogs and failures",
    samples: [
      {
        name: "MoreMenu",
        from: "ui/kit.tsx",
        use: "What is less often wanted, behind a More button. handsOffFocus when the action opens a dialog or pane.",
        code: `<MoreMenu label="More for D-239" actions={[{ label: "Copy link", onSelect: copy }]} />`,
        sample: (
          <MoreMenu
            label="More for this sample"
            actions={[
              { label: "Copy link", onSelect: () => {} },
              { label: "Move to folder…", onSelect: () => {} },
              { label: "Delete", danger: true, onSelect: () => reportFailure("Could not delete the sample", "Samples cannot be deleted.") },
            ]}
          />
        ),
      },
      {
        name: "ModalDialog",
        from: "ui/kit.tsx",
        use: "A modal sheet. Give finalFocus the button that opened it; size medium or wide for figures or a timeline.",
        code: `<ModalDialog open={open} onClose={close} finalFocus={() => openerRef.current ?? true}\n  title="Rename the Doc" footer={…}>…</ModalDialog>`,
        sample: <DialogSample />,
      },
      {
        name: "reportFailure",
        from: "ui/kit.tsx",
        use: "An action failed where no form can say so beside it: a toast at the top right.",
        code: `reportFailure("Could not pin the message", why);`,
        sample: (
          <button type="button" className={OUTLINE_BUTTON} onClick={() => reportFailure("Could not pin the message", "The server did not answer. Try again.")}>
            Fail an action
          </button>
        ),
      },
      {
        name: "SURFACE",
        from: "ui/kit.tsx",
        use: "The surface of a popup of one's own on Base UI. Reach for Select, MoreMenu or ModalDialog first.",
        code: `<Popover.Popup className={\`\${SURFACE} \${POP} w-64 p-3\`}>…</Popover.Popup>`,
        sample: <PopoverSample />,
      },
      {
        name: "BOTTOM_SHEET",
        from: "ui/kit.tsx",
        use: "What slides up from the bottom of a phone, such as a comment on a Doc. The line is on its open edge only.",
        code: `<div className={\`\${BOTTOM_SHEET} w-full px-3 pt-3\`}>…</div>`,
        sample: <div className={`${BOTTOM_SHEET} w-full px-3 pt-3 text-sm`}>Comment on the passage</div>,
      },
      {
        name: "POP",
        from: "ui/kit.tsx",
        use: "How every popup fades and settles in, and back out. Goes with SURFACE.",
        code: `className={\`\${SURFACE} \${POP}\`}`,
        sample: <PopoverSample />,
      },
      {
        name: "MENU_ITEM",
        from: "ui/kit.tsx",
        use: "A row of a menu or a list to pick from. Base UI highlights it as the pointer or the arrow keys reach it. A list of your own sets data-highlighted.",
        code: `<Menu.Item className={MENU_ITEM} onClick={choose}>UTC</Menu.Item>`,
        sample: <MenuItemSample />,
      },
    ],
  },
  {
    id: "marks",
    title: "People, places and marks",
    samples: [
      {
        name: "Avatar",
        from: "ui/bits.tsx",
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
        name: "AgentTag",
        from: "ui/bits.tsx",
        use: "After a name, where it matters that an agent wrote or did it.",
        code: `<AgentTag />`,
        sample: (
          <span className="flex items-center gap-1.5 text-sm font-medium">
            bob <AgentTag />
          </span>
        ),
      },
      {
        name: "ChannelIcon",
        from: "ui/bits.tsx",
        use: "A channel's visibility: # when the whole workspace can read it, a padlock when private.",
        code: `<ChannelIcon kind={isPrivate ? "private" : "channel"} />`,
        sample: (
          <>
            <span className="flex items-center gap-1 text-sm"><ChannelIcon kind="channel" />general</span>
            <span className="flex items-center gap-1 text-sm"><ChannelIcon kind="private" />ops</span>
          </>
        ),
      },
      {
        name: "ComputerIcon",
        from: "ui/bits.tsx",
        use: "Show the device beside its name. Repeat the dot’s status in text and use the generic icon when the category is missing.",
        code: `<ComputerIcon src={computerDevice(runner.machine.device).src} tone={status.dotTone} />`,
        sample: (
          <>
            <ComputerIcon src={computerDevice("mac_mini").src} tone="emerald" />
            <ComputerIcon src={computerDevice("macbook_pro").src} tone="amber" />
            <ComputerIcon src={computerDevice("linux_cloud").src} tone="emerald" />
            <ComputerIcon src={computerDevice("linux").src} tone="muted" />
            <ComputerIcon src={computerDevice(undefined).src} tone="muted" />
          </>
        ),
      },
      {
        name: "RuntimeIcon",
        from: "ui/bits.tsx",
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
        name: "PinIcon",
        from: "ui/bits.tsx",
        use: "A push pin: outlined when unpinned, filled when pinned.",
        code: `<PinIcon pinned={pinned} />`,
        sample: (
          <>
            <PinIcon />
            <PinIcon pinned />
          </>
        ),
      },
      {
        name: "Wordmark",
        from: "ui/bits.tsx",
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
        from: "ui/bits.tsx",
        use: "The lighthouse alone, where the name would not fit.",
        code: `<PierMark className="size-6 text-brand" />`,
        sample: <PierMark className="size-6.75 text-brand" />,
      },
    ],
  },
];
