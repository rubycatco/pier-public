/** Samples of the Kit's controls: page titles, buttons, icon actions, fields and switches (D-239 §1). */
import { useId, useRef, useState, type MouseEvent } from "react";

import {
  BackLink,
  CheckSquare,
  CHIP,
  CONTENT_TITLE,
  CONTENT_TITLE_FIELD,
  COUNT_BUTTON,
  DANGER_BUTTON,
  Disclosure,
  FIELD,
  FIELD_HELP,
  FIELD_LABEL,
  FIELD_ROW,
  FILTER_SELECT,
  GROUP_LABEL,
  Icon,
  ICON_BUTTON,
  ICON_BUTTON_SM,
  ICON_LABEL_BUTTON,
  ICON_TOGGLE_BUTTON,
  INLINE_QUIET_BUTTON,
  INSET_ROW_BUTTON,
  LINK,
  LINK_BUTTON,
  navRowClass,
  OUTLINE_BUTTON,
  PAGE_REF,
  PAGE_TITLE,
  PinIcon,
  PRESSED_BUTTON,
  PRIMARY_BUTTON,
  QUIET_BUTTON,
  QUIET_SELECT,
  SEARCH_FIELD,
  SECTION_TITLE,
  SEGMENT_GROUP,
  segmentClass,
  tabClass,
  TEXT_BUTTON,
  TONE,
} from "../src/bits.tsx";
import { ICONS, type IconName } from "../src/icons.ts";
import { ModalDialog, NativeSelect, PlaceLinks, Tip } from "../src/kit.tsx";
import { Select, SuggestInput } from "../src/kitSelect.tsx";
import { Segmented } from "../src/Segmented.tsx";

import { ANSWER_SECTION } from "./answerSamples.tsx";
import type { KitSection } from "./sections.ts";

function InsetRowSample() {
  const [open, setOpen] = useState(false);
  return (
    <div className="w-full max-w-md">
      <button type="button" aria-expanded={open} className={INSET_ROW_BUTTON} onClick={() => setOpen(!open)}>
        <Icon name="docs" className="size-3.5 shrink-0" />
        <span className="shrink-0 font-mono">D-12</span>
        <span className="min-w-0 flex-1 truncate">Release plan for the second half of the year</span>
        <span className="shrink-0 tabular-nums">v1 → v3</span>
        <Icon name={open ? "chevronDown" : "next"} className="size-3 shrink-0" />
      </button>
      {open && <p className="border border-t-0 border-hairline p-2 text-xs">What changed.</p>}
    </div>
  );
}

function IconToggleSample() {
  const [on, setOn] = useState(false);
  return (
    <Tip label="Channel details">
      <button type="button" className={ICON_TOGGLE_BUTTON} aria-label="Channel details" aria-pressed={on} onClick={() => setOn(!on)}>
        <Icon name="info" />
      </button>
    </Tip>
  );
}

function PressedSample() {
  const [on, setOn] = useState(true);
  return (
    <button type="button" aria-pressed={on} onClick={() => setOn(!on)} className={on ? PRESSED_BUTTON : OUTLINE_BUTTON}>
      <Icon name="sidebar" className="size-3.5" />
      Details
    </button>
  );
}

const USAGE_LABEL = "Agents' usage here: 6 runs, 1.2M tokens. Open the details.";

/**
 * A count alone or beside icon buttons. Closing its dialog gives focus back to the opener, even when the
 * click did not focus it (WebKit).
 */
