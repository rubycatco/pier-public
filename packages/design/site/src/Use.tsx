import { LINK, LIST_CHOICE } from "@pier/design/bits";

import { Section } from "./Section.tsx";

const SOURCE = "https://github.com/rubycatco/pier-public";
const HOME = `${SOURCE}/tree/main/packages/design`;
/** Where each part is, for a reader who wants one of them. */
const PARTS = [
  { file: "src/tokens.css", holds: "Colors, type and lines" },
  { file: "src/bits.tsx", holds: "Buttons, fields, rows and marks" },
  { file: "src/kit.tsx", holds: "Menus, dialogs and tips" },
  { file: "src/icons.ts", holds: "Icons" },
  { file: "src/portraits", holds: "Portraits" },
  { file: "samples", holds: "The code of every sample above" },
] as const;

export function Use() {
  return (
    <Section id="use" title="Use it" line={<>It is part of Pier and changes with it. The source is open, in <a className={LINK} href={HOME}>packages/design</a>.</>}>
      <ul className="mt-8 grid gap-px border border-line bg-hairline sm:mt-12 sm:grid-cols-2 lg:grid-cols-3">
        {PARTS.map(({ file, holds }) => (
          <li key={file} className="flex bg-paper">
            <a className={`${LIST_CHOICE} flex-col sm:p-5`} href={`${HOME}/${file}`}>
              <span className={LINK}>{holds}</span>
              <span className="font-mono text-xs text-ink-600 dark:text-ink-300">{file}</span>
            </a>
          </li>
        ))}
      </ul>
      <footer className="mt-20 flex flex-wrap gap-x-6 gap-y-2 border-t border-hairline py-8 text-[13px] text-ink-600 sm:mt-32 dark:text-ink-300">
        <a className={LINK} href="https://rubycat.dev/pier">What Pier is</a>
        <a className={LINK} href={SOURCE}>Pier’s source</a>
        <span className="sm:ml-auto">Apache-2.0. Typefaces: SIL Open Font License.</span>
      </footer>
    </Section>
  );
}
