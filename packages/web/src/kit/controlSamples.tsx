/** Samples of the Kit's controls: page headers, buttons, icon actions, fields and switches (D-239 §1). */
import { useId, useRef, useState, type MouseEvent } from "react";

import {
  BackLink,
  CHIP,
  CHOSEN_OPTION_BUTTON,
  COUNT_BUTTON,
  DANGER_BUTTON,
  Disclosure,
  FIELD,
  FIELD_HELP,
  FIELD_LABEL,
  FILTER_SELECT,
  GROUP_LABEL,
  HEADER,
  Icon,
  ICON_BUTTON,
  ICON_BUTTON_SM,
  ICON_LABEL_BUTTON,
  ICON_TOGGLE_BUTTON,
  INLINE_QUIET_BUTTON,
  LINK,
  OPTION_BUTTON,
  OptionLabel,
  OUTLINE_BUTTON,
  PAGE_TITLE,
  PRESSED_BUTTON,
  PRIMARY_BUTTON,
  QUIET_BUTTON,
  ReturningBackLink,
  SEGMENT_GROUP,
  segmentClass,
  TONE,
} from "../ui/bits.tsx";
import { ICONS, type IconName } from "../ui/icons.ts";
import { ModalDialog, PlaceLinks, Select, SuggestInput, Tip } from "../ui/kit.tsx";
import { Segmented } from "../ui/Segmented.tsx";
import type { KitSection } from "./KitSamples.tsx";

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
  const [on, setOn] = useState(false);
  return (
    <button type="button" aria-pressed={on} onClick={() => setOn(!on)} className={on ? PRESSED_BUTTON : OUTLINE_BUTTON}>
      <Icon name="sidebar" className="size-3.5" />
      Details
    </button>
  );
}

const ANSWERS: readonly { readonly text: string; readonly detail?: string }[] = [
  { text: "Deploy now" },
  { text: "After the freeze", detail: "Ships with the first release in January." },
  { text: "Hold the migration", detail: "The release goes out without the new table, which waits for the next one." },
];

/** Ready answers that answer at once, as a Task's request offers them: a tap sends the option's words. */
function OptionSample() {
  const [sent, setSent] = useState<string | undefined>(undefined);
  return (
    <div className="flex w-full flex-col items-start gap-1.5">
      <div className="flex flex-wrap items-start gap-1.5">
        {ANSWERS.map((answer) => (
          <button
            key={answer.text}
            type="button"
            disabled={sent !== undefined}
            onClick={() => setSent(answer.text)}
            className={OPTION_BUTTON}
          >
            <OptionLabel text={answer.text} detail={answer.detail} />
          </button>
        ))}
        <button type="button" className={QUIET_BUTTON} onClick={() => setSent(undefined)}>
          Other…
        </button>
      </div>
      <span role="status" className="text-xs text-ink-500 dark:text-ink-400">
        {sent === undefined ? "Nothing sent yet." : `Answered “${sent}”. Other… starts over.`}
      </span>
    </div>
  );
}