function CountButtonSample({ toolbar = false }: { readonly toolbar?: boolean }) {
  const [open, setOpen] = useState(false);
  const openerRef = useRef<HTMLButtonElement | null>(null);
  const openFrom = (event: MouseEvent<HTMLButtonElement>) => {
    openerRef.current = event.currentTarget;
    setOpen(true);
  };
  return (
    <>
      {toolbar ? (
        <>
          <Tip label={USAGE_LABEL}>
            <button type="button" aria-haspopup="dialog" aria-label={USAGE_LABEL} onClick={openFrom} className={ICON_LABEL_BUTTON}>
              <Icon name="runs" />
              <span className="whitespace-nowrap">
                $1.24
                <span className="max-sm:hidden"> · 6 runs</span>
              </span>
            </button>
          </Tip>
          <IconToggleSample />
        </>
      ) : (
        <>
          <Tip label="Mentioned in 3 places">
            <button type="button" aria-haspopup="dialog" aria-label="Mentioned in 3 places" onClick={openFrom} className={COUNT_BUTTON}>
              <Icon name="backlink" className="size-3.5" />
              <span>3</span>
            </button>
          </Tip>
          <button type="button" aria-haspopup="dialog" onClick={openFrom} className={COUNT_BUTTON}>
            <Icon name="backlink" className="size-3.5" />
            <span>Mentioned in 3 places</span>
          </button>
        </>
      )}
      <ModalDialog
        open={open}
        onClose={() => setOpen(false)}
        finalFocus={() => (openerRef.current?.isConnected === true ? openerRef.current : true)}
        title={toolbar ? "Agents' usage here" : "Mentioned in"}
        subtitle="Closing returns the focus to the button that opened it."
      >
        <p className="px-4 py-3 text-sm">The page reads its own figures; the button only shows them.</p>
      </ModalDialog>
    </>
  );
}

function LabeledField({ help }: { readonly help: boolean }) {
  const id = useId();
  return (
    <div className="w-full max-w-sm">
      <label htmlFor={id} className={FIELD_LABEL}>
        Display name
      </label>
      <input id={id} defaultValue="Ada" className={`${FIELD} mt-1 w-full`} />
      {help && <p className={FIELD_HELP}>Shown beside your messages and in the sidebar.</p>}
    </div>
  );
}

function SearchSample() {
  const [query, setQuery] = useState("Harbor");
  return (
    <div className="relative flex w-full items-center">
      <Icon name="search" className="pointer-events-none absolute left-2.5 size-4" />
      <input type="search" aria-label="Filter conversations" placeholder="Filter conversations"
        value={query} onChange={(event) => setQuery(event.target.value)} className={`${SEARCH_FIELD} w-full`} />
      {query !== "" && (
        <button type="button" aria-label="Clear filter" onClick={() => setQuery("")} className={`${ICON_BUTTON} absolute right-1`}>
          <Icon name="close" />
        </button>
      )}
    </div>
  );
}

function FieldSample() {
  return (
    <div className="flex w-full max-w-sm flex-col gap-2">
      <input aria-label="Search Docs" placeholder="Search Docs" className={`${FIELD} w-full`} />
      <textarea aria-label="Note" rows={2} defaultValue="A text area takes the same preset." className={`${FIELD} w-full`} />
      <input aria-label="Disabled field" disabled defaultValue="Disabled" className={`${FIELD} w-full`} />
    </div>
  );
}

const SORTS = [
  { value: "updated", label: "Recently updated" },
  { value: "created", label: "Recently created" },
  { value: "title", label: "Title" },
] as const;

function SelectSample({ filter }: { readonly filter: boolean }) {
  const [sort, setSort] = useState<(typeof SORTS)[number]["value"]>("updated");
  return (
    <>
      <Select
        label="Sort Docs"
        compactLabel={filter && sort === "updated" ? "Updated" : undefined}
        value={sort}
        options={SORTS}
        onChange={setSort}
        className={filter ? FILTER_SELECT : `${FIELD} min-w-44`}
      />
      <Select label="Disabled choice" value="updated" options={SORTS} onChange={() => {}} disabled className={filter ? FILTER_SELECT : `${FIELD} min-w-44`} />
    </>
  );
}

function NativeSelectSample() {
  return (
    <>
      <NativeSelect aria-label="Notification preview" defaultValue="hide">
        <option value="hide">Hide content</option>
        <option value="show">Show source and summary</option>
      </NativeSelect>
      <NativeSelect aria-label="Disabled native choice" disabled>
        <option>Hide content</option>
      </NativeSelect>
    </>
  );
}

