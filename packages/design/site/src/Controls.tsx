import { useEffect, useMemo, useState } from "react";

import { EMPTY_LIST, Icon, ICON_BUTTON, INSET, OUTLINE_BUTTON, SEARCH_FIELD, tabClass } from "@pier/design/bits";
import { KIT_SECTIONS, type KitSample } from "@pier/design/samples";
import { Segmented } from "@pier/design/Segmented";

import { copy } from "./copy.ts";
import { SCHEMES, setAppearance, useScheme, type Scheme } from "./pier.ts";
import { Section } from "./Section.tsx";

/** What needs the width of a page to look right. */
const WIDE = ["HeatGrid", "MESSAGE_ROW", "Icon", "STATUS_ROW", "OptionRow"];
/** Narrow enough for two in a row on a phone. */
const SMALL = ["PAGE_TITLE", "PAGE_REF", "BackLink", "PRIMARY_BUTTON", "QUIET_BUTTON", "PRESSED_BUTTON", "DANGER_BUTTON", "LINK_BUTTON", "TEXT_BUTTON", "ICON_BUTTON", "ICON_TOGGLE_BUTTON", "ICON_BUTTON_SM", "Tip", "SECTION_TITLE", "GROUP_LABEL", "QUIET_SELECT", "SEGMENT_GROUP", "segmentClass", "CheckSquare", "YouDot", "Working", "PICTURE_CHOICE", "PICTURE_REMOVE", "MoreMenu", "ModalDialog", "reportFailure", "SURFACE", "POP", "MENU_ITEM", "AgentTag", "ChannelIcon", "PinIcon", "DECLINE_BUTTON", "UnreadBadge"];
/** Short enough to stand in one line. */
const SHORT: Readonly<Record<string, string>> = { "page-header": "Titles", "form-actions": "Buttons", answers: "Answers", "icon-actions": "Icons", fields: "Fields", switching: "Switches", sheet: "Sheet", lists: "Lists", state: "States", popups: "Menus", marks: "Marks", charts: "Charts" };

function Cell({ sample: { name, use, code, sample } }: { readonly sample: KitSample }) {
  const [open, setOpen] = useState(false);
  const wide = WIDE.includes(name);
  return (
    <article id={name} data-kit-sample={name} className={`-mr-px -mb-px flex min-w-0 flex-col border-r border-b border-hairline ${wide ? "col-span-2 xl:col-span-3" : SMALL.includes(name) && !open ? "" : "max-md:col-span-2"}`}>
      <div className="flex min-h-24 min-w-0 flex-1 flex-wrap items-center justify-center gap-2 p-3 sm:min-h-36 sm:p-5">{sample}</div>
      <h4>
        <button type="button" aria-expanded={open} onClick={() => setOpen(!open)} className="flex w-full items-center gap-2 px-3 py-2 text-left font-mono text-xs text-ink-600 outline-offset-[-2px] hover:bg-ink-100 dark:text-ink-300 dark:hover:bg-ink-800">
          <span className="min-w-0 flex-1 truncate">{name}</span>
          <Icon name={open ? "chevronDown" : "next"} className="size-3 shrink-0" />
        </button>
      </h4>
      {open && (
        <div className="px-3 pb-3">
          <p className="text-[13px] leading-5">{use}</p>
          <pre className={`${INSET} mt-2 p-2.5 font-mono text-xs leading-5 break-words whitespace-pre-wrap`}><code>{code}</code></pre>
          <button type="button" className={`${OUTLINE_BUTTON} mt-2`} onClick={() => void copy(code)}><Icon name="copy" className="size-3.5" />Copy</button>
        </div>
      )}
    </article>
  );
}

export function Controls() {
  const [query, setQuery] = useState("");
  const [at, setAt] = useState(KIT_SECTIONS[0]!.id);
  const scheme = useScheme();
  const shown = useMemo(() => {
    const words = query.trim().toLowerCase();
    return KIT_SECTIONS.map((section) => ({
      ...section,
      samples: section.samples.filter(({ name, use }) => words === "" || `${name} ${use} ${section.title}`.toLowerCase().includes(words)),
    })).filter(({ samples }) => samples.length > 0);
  }, [query]);
  const count = shown.reduce((sum, { samples }) => sum + samples.length, 0);
  useEffect(() => {
    const seen = new IntersectionObserver((entries) => {
      for (const { isIntersecting, target } of entries) if (isIntersecting) setAt(target.id.slice("kit-".length));
    }, { rootMargin: "-20% 0px -70% 0px" });
    for (const each of document.querySelectorAll("[data-kit-section]")) seen.observe(each);
    return () => seen.disconnect();
  }, [shown]);

  return (
    <Section id="controls" title="Press anything" line={`${count} parts, the same ones Pier's own pages are made of.`}>
      <div className="sticky top-0 z-10 -mx-5 mt-8 border-b border-line bg-paper px-5 pt-2 sm:-mx-10 sm:mt-12 sm:px-10">
        <div className="flex items-center gap-3">
          <div className="relative flex min-w-0 flex-1 items-center sm:max-w-72">
            <Icon name="search" className="pointer-events-none absolute left-2.5 size-4" />
            <input type="search" aria-label="Find a control" placeholder="Find a control" value={query} onChange={(event) => setQuery(event.target.value)} className={`${SEARCH_FIELD} w-full`} />
            {query !== "" && <button type="button" aria-label="Clear" onClick={() => setQuery("")} className={`${ICON_BUTTON} absolute right-1`}><Icon name="close" /></button>}
          </div>
          <div className="ml-auto shrink-0 whitespace-nowrap [&>*]:flex-nowrap"><Segmented<Scheme> label="Color scheme" options={SCHEMES} labels={{ light: "Light", dark: "Dark" }} value={scheme} onChange={setAppearance} /></div>
        </div>
        <nav aria-label="Kinds of controls" className="mt-1 flex gap-5 overflow-x-auto text-[13px] whitespace-nowrap [scrollbar-width:none]">
          {shown.map(({ id, title }) => <a key={id} href={`#kit-${id}`} aria-current={at === id ? "true" : undefined} className={tabClass(at === id)}>{SHORT[id] ?? title}</a>)}
        </nav>
      </div>
      {shown.length === 0 && <p className={`${EMPTY_LIST} mt-10`}>Nothing by that name.</p>}
      {shown.map(({ id, title, samples }) => (
        <section key={id} id={`kit-${id}`} data-kit-section="" aria-labelledby={`kit-${id}-title`} className="scroll-mt-28 pt-10">
          <h3 id={`kit-${id}-title`} className="title-type text-2xl leading-tight">{title}</h3>
          <div className="mt-4 grid grid-flow-dense grid-cols-2 overflow-hidden border border-line xl:grid-cols-3">
            {samples.map((sample) => <Cell key={sample.name} sample={sample} />)}
          </div>
        </section>
      ))}
    </Section>
  );
}
