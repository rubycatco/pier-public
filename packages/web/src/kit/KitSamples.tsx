import { useEffect, useRef, type ReactNode } from "react";

import { FIELD_HELP, LIST_PANEL, PAGE_TITLE, QUIET_BUTTON } from "../ui/bits.tsx";
import { CHANNEL_SECTION } from "./channelSamples.tsx";
import { CONTROL_SECTIONS } from "./controlSamples.tsx";
import { SHEET_SECTION } from "./sheetSamples.tsx";
import { STATUS_SECTIONS } from "./statusSamples.tsx";

/** One shared control, by the name it is exported under, working as a page uses it. */
export interface KitSample {
  /** The export, as a page imports it. `tests/uiKitSamples.test.ts` wants one sample for each. */
  readonly name: string;
  readonly from: "ui/bits.tsx" | "ui/kit.tsx" | "ui/PageSky.tsx" | "ui/Segmented.tsx" | "ui/ChannelViewSwitch.tsx";
  /** When to reach for it. */
  readonly use: string;
  /** How a page writes it. */
  readonly code: string;
  readonly sample: ReactNode;
}

/** A need a page has, as D-239 §1 groups them. */
export interface KitSection {
  readonly id: string;
  readonly title: string;
  readonly samples: readonly KitSample[];
}

const SECTIONS: readonly KitSection[] = [...CONTROL_SECTIONS, SHEET_SECTION, CHANNEL_SECTION, ...STATUS_SECTIONS];

/** Every sample, grouped by need: what it is for, how to write it, and the real thing to hover, Tab to and click. */
export function KitSamples() {
  // The browser looks for `#NAME` before the samples are drawn: go there once they are. Only this page's own list
  // scrolls: scrollIntoView would also scroll the row of frames around it, to the last frame that asked.
  const listRef = useRef<HTMLElement | null>(null);
  useEffect(() => {
    const list = listRef.current;
    const target = document.getElementById(decodeURIComponent(location.hash.slice(1)));
    if (list === null || target === null) return;
    list.scrollTop += target.getBoundingClientRect().top - list.getBoundingClientRect().top;
  }, []);
  return (
    <main ref={listRef} className="h-full overflow-y-auto">
      <div className="mx-auto max-w-5xl px-4 py-6 sm:px-6">
        <h1 className={PAGE_TITLE}>Pier UI Kit</h1>
        <p className={`${FIELD_HELP} max-w-2xl`}>
          Each sample is the component a page imports from the file named beside it, not a copy. Hover, Tab to and click
          them to see their states. A page gives a shared control only its width, margin and placement; for another look,
          extend the Kit and add its sample here (packages/web/AGENTS.md, Look; D-239).
        </p>
        <nav aria-label="Sections" className="mt-3 flex flex-wrap gap-1">
          {SECTIONS.map((section) => (
            <a key={section.id} href={`#${section.id}`} className={QUIET_BUTTON}>
              {section.title}
            </a>
          ))}
        </nav>
        {SECTIONS.map((section) => (
          <section key={section.id} id={section.id} aria-labelledby={`${section.id}-title`} className="mt-5">
            <h2 id={`${section.id}-title`} className="text-sm font-semibold text-ink-900 dark:text-ink-50">
              {section.title}
            </h2>
            <div className={`${LIST_PANEL} mt-2`}>
              {section.samples.map((sample) => (
                <SampleRow key={sample.name} sample={sample} />
              ))}
            </div>
          </section>
        ))}
      </div>
    </main>
  );
}

function SampleRow({ sample }: { readonly sample: KitSample }) {
  return (
    <article id={sample.name} data-kit-sample={sample.name} className="grid gap-3 px-4 py-3 sm:grid-cols-2">
      <div className="min-w-0">
        <h3 className="flex flex-wrap items-baseline gap-x-2">
          <code className="font-mono text-[13px] font-medium text-ink-900 dark:text-ink-50">{sample.name}</code>
          <span className="text-xs text-ink-500 dark:text-ink-400">{sample.from}</span>
        </h3>
        <p className={FIELD_HELP}>{sample.use}</p>
        <pre className="mt-2 rounded-lg whitespace-pre-wrap break-words bg-ink-50 px-2.5 py-2 font-mono text-xs leading-5 text-ink-700 dark:bg-ink-900 dark:text-ink-200">
          <code>{sample.code}</code>
        </pre>
      </div>
      <div className="flex min-w-0 flex-wrap items-center gap-2">{sample.sample}</div>
    </article>
  );
}