function QuietSelectSample() {
  const [value, setValue] = useState("all");
  const options = [
    { value: "all", label: "All assignees", triggerLabel: "Assignee", icon: <Icon name="person" className="size-3.5" /> },
    { value: "ari", label: "Ari" },
    { value: "lee", label: "Lee" },
  ];
  return <Select label="Filter by assignee" value={value} options={options} onChange={setValue} indicator="chevronDown" className={QUIET_SELECT} />;
}

function SuggestSample() {
  const [folder, setFolder] = useState("");
  return (
    <SuggestInput
      label="Folder"
      placeholder="Folder"
      value={folder}
      onChange={setFolder}
      suggestions={["design", "design/kit", "guide", "ops"]}
      className={`${FIELD} w-full max-w-xs`}
    />
  );
}

const VIEWS = ["text", "history", "comments"] as const;
type View = (typeof VIEWS)[number];
const VIEW_LABELS: Readonly<Record<View, string>> = { text: "Text", history: "History", comments: "Comments" };
const SHORT_VIEW_LABELS: Readonly<Record<View, string>> = { text: "Text", history: "History", comments: "Notes" };

function SegmentedSample() {
  const [view, setView] = useState<View>("text");
  return (
    <Segmented
      label="Doc view"
      options={VIEWS}
      labels={VIEW_LABELS}
      shortLabels={SHORT_VIEW_LABELS}
      value={view}
      onChange={setView}
    />
  );
}

/** Links, as `Threads` has them: in a real page each `href` is the view's own address, so it can be copied and gone back to. */
function SegmentLinksSample() {
  const [current, setCurrent] = useState<"unread" | "all">("unread");
  return (
    <nav aria-label="Threads" className={SEGMENT_GROUP}>
      {(["unread", "all"] as const).map((view) => (
        <a
          key={view}
          href="#segmentClass"
          aria-current={current === view ? "page" : undefined}
          onClick={(event) => {
            event.preventDefault();
            setCurrent(view);
          }}
          className={segmentClass(current === view)}
        >
          {view === "unread" ? "Unread" : "All"}
        </a>
      ))}
    </nav>
  );
}

function TabsSample() {
  const [current, setCurrent] = useState<"agents" | "channels" | "computers">("agents");
  return (
    <nav aria-label="Manage sections" className="flex items-center gap-5 border-b border-hairline text-xs">
      {(["agents", "channels", "computers"] as const).map((section) => (
        <a
          key={section}
          href="#tabClass"
          aria-current={current === section ? "page" : undefined}
          onClick={(event) => {
            event.preventDefault();
            setCurrent(section);
          }}
          className={tabClass(current === section)}
        >
          {section === "agents" ? "Agents" : section === "channels" ? "Channels" : "Computers"}
        </a>
      ))}
    </nav>
  );
}

function CheckSquareSample() {
  const [on, setOn] = useState(true);
  return (
    <button type="button" className={QUIET_BUTTON} aria-pressed={on} onClick={() => setOn(!on)}>
      <CheckSquare on={on} />Unread & waiting
    </button>
  );
}

function NavRowsSample() {
  const [expanded, setExpanded] = useState(true);
  const [pinned, setPinned] = useState(false);
  return (
    <div className="@container w-full max-w-xs">
      <button type="button" className={`${navRowClass("jump")} w-full`} onClick={() => setExpanded(true)}>
        <Icon name="search" monochrome className="mx-px size-3.5" />Show all places
      </button>
      <button type="button" className={`${navRowClass("heading")} w-full`} aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>
        <Icon name="chevronDown" className={expanded ? "mx-0.5 size-3" : "mx-0.5 size-3 -rotate-90"} />Places
      </button>
      {expanded && (
        <>
          <div className="group relative flex items-center">
            <a className={`${navRowClass("item")} flex-1`} href="#PlaceLinks">
              <Icon name="hash" className="mx-px size-3.5" />{pinned ? "Pinned places" : "Place links"}
            </a>
            <button type="button" className={`${navRowClass("action")} absolute right-1`} aria-label="Pin places" aria-pressed={pinned} onClick={() => setPinned(!pinned)}>
              <PinIcon pinned={pinned} />
            </button>
          </div>
          <button type="button" className={`${navRowClass("more")} w-full`} onClick={() => setExpanded(false)}>
            <Icon name="more" className="mx-px size-3.5" />Show fewer
          </button>
        </>
      )}
    </div>
  );
}

