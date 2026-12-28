import { Icon, INSET, LINK, LIST_CHOICE, OUTLINE_BUTTON } from "@pier/design/bits";

import { copy } from "./copy.ts";
import { Section } from "./Section.tsx";

const SOURCE = "https://github.com/rubycatco/pier-public";
const HOME = `${SOURCE}/tree/main/packages/design`;
/** The same line as in the package's README. */
const INSTALL = "npm install @rubycatco/pier-design react react-dom";
/** Where each part is, for a reader who wants one of them. */
const PARTS = [
  { file: "README.md", holds: "How to set it up" },
  { file: "src/tokens.css", holds: "Colors, type and lines" },
  { file: "src/bits.tsx", holds: "Buttons, fields, rows and marks" },
  { file: "src/kit.tsx", holds: "Menus, dialogs and tips" },
  { file: "src/charts.tsx", holds: "Charts" },
  { file: "src/icons.ts", holds: "Icons" },
  { file: "src/portraits", holds: "Portraits" },
  { file: "samples", holds: "The code of every sample above" },
] as const;

export function Use() {
  return (
    <Section id="use" title="Use it" line={<>It is part of Pier and changes with it. The source is open, in <a className={LINK} href={HOME}>packages/design</a>.</>}>
      <div className="mt-8 flex flex-wrap gap-2 sm:mt-12">
        <pre className={`${INSET} max-w-full p-2.5 font-mono text-[13px] leading-5 break-words whitespace-pre-wrap`}><code>{INSTALL}</code></pre>
        <button type="button" aria-label="Copy the install command" className={OUTLINE_BUTTON} onClick={() => void copy(INSTALL)}><Icon name="copy" className="size-3.5" />Copy</button>
      </div>
      <ul className="mt-8 grid gap-px border border-line bg-hairline sm:grid-cols-2 lg:grid-cols-4">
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
