import type { ReactNode } from "react";

/** A chapter of the page: a name in large letters, one sentence, and something to try. */
export function Section({ id, title, line, children, bleed }: {
  readonly id: string;
  readonly title: string;
  readonly line: ReactNode;
  readonly children: ReactNode;
  /** Goes over the title from edge to edge. */
  readonly bleed?: ReactNode;
}) {
  return (
    <section id={id} aria-labelledby={`${id}-title`} className="pt-20 sm:pt-32">
      {bleed}
      <div className="mx-auto max-w-[90rem] px-5 sm:px-10">
        <h2 id={`${id}-title`} className="title-type text-[40px] leading-none text-balance text-ink-950 sm:text-[56px] dark:text-ink-50">{title}</h2>
        <p className="mt-3 max-w-xl text-base text-ink-600 dark:text-ink-300">{line}</p>
        {children}
      </div>
    </section>
  );
}