function PlaceLinksSample() {
  const places = [["runs", "Runs"], ["computers", "Computers"], ["usage", "Token usage"], ["manage", "Manage"], ["settings", "Settings"]] as const;
  const [current, setCurrent] = useState<string>("manage");
  return (
    <div
      className="w-[57px] max-w-full"
      // The sample stays on this page: a click, or Enter on a link, only moves the current place.
      onClick={(event: MouseEvent) => {
        const link = (event.target as Element).closest("a");
        if (link === null) return;
        event.preventDefault();
        setCurrent(new URL(link.href).hash.slice("#PlaceLinks-".length));
      }}
    >
      <PlaceLinks
        vertical
        label="Workspace"
        links={places.map(([id, label]) => ({
          href: `#PlaceLinks-${id}`,
          icon: id,
          label,
          current: id === current,
          count: id === "runs" ? { value: 14, label: "14 at work" } : undefined,
        }))}
      />
    </div>
  );
}

export const CONTROL_SECTIONS: readonly KitSection[] = [
  {
    id: "page-header",
    title: "Page titles",
    samples: [
      {
        name: "PAGE_TITLE",
        from: "@pier/design/bits",
        use: "The name of the page or channel in its header. Use PAGE_REF when only a number names the page.",
        code: `<h1 className={PAGE_TITLE}>Board</h1>`,
        sample: <h1 className={PAGE_TITLE}>Board</h1>,
      },
      {
        name: "PAGE_REF",
        from: "@pier/design/bits",
        use: "A Task or Doc number standing alone in a header. Beside a title use REF_STUB.",
        code: `<h1 className={PAGE_REF}>T-42</h1>`,
        sample: <h1 className={PAGE_REF}>T-42</h1>,
      },
      {
        name: "CONTENT_TITLE",
        from: "@pier/design/bits",
        use: "The full title of a Task, Doc or form below the page header. It can wrap across lines.",
        code: `<h2 className={CONTENT_TITLE}>Release notes for Pier 2</h2>`,
        sample: <h2 className={CONTENT_TITLE}>Release notes for Pier 2</h2>,
      },
      {
        name: "CONTENT_TITLE_FIELD",
        from: "@pier/design/bits",
        use: "A title the reader can write where it stands: a `textarea` of one row in a `CONTENT_TITLE`, whose look it takes. It grows with its words. The placeholder says what it is called without a name.",
        code: `<div className={CONTENT_TITLE}><textarea rows={1} aria-label="Name of the Doc" placeholder="Untitled" className={CONTENT_TITLE_FIELD} /></div>`,
        sample: <div className={CONTENT_TITLE}><textarea rows={1} aria-label="Name of a Doc" placeholder="Untitled" defaultValue="Release notes for Pier 2" className={CONTENT_TITLE_FIELD} /></div>,
      },
      {
        name: "BackLink",
        from: "@pier/design/bits",
        use: "Back to the list a screen came from. Hidden from md up, where the sidebar is that list, unless `always`.",
        code: `<BackLink href="#/docs" label="Back to Docs" />`,
        sample: <BackLink href="#BackLink" label="Back to Docs" always />,
      },
    ],
  },
  {
    id: "form-actions",
    title: "Buttons",
    samples: [
      {
        name: "PRIMARY_BUTTON",
        from: "@pier/design/bits",
        use: "The one thing a form or screen is for, such as Save. Neutral, so the accent stays for focus and selection.",
        code: `<button type="submit" className={PRIMARY_BUTTON} disabled={busy}>Save</button>`,
        sample: (
          <>
            <button type="button" className={PRIMARY_BUTTON}>Save</button>
            <button type="button" className={PRIMARY_BUTTON} disabled>Saving…</button>
          </>
        ),
      },
      {
        name: "QUIET_BUTTON",
        from: "@pier/design/bits",
        use: "Cancel, and other actions that should not compete with the primary one.",
        code: `<button type="button" className={QUIET_BUTTON} onClick={onCancel}>Cancel</button>`,
        sample: (
          <>
            <button type="button" className={QUIET_BUTTON}>Cancel</button>
            <button type="button" className={QUIET_BUTTON} disabled>Cancel</button>
          </>
        ),
      },
      {
        name: "OUTLINE_BUTTON",
        from: "@pier/design/bits",
        use: "One of several actions of equal weight, as tall as the primary one.",
        code: `<button type="button" className={OUTLINE_BUTTON}>\n  <Icon name="copy" className="size-3.5" />Copy link\n</button>`,
        sample: (
          <>
            <button type="button" className={OUTLINE_BUTTON}>
              <Icon name="copy" className="size-3.5" />
              Copy link
            </button>
            <button type="button" className={OUTLINE_BUTTON} disabled>Export</button>
          </>
        ),
      },
      {
        name: "PRESSED_BUTTON",
        from: "@pier/design/bits",
        use: "An outline button while what it turns on is on. Give it aria-pressed.",
        code: `<button type="button" aria-pressed={on} className={on ? PRESSED_BUTTON : OUTLINE_BUTTON}>Details</button>`,
        sample: <PressedSample />,
      },
      {
        name: "DANGER_BUTTON",
        from: "@pier/design/bits",
        use: "What cannot be taken back, once confirmed, usually in a dialog's footer.",
        code: `<button type="button" className={DANGER_BUTTON} onClick={remove}>Delete</button>`,
        sample: (
          <>
            <button type="button" className={DANGER_BUTTON}>Delete</button>
            <button type="button" className={DANGER_BUTTON} disabled>Delete</button>
          </>
        ),
      },
      {
        name: "INLINE_QUIET_BUTTON",
        from: "@pier/design/bits",
        use: "A quiet button inside a line of small text, such as a Task's labels: no taller than the text.",
        code: `<button type="button" className={INLINE_QUIET_BUTTON}>Edit labels</button>`,
        sample: (
          <p className="flex flex-wrap items-center gap-1 text-xs text-ink-600 dark:text-ink-300">
            repo=pier · outcome=D-12
            <button type="button" className={INLINE_QUIET_BUTTON}>Edit labels</button>
          </p>
        ),
      },
      {
        name: "LINK_BUTTON",
        from: "@pier/design/bits",
        use: "Shows the rest of a text in its place.",
        code: `<button type="button" aria-expanded={open} className={LINK_BUTTON}>Show details</button>`,
        sample: <button type="button" className={LINK_BUTTON}>Show details</button>,
      },
      {
        name: "TEXT_BUTTON",
        from: "@pier/design/bits",
        use: "Words that lead to another place on the page and keep their own size and color.",
        code: `<button type="button" className={TEXT_BUTTON}>Answered [12]</button>`,
        sample: <button type="button" className={TEXT_BUTTON}>Answered [12]</button>,
      },
      {
        name: "LINK",
        from: "@pier/design/bits",
        use: "A link in running text: the blue underline tells it from the words around it.",
        code: `<a className={LINK} href={href}>Release notes</a>`,
        sample: (
          <p className="text-sm">
            Read{" "}
            <a className={LINK} href="#LINK">
              the Kit's guide
            </a>{" "}
            before a new page.
          </p>
        ),
      },
    ],
  },
  ANSWER_SECTION,
  {
    id: "icon-actions",
    title: "Icons and icon buttons",
    samples: [
      {
        name: "Icon",
        from: "@pier/design/bits",
        use: "Use a named pixel icon at 16px or 14px. The parent control provides its accessible name. Use monochrome when the icon carries a status color.",
        code: `<Icon name="docs" />\n<Icon name="thread" monochrome className={\`size-3.5 \${ALERT_TEXT}\`} />`,
        sample: (
          <span className="flex flex-wrap gap-2 text-ink-600 dark:text-ink-300">
            {(Object.keys(ICONS) as IconName[]).map((name) => (
              <span key={name} className="flex w-20 flex-col items-center gap-1">
                <span className="flex items-center gap-1">
                  <Icon name={name} />
                  <Icon name={name} className="size-3.5" monochrome />
                </span>
                <code className="font-mono text-[10px]">{name}</code>
              </span>
            ))}
          </span>
        ),
      },
      {
        name: "ICON_BUTTON",
        from: "@pier/design/bits",
        use: "A square button with only an icon. Give it an aria-label, and a Tip saying the same.",
        code: `<Tip label="Copy link">\n  <button type="button" aria-label="Copy link" className={ICON_BUTTON}><Icon name="copy" /></button>\n</Tip>`,
        sample: (
          <>
            <Tip label="Copy link">
              <button type="button" aria-label="Copy link" className={ICON_BUTTON}>
                <Icon name="copy" />
              </button>
            </Tip>
            <Tip label="Search">
              <button type="button" aria-label="Search" className={ICON_BUTTON}>
                <Icon name="search" />
              </button>
            </Tip>
            <button type="button" aria-label="Attach a file (disabled)" className={ICON_BUTTON} disabled>
              <Icon name="attach" />
            </button>
          </>
        ),
      },
      {
        name: "ICON_LABEL_BUTTON",
        from: "@pier/design/bits",
        use: "Show a short label or count next to an icon in a row of icon buttons. Keep the icon at its default size.",
        code: `<Tip label={label}>\n  <button type="button" aria-haspopup="dialog" aria-label={label} className={ICON_LABEL_BUTTON}>\n    <Icon name="runs" />\n    <span>{amount}</span>\n  </button>\n</Tip>`,
        sample: <CountButtonSample toolbar />,
      },
      {
        name: "ICON_TOGGLE_BUTTON",
        from: "@pier/design/bits",
        use: "Show whether an icon button is on with aria-pressed. Give it an accessible name and a Tip.",
        code: `<button type="button" className={ICON_TOGGLE_BUTTON} aria-label="Channel details" aria-pressed={on} onClick={toggle}><Icon name="info" /></button>`,
        sample: <IconToggleSample />,
      },
      {
        name: "ICON_BUTTON_SM",
        from: "@pier/design/bits",
        use: "Use this compact button inside a chip, field, quote card or message toolbar.",
        code: `<button type="button" aria-label="Remove" className={ICON_BUTTON_SM}><Icon name="close" className="size-3.5" /></button>`,
        sample: (
          <span className={`${CHIP} ${TONE.neutral} gap-1`}>
            outcome=D-12
            <Tip label="Remove the label outcome=D-12">
              <button type="button" aria-label="Remove the label outcome=D-12" className={ICON_BUTTON_SM}>
                <Icon name="close" className="size-3.5" />
              </button>
            </Tip>
          </span>
        ),
      },
      {
        name: "Tip",
        from: "@pier/design/kit",
        use: "A label on hover or keyboard focus for a control whose icon already says it. It repeats the aria-label.",
        code: `<Tip label="More"><button type="button" aria-label="More" className={ICON_BUTTON}>…</button></Tip>`,
        sample: (
          <Tip label="Open in a side pane">
            <button type="button" aria-label="Open in a side pane" className={ICON_BUTTON}>
              <Icon name="sidebar" />
            </button>
          </Tip>
        ),
      },
      {
        name: "COUNT_BUTTON",
        from: "@pier/design/bits",
        use: "A standalone count that opens its details. Give a bare count an aria-label and a Tip.",
        code: `<Tip label={label}>\n  <button type="button" aria-haspopup="dialog" aria-label={label} className={COUNT_BUTTON}>\n    <Icon name="backlink" className="size-3.5" />\n    <span>{total}</span>\n  </button>\n</Tip>`,
        sample: <CountButtonSample />,
      },
      {
        name: "INSET_ROW_BUTTON",
        from: "@pier/design/bits",
        use: "A row inside a message or a card that opens its details under it, or a link to them. Let the name be cut and keep the rest whole.",
        code: `<button type="button" aria-expanded={open} className={INSET_ROW_BUTTON} onClick={toggle}>\n  <Icon name="docs" className="size-3.5 shrink-0" />\n  <span className="min-w-0 flex-1 truncate">{title}</span>\n  <span className="shrink-0">{versions}</span>\n  <Icon name={open ? "chevronDown" : "next"} className="size-3 shrink-0" />\n</button>`,
        sample: <InsetRowSample />,
      },
    ],
  },
  {
    id: "fields",
    title: "Fields and filters",
    samples: [
      {
        name: "FIELD",
        from: "@pier/design/bits",
        use: "Inputs and text areas. Add the width. 16px on phones, so iOS does not zoom in.",
        code: `<input className={\`\${FIELD} w-full\`} />`,
        sample: <FieldSample />,
      },
      {
        name: "SEARCH_FIELD",
        from: "@pier/design/bits",
        use: "A list filter with a search icon. Place a clear button on the right when there is text.",
        code: `<input type="search" aria-label="Filter conversations" placeholder="Filter conversations" className={\`\${SEARCH_FIELD} w-full\`} />`,
        sample: <SearchSample />,
      },
      {
        name: "FIELD_LABEL",
        from: "@pier/design/bits",
        use: "A field's visible label, tied to it with htmlFor.",
        code: `<label htmlFor={id} className={FIELD_LABEL}>Display name</label>\n<input id={id} className={\`\${FIELD} mt-1 w-full\`} />`,
        sample: <LabeledField help={false} />,
      },
      {
        name: "FIELD_HELP",
        from: "@pier/design/bits",
        use: "A sentence under a field on what it is for or what it accepts.",
        code: `<p className={FIELD_HELP}>Shown beside your messages.</p>`,
        sample: <LabeledField help />,
      },
      {
        name: "Disclosure",
        from: "@pier/design/bits",
        use: "Expand a list row in place. Its optional detail stays visible while the row is closed.",
        code: `<Disclosure label="Members" detail="1 watching">Ari is watching.</Disclosure>`,
        sample: (
          <div className="w-full">
            <Disclosure label="Members" detail="1 watching">Ari is watching.</Disclosure>
          </div>
        ),
      },
      {
        name: "SECTION_TITLE",
        from: "@pier/design/bits",
        use: "The title of a section of a page or a pane. Name a group inside it with GROUP_LABEL.",
        code: `<h2 className={SECTION_TITLE}>Notifications</h2>`,
        sample: <h2 className={SECTION_TITLE}>Notifications</h2>,
      },
      {
        name: "GROUP_LABEL",
        from: "@pier/design/bits",
        use: "The heading of a small group of rows or settings.",
        code: `<h3 className={GROUP_LABEL}>Waiting on you</h3>`,
        sample: <h3 className={GROUP_LABEL}>Waiting on you</h3>,
      },
      {
        name: "Select",
        from: "@pier/design/kitSelect",
        use: "One value out of a few, from a menu. The trigger takes its look from the class: FIELD in a form.",
        code: `<Select label="Sort Docs" value={sort} options={SORTS} onChange={setSort}\n  className={\`\${FIELD} min-w-44\`} />`,
        sample: <SelectSample filter={false} />,
      },
      {
        name: "NativeSelect",
        from: "@pier/design/kit",
        use: "The browser's own select, for a choice that has to work before the page's effects have run. Everywhere else use Select.",
        code: `<NativeSelect id="preview" value={value} onChange={choose}>\n  <option value="hide">Hide content</option>\n</NativeSelect>`,
        sample: <NativeSelectSample />,
      },
      {
        name: "FILTER_SELECT",
        from: "@pier/design/bits",
        use: "A compact Select for filters and sorting, also beside a text field. compactLabel is what a phone shows.",
        code: `<Select label="Sort Docs" compactLabel="Updated" value={sort} options={SORTS}\n  onChange={setSort} className={FILTER_SELECT} />`,
        sample: <SelectSample filter />,
      },
      {
        name: "FIELD_ROW",
        from: "@pier/design/bits",
        use: "A field and what goes with it, all as tall as the field. Add the gap.",
        code: `<div className={\`\${FIELD_ROW} gap-2\`}>\n  <input type="search" aria-label="Search Docs" className={\`\${FIELD} w-full\`} />\n  <button type="button" className={OUTLINE_BUTTON}>Unread</button>\n</div>`,
        sample: (
          <div className={`${FIELD_ROW} gap-2`}>
            <input type="search" aria-label="Search Docs" placeholder="Search Docs…" className={`${FIELD} w-full`} />
            <button type="button" className={OUTLINE_BUTTON}>Unread</button>
          </div>
        ),
      },
      {
        name: "QUIET_SELECT",
        from: "@pier/design/bits",
        use: "A toolbar filter. Set triggerLabel on an option to shorten it in the toolbar.",
        code: `<Select label="Filter by assignee" value={value} options={options} onChange={setValue} indicator="chevronDown" className={QUIET_SELECT} />`,
        sample: <QuietSelectSample />,
      },
      {
        name: "SuggestInput",
        from: "@pier/design/kitSelect",
        use: "A text field that suggests from a list as you type, where a new value is allowed too, such as a Doc's folder.",
        code: `<SuggestInput label="Folder" value={folder} onChange={setFolder}\n  suggestions={folders} className={\`\${FIELD} w-full\`} />`,
        sample: <SuggestSample />,
      },
    ],
  },
  {
    id: "switching",
    title: "Switching between a few options",
    samples: [
      {
        name: "Segmented",
        from: "@pier/design/Segmented",
        use: "Switches a value on this page: buttons with aria-pressed. shortLabels are what a phone shows.",
        code: `<Segmented label="Doc view" options={VIEWS} labels={LABELS} value={view} onChange={setView} />`,
        sample: <SegmentedSample />,
      },
      {
        name: "SEGMENT_GROUP",
        from: "@pier/design/bits",
        use: "The same look for links that change the address, so the view can be copied and gone back to.",
        code: `<nav aria-label="Threads" className={SEGMENT_GROUP}>\n  <a href={unreadHref} aria-current="page" className={segmentClass(true)}>Unread</a>\n</nav>`,
        sample: <SegmentLinksSample />,
      },
      {
        name: "tabClass",
        from: "@pier/design/bits",
        use: "The sections of a page or a pane, on the line under its title. The row sets the gaps and the size.",
        code: `<a href={agentsHref} aria-current="page" className={tabClass(true)}>Agents</a>`,
        sample: <TabsSample />,
      },
      {
        name: "CheckSquare",
        from: "@pier/design/bits",
        use: "The mark of a filter or an answer that is on or off by itself. Put it before the words in a QUIET_BUTTON.",
        code: `<button aria-pressed={on} className={QUIET_BUTTON}><CheckSquare on={on} />Unread & waiting</button>`,
        sample: <CheckSquareSample />,
      },
      {
        name: "segmentClass",
        from: "@pier/design/bits",
        use: "One segment's look, chosen or not. Mark the chosen link aria-current=\"page\".",
        code: `className={segmentClass(view === current)}`,
        sample: <SegmentLinksSample />,
      },
      {
        name: "navRowClass",
        from: "@pier/design/bits",
        use: "Align a jump button, a group heading, links and a disclosure in a narrow list. Hover or focus a link to reveal its action.",
        code: '<button type="button" className={navRowClass("heading")} aria-expanded={expanded} onClick={toggle}>…</button>',
        sample: <NavRowsSample />,
      },
      {
        name: "PlaceLinks",
        from: "@pier/design/kit",
        use: "Icon links share a row or stack in a rail with `vertical`. Hover or focus a link for its name. The current place is underlined. A count of what is at work hangs off the top right corner of its icon. Omit it at zero.",
        code: `<PlaceLinks\n  vertical\n  label="Workspace"\n  links={[{ href: "#/runs", icon: "runs", label: "Runs", current: false, count: { value: 14, label: "14 at work" } }, …]}\n/>`,
        sample: <PlaceLinksSample />,
      },
    ],
  },
];