/** A question of a card, as QuestionCardForm asks it: one option chosen (or several), sent with the others' answers. */
function ChosenOptionSample({ multi }: { readonly multi: boolean }) {
  const [chosen, setChosen] = useState<readonly string[]>(multi ? [] : ["After the freeze"]);
  const tap = (text: string) =>
    setChosen(multi ? (chosen.includes(text) ? chosen.filter((each) => each !== text) : [...chosen, text]) : [text]);
  return (
    <div role={multi ? "group" : "radiogroup"} aria-label={multi ? "Which docs change?" : "When does it deploy?"} className="flex flex-wrap items-start gap-1.5">
      {ANSWERS.map((answer) => {
        const on = chosen.includes(answer.text);
        return (
          <button
            key={answer.text}
            type="button"
            role={multi ? "checkbox" : "radio"}
            aria-checked={on}
            onClick={() => tap(answer.text)}
            className={on ? CHOSEN_OPTION_BUTTON : OPTION_BUTTON}
          >
            {multi ? (
              <Icon name={on ? "check" : "plus"} className={`mt-px size-3.5 ${on ? "text-signal-700 dark:text-signal-300" : "text-ink-400"}`} />
            ) : (
              on && <Icon name="check" className="mt-px size-3.5 text-signal-700 dark:text-signal-300" />
            )}
            <OptionLabel text={answer.text} detail={answer.detail} />
          </button>
        );
      })}
      <button type="button" role={multi ? "checkbox" : "radio"} aria-checked={false} disabled className={OPTION_BUTTON}>
        Disabled
      </button>
    </div>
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

function PlaceLinksSample() {
  const places = [["runs", "Runs"], ["computers", "Computers"], ["usage", "Token usage"], ["manage", "Manage"], ["settings", "Settings"]] as const;
  const [current, setCurrent] = useState<string>("manage");
  return (
    <div
      className="w-64 max-w-full"
      // The sample stays on this page: a click, or Enter on a link, only moves the current place.
      onClick={(event: MouseEvent) => {
        const link = (event.target as Element).closest("a");
        if (link === null) return;
        event.preventDefault();
        setCurrent(new URL(link.href).hash.slice("#PlaceLinks-".length));
      }}
    >
      <PlaceLinks
        label="Workspace"
        links={places.map(([id, label]) => ({
          href: `#PlaceLinks-${id}`,
          icon: id,
          label,
          current: id === current,
          count: id === "runs" ? { value: 3, label: "3 at work" } : undefined,
        }))}
      />
    </div>
  );
}

export const CONTROL_SECTIONS: readonly KitSection[] = [
  {
    id: "page-header",
    title: "Page header",
    samples: [
      {
        name: "HEADER",
        from: "ui/bits.tsx",
        use: "Every screen's top bar: the same height everywhere, the title first, actions after it.",
        code: `<header className={HEADER}>\n  <ReturningBackLink href="#/docs" label="Back to Docs" />\n  <h1 className={PAGE_TITLE}>Deploy notes</h1>\n</header>`,
        sample: (
          <header className={`${HEADER} w-full`}>
            <BackLink href="#HEADER" label="Back to Docs" always />
            <h1 className={PAGE_TITLE}>Deploy notes</h1>
            <button type="button" className={`${OUTLINE_BUTTON} ml-auto`}>
              Share
            </button>
          </header>
        ),
      },
      {
        name: "PAGE_TITLE",
        from: "ui/bits.tsx",
        use: "The page's name in its header; smaller on the narrowest phones.",
        code: `<h1 className={PAGE_TITLE}>Board</h1>`,
        sample: <h1 className={PAGE_TITLE}>Board</h1>,
      },
      {
        name: "BackLink",
        from: "ui/bits.tsx",
        use: "Back to the list a screen came from. Hidden from md up, where the sidebar is that list, unless `always`.",
        code: `<BackLink href="#/docs" label="Back to Docs" />`,
        sample: <BackLink href="#BackLink" label="Back to Docs" always />,
      },
      {
        name: "ReturningBackLink",
        from: "ui/bits.tsx",
        use: "A BackLink for pages opened from Activity or a list on a phone: it goes back in history (backTo.ts).",
        code: `<ReturningBackLink href="#/board" label="Back to Board" />`,
        sample: <ReturningBackLink href="#ReturningBackLink" label="Back to Board" always />,
      },
    ],
  },
  {
    id: "form-actions",
    title: "Buttons",
    samples: [
      {
        name: "PRIMARY_BUTTON",
        from: "ui/bits.tsx",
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
        from: "ui/bits.tsx",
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
        from: "ui/bits.tsx",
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
        from: "ui/bits.tsx",
        use: "An outline button while what it turns on is on. Give it aria-pressed.",
        code: `<button type="button" aria-pressed={on} className={on ? PRESSED_BUTTON : OUTLINE_BUTTON}>Details</button>`,
        sample: <PressedSample />,
      },
      {
        name: "DANGER_BUTTON",
        from: "ui/bits.tsx",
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
        from: "ui/bits.tsx",
        use: "A quiet button inside a line of small text, such as a Task's labels: no taller than the text.",
        code: `<button type="button" className={INLINE_QUIET_BUTTON}>Edit labels</button>`,
        sample: (
          <p className="flex flex-wrap items-center gap-1 text-xs text-ink-600 dark:text-ink-300">
            repo=pier · outcome=D-239
            <button type="button" className={INLINE_QUIET_BUTTON}>Edit labels</button>
          </p>
        ),
      },
      {
        name: "LINK",
        from: "ui/bits.tsx",
        use: "A link in running text: the coral underline tells it from the words around it.",
        code: `<a className={LINK} href={href}>D-239</a>`,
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
  {
    id: "answers",
    title: "Ready answers",
    samples: [
      {
        name: "OPTION_BUTTON",
        from: "ui/bits.tsx",
        use: "A ready answer to a question: one tap answers, or chooses it among a card's questions. The words start at the left and wrap; an icon before them stays on the first line.",
        code: `<button type="button" className={OPTION_BUTTON} onClick={() => answer(option.text)}>\n  <OptionLabel text={option.text} detail={option.detail} />\n</button>`,
        sample: <OptionSample />,
      },
      {
        name: "CHOSEN_OPTION_BUTTON",
        from: "ui/bits.tsx",
        use: "The option chosen while the answer is not sent yet. Give the buttons role radio or checkbox with aria-checked, inside a radiogroup or group named by the question.",
        code: `<button type="button" role="radio" aria-checked={on} className={on ? CHOSEN_OPTION_BUTTON : OPTION_BUTTON}>\n  {on && <Icon name="check" className="mt-px size-3.5" />}\n  <OptionLabel text={option.text} detail={option.detail} />\n</button>`,
        sample: (
          <span className="flex flex-col gap-2">
            <ChosenOptionSample multi={false} />
            <ChosenOptionSample multi />
          </span>
        ),
      },
      {
        name: "OptionLabel",
        from: "ui/bits.tsx",
        use: "An option's words and, in smaller type below them, what choosing it means. Takes only the words: also inside PRIMARY_BUTTON or OUTLINE_BUTTON when they answer.",
        code: `<button type="button" className={PRIMARY_BUTTON}>\n  <Icon name="check" className="size-3.5" />\n  <OptionLabel text="Merge now" detail="CI and both reviews are green." />\n</button>`,
        sample: (
          <span className="flex max-w-xs flex-wrap gap-1.5">
            <button type="button" className={`${PRIMARY_BUTTON} max-w-full`}>
              <Icon name="check" className="size-3.5" />
              <OptionLabel text="Merge now" detail="CI and both reviews are green on the head." />
            </button>
            <button type="button" className={`${OUTLINE_BUTTON} max-w-full`}>
              <Icon name="close" className="size-3.5 text-red-600 dark:text-red-400" />
              <OptionLabel text="Not yet" />
            </button>
            <button type="button" className={OPTION_BUTTON}>
              <OptionLabel text="packages/web/src/ui/QuestionCardForm.tsx" detail="A long path wraps inside the button instead of widening it past the column." />
            </button>
          </span>
        ),
      },
    ],
  },
  {
    id: "icon-actions",
    title: "Icons and icon buttons",
    samples: [
      {
        name: "Icon",
        from: "ui/bits.tsx",
        use: "Use a named pixel icon at 16px or 14px. The parent control provides its accessible name. Use monochrome when the icon carries a status color.",
        code: `<Icon name="docs" />\n<Icon name="thread" monochrome className="size-3.5 text-red-600" />`,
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
        from: "ui/bits.tsx",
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
        from: "ui/bits.tsx",
        use: "Show a short label or count next to an icon in a row of icon buttons. Keep the icon at its default size.",
        code: `<Tip label={label}>\n  <button type="button" aria-haspopup="dialog" aria-label={label} className={ICON_LABEL_BUTTON}>\n    <Icon name="runs" />\n    <span>{amount}</span>\n  </button>\n</Tip>`,
        sample: <CountButtonSample toolbar />,
      },
      {
        name: "ICON_TOGGLE_BUTTON",
        from: "ui/bits.tsx",
        use: "Show whether an icon button is on with aria-pressed. Give it an accessible name and a Tip.",
        code: `<button type="button" className={ICON_TOGGLE_BUTTON} aria-label="Channel details" aria-pressed={on} onClick={toggle}><Icon name="info" /></button>`,
        sample: <IconToggleSample />,
      },
      {
        name: "ICON_BUTTON_SM",
        from: "ui/bits.tsx",
        use: "Use this compact button inside a chip, field, quote card or message toolbar.",
        code: `<button type="button" aria-label="Remove" className={ICON_BUTTON_SM}><Icon name="close" className="size-3.5" /></button>`,
        sample: (
          <span className={`${CHIP} ${TONE.neutral} gap-1`}>
            outcome=D-4
            <Tip label="Remove the label outcome=D-4">
              <button type="button" aria-label="Remove the label outcome=D-4" className={ICON_BUTTON_SM}>
                <Icon name="close" className="size-3.5" />
              </button>
            </Tip>
          </span>
        ),
      },
      {
        name: "Tip",
        from: "ui/kit.tsx",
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
        from: "ui/bits.tsx",
        use: "A standalone count that opens its details. Give a bare count an aria-label and a Tip.",
        code: `<Tip label={label}>\n  <button type="button" aria-haspopup="dialog" aria-label={label} className={COUNT_BUTTON}>\n    <Icon name="backlink" className="size-3.5" />\n    <span>{total}</span>\n  </button>\n</Tip>`,
        sample: <CountButtonSample />,
      },
    ],
  },
  {
    id: "fields",
    title: "Fields and filters",
    samples: [
      {
        name: "FIELD",
        from: "ui/bits.tsx",
        use: "Inputs and text areas. Add the width. 16px on phones, so iOS does not zoom in.",
        code: `<input className={\`\${FIELD} w-full\`} />`,
        sample: <FieldSample />,
      },
      {
        name: "FIELD_LABEL",
        from: "ui/bits.tsx",
        use: "A field's visible label, tied to it with htmlFor.",
        code: `<label htmlFor={id} className={FIELD_LABEL}>Display name</label>\n<input id={id} className={\`\${FIELD} mt-1 w-full\`} />`,
        sample: <LabeledField help={false} />,
      },
      {
        name: "FIELD_HELP",
        from: "ui/bits.tsx",
        use: "A sentence under a field on what it is for or what it accepts.",
        code: `<p className={FIELD_HELP}>Shown beside your messages.</p>`,
        sample: <LabeledField help />,
      },
      {
        name: "Disclosure",
        from: "ui/bits.tsx",
        use: "Expand a list row in place. Its optional detail stays visible while the row is closed.",
        code: `<Disclosure label="Members" detail="1 watching">Ari is watching.</Disclosure>`,
        sample: (
          <div className="w-full">
            <Disclosure label="Members" detail="1 watching">Ari is watching.</Disclosure>
          </div>
        ),
      },
      {
        name: "GROUP_LABEL",
        from: "ui/bits.tsx",
        use: "The heading of a small group of rows or settings.",
        code: `<h3 className={GROUP_LABEL}>Waiting on you</h3>`,
        sample: <h3 className={GROUP_LABEL}>Waiting on you</h3>,
      },
      {
        name: "Select",
        from: "ui/kit.tsx",
        use: "One value out of a few, from a menu. The trigger takes its look from the class: FIELD in a form.",
        code: `<Select label="Sort Docs" value={sort} options={SORTS} onChange={setSort}\n  className={\`\${FIELD} min-w-44\`} />`,
        sample: <SelectSample filter={false} />,
      },
      {
        name: "FILTER_SELECT",
        from: "ui/bits.tsx",
        use: "A compact Select for filters and sorting, also beside a text field. compactLabel is what a phone shows.",
        code: `<Select label="Sort Docs" compactLabel="Updated" value={sort} options={SORTS}\n  onChange={setSort} className={FILTER_SELECT} />`,
        sample: <SelectSample filter />,
      },
      {
        name: "SuggestInput",
        from: "ui/kit.tsx",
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
        from: "ui/Segmented.tsx",
        use: "Switches a value on this page: buttons with aria-pressed. shortLabels are what a phone shows.",
        code: `<Segmented label="Doc view" options={VIEWS} labels={LABELS} value={view} onChange={setView} />`,
        sample: <SegmentedSample />,
      },
      {
        name: "SEGMENT_GROUP",
        from: "ui/bits.tsx",
        use: "The same look for links that change the address, so the view can be copied and gone back to.",
        code: `<nav aria-label="Threads" className={SEGMENT_GROUP}>\n  <a href={unreadHref} aria-current="page" className={segmentClass(true)}>Unread</a>\n</nav>`,
        sample: <SegmentLinksSample />,
      },
      {
        name: "segmentClass",
        from: "ui/bits.tsx",
        use: "One segment's look, chosen or not. Mark the chosen link aria-current=\"page\".",
        code: `className={segmentClass(view === current)}`,
        sample: <SegmentLinksSample />,
      },
      {
        name: "PlaceLinks",
        from: "ui/kit.tsx",
        use: "Icon links share a row. Hover or focus a link for its name. The current place is underlined. Omit the count at zero.",
        code: `<PlaceLinks\n  label="Workspace"\n  links={[{ href: RUNS_HASH, icon: "runs", label: "Runs", current: false, count: { value: 3, label: "3 at work" } }, …]}\n/>`,
        sample: <PlaceLinksSample />,
      },
    ],
  },
];
