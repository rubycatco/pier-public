import type { ReactNode } from "react";

import { FIELD, LIST_PANEL, Portrait, PRIMARY_BUTTON, UnreadBadge } from "@pier/design/bits";
import { MENU_ITEM, SURFACE } from "@pier/design/kit";
import { Section } from "./Section.tsx";
import { useYou } from "./you.ts";

function Rule({ name, children }: { readonly name: string; readonly children: ReactNode }) {
  return (
    <figure className="flex flex-col">
      <div className="grid h-48 place-items-center sm:h-64 bg-ink-100 p-6 dark:bg-ink-900">{children}</div>
      <figcaption className="mt-3 text-base">{name}</figcaption>
    </figure>
  );
}

export function Lines() {
  const you = useYou();
  return (
    <Section id="lines" title="Square, on paper" line="Every line and every shadow says what a thing is for.">
      <div className="mt-8 grid gap-x-6 gap-y-10 sm:mt-12 sm:grid-cols-2 xl:grid-cols-4">
        <Rule name="A dark line: press it, or type in it.">
          <div className="flex w-full max-w-56 flex-col gap-3">
            <input aria-label="A field" defaultValue="Harbor" className={`${FIELD} w-full`} />
            <button type="button" className={`${PRIMARY_BUTTON} self-end`}>Save</button>
          </div>
        </Rule>
        <Rule name="A light line sets rows apart.">
          <ul className={`${LIST_PANEL} w-full max-w-56`}>
            {["Deploy notes", "Checklist", "What broke"].map((title, index) => (
              <li key={title} className="flex items-center justify-between px-3 py-2 text-sm">{title}{index === 0 && <UnreadBadge unread={{ count: 2, capped: false, mentioned: false }} />}</li>
            ))}
          </ul>
        </Rule>
        <Rule name="A shadow: it floats.">
          <div className={`${SURFACE} w-44 p-1`}>
            {(["Copy link", "Move…", "Pin"] as const).map((item, index) => <div key={item} className={MENU_ITEM} data-highlighted={index === 0 ? "" : undefined}>{item}</div>)}
          </div>
        </Rule>
        <Rule name="Round, if it is round by nature.">
          <div className="flex items-center gap-5">
            <Portrait handle="you" agent={false} size="large" seed={you} />
            <Portrait handle="scout" agent size="large" />
          </div>
        </Rule>
      </div>
    </Section>
  );
}
