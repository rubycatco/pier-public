import { useState } from "react";

import { Section } from "./Section.tsx";

const FACES = [
  { name: "Young Serif", job: "names things", className: "title-type text-[40px]! leading-tight sm:text-[96px]!", text: "Come back to one question." },
  { name: "Pier Sans", job: "says things", className: "font-sans text-[22px]! leading-snug sm:text-[40px]!", text: "The page is ready. Shall I publish it?" },
  { name: "Ioskeley Mono", job: "numbers things", className: "font-mono text-[22px]! leading-snug sm:text-[40px]!", text: "T-42 · 14:55 · 7df103a" },
] as const;
const SIZES = [10, 11, 12, 13, 14, 15, 16, 18, 20, 22, 24, 40, 56, 96] as const;

function Face({ name, job, className, text }: (typeof FACES)[number]) {
  const [words, setWords] = useState<string>(text);
  return (
    <div className="border-t border-hairline py-5 sm:py-8">
      <p className="text-[13px] text-ink-600 dark:text-ink-300"><strong className="font-semibold text-ink-950 dark:text-ink-50">{name}</strong> {job}</p>
      {/* A line that wraps as it is typed, which an input does not. */}
      <span className="mt-2 grid">
        <span aria-hidden="true" className={`invisible pb-2 col-start-1 row-start-1 break-words whitespace-pre-wrap ${className}`}>{words || " "}</span>
        <textarea aria-label={`Type in ${name}`} rows={1} spellCheck={false} value={words} onChange={(event) => setWords(event.target.value)}
          className={`site-type pb-2 col-start-1 row-start-1 resize-none overflow-hidden text-ink-950 dark:text-ink-50 ${className}`} />
      </span>
    </div>
  );
}

export function Type() {
  return (
    <Section id="type" title="Three typefaces" line="Type over them.">
      <div className="mt-8 border-b border-hairline sm:mt-12">{FACES.map((face) => <Face key={face.name} {...face} />)}</div>
      <div aria-hidden="true" className="flex items-baseline gap-x-5 overflow-hidden pt-6 sm:gap-x-8">
        {SIZES.map((size) => (
          <span key={size} className={`flex flex-col items-start ${size > 40 ? "max-lg:hidden" : size > 18 ? "max-sm:hidden" : ""}`}>
            <span className={size > 16 ? "title-type" : ""} style={{ fontSize: size, lineHeight: 1 }}>Ag</span>
            <span className="mt-2 font-mono text-[10px] text-ink-600 dark:text-ink-300">{size}</span>
          </span>
        ))}
      </div>
    </Section>
  );
}
