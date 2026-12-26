import type { ReactNode } from "react";

import { ANSWER_BUTTON, AskedOfYou, LINK, NOTICE, UnreadBadge, Working } from "@pier/design/bits";
import { copy } from "./copy.ts";
import { useScheme } from "./pier.ts";
import { Section } from "./Section.tsx";

const JOBS: readonly { readonly name: string; readonly says: string; readonly fill: string; readonly token: string; readonly sample: ReactNode }[] = [
  { name: "Ink", says: "Press it", fill: "bg-ink-950 text-paper dark:bg-ink-50 dark:text-ink-950", token: "--color-ink-950", sample: <button type="button" className={ANSWER_BUTTON}>Approve</button> },
  { name: "Red", says: "Waits on you", fill: "bg-you text-on-you", token: "--color-you", sample: <p className="title-type text-lg leading-snug"><AskedOfYou text="Ship it?" /></p> },
  { name: "Blue", says: "Unread, and links", fill: "bg-signal-500 text-paper dark:text-ink-950", token: "--color-signal-500", sample: <span className="flex items-center gap-3 text-sm"><a className={LINK} href="#color">Release notes</a><UnreadBadge unread={{ count: 3, capped: false, mentioned: false }} /></span> },
  { name: "Amber", says: "Take care", fill: "bg-amber-600 text-ink-950", token: "--color-amber-600", sample: <p className={`${NOTICE} px-3 py-2 text-xs`}>The build stopped.</p> },
  { name: "Purple", says: "At work right now", fill: "bg-working text-paper dark:text-ink-950", token: "--color-working", sample: <span className="flex items-center gap-2 text-sm">scout <Working label="scout is working" /></span> },
];
const STEPS = ["50", "100", "200", "300", "400", "500", "600", "700", "800", "900", "950"] as const;

/** The first step of each scale that is dark enough for light figures. In the dark scheme the middle steps are lighter. */
const DARK_FROM = { ink: { light: 400, dark: 600 }, signal: { light: 500, dark: 600 } } as const;

function Ramp({ name }: { readonly name: "ink" | "signal" }) {
  const scheme = useScheme();
  return (
    <div className="mt-2 grid grid-cols-11 border border-line">
      {STEPS.map((step) => (
        <button key={step} type="button" aria-label={`Copy --color-${name}-${step}`} title={`--color-${name}-${step}`} className="group h-12 text-left sm:h-16"
          style={{ background: `var(--color-${name}-${step})`, color: Number(step) < DARK_FROM[name][scheme] ? "var(--color-ink-950)" : "var(--color-ink-50)" }}
          onClick={() => void copy(`var(--color-${name}-${step})`)}>
          <span className="block px-1 text-[10px] tabular-nums sm:px-2 sm:text-xs">{step}</span>
        </button>
      ))}
    </div>
  );
}

export function Colors() {
  return (
    <Section id="color" title="Five colors, five jobs" line="Tap one to copy it.">
      <ul className="mt-8 grid gap-px border border-line bg-hairline sm:mt-12 lg:grid-cols-5">
        {JOBS.map(({ name, says, fill, token, sample }) => (
          <li key={name} className="grid grid-cols-2 bg-paper lg:grid-cols-1">
            <button type="button" aria-label={`Copy ${token}`} title={token} className={`flex min-h-28 flex-col justify-end p-4 text-left outline-offset-[-6px] lg:h-72 ${fill}`} onClick={() => void copy(`var(${token})`)}>
              <span className="mb-auto font-mono text-xs opacity-80">{token.slice("--color-".length)}</span>
              <span className="title-type text-[22px] leading-tight lg:text-[40px]">{name}</span>
              <span className="mt-1 text-sm">{says}</span>
            </button>
            <div className="flex items-center justify-center p-4 lg:h-32">{sample}</div>
          </li>
        ))}
      </ul>
      <div className="mt-6"><Ramp name="ink" /><Ramp name="signal" /></div>
    </Section>
  );
}
