/** A Doc's table of contents: folded above the text when narrow, beside it when wide. */
import type { DocTocItem } from "../docs/toc.ts";
import { Icon } from "./bits.tsx";

const TOC_INDENT_CLASS: Readonly<Record<0 | 1 | 2, string>> = {
  0: "pl-2.5",
  1: "pl-5 text-[12.5px]",
  2: "pl-8 text-xs",
};

/** The contents above the text, folded, when the page is narrow. */
export function DocTopToc({
  toc,
  activeItem,
  open,
  onToggle,
  onSelect,
}: {
  readonly toc: readonly DocTocItem[];
  readonly activeItem: DocTocItem | undefined;
  readonly open: boolean;
  onToggle(): void;
  onSelect(slug: string): void;
}) {
  return (
    <nav
      aria-label="Table of contents"
      className="doc-toc-top sticky top-0 z-20 shrink-0 border-b border-ink-200 bg-ink-50 dark:border-ink-800 dark:bg-ink-900"
    >
      <button
        type="button"
        aria-expanded={open}
        onClick={onToggle}
        className="flex h-8 w-full items-center gap-2 px-4 text-left text-xs font-medium text-ink-700 transition-colors hover:bg-ink-100/80 dark:text-ink-200 dark:hover:bg-ink-800/70"
      >
        <Icon name="toc" className="size-3.5 text-ink-400 dark:text-ink-500" />
        <span className="shrink-0 font-semibold text-ink-900 dark:text-ink-100">
          Contents
        </span>
        <span aria-hidden="true" className="text-ink-300 dark:text-ink-600">
          ·
        </span>
        <span className="min-w-0 flex-1 truncate text-ink-600 dark:text-ink-300">
          {activeItem !== undefined
            ? activeItem.text
            : `${toc.length} sections`}
        </span>
        <Icon
          name="chevronDown"
          className={`size-4 shrink-0 text-ink-400 transition-transform ${open ? "rotate-180" : ""}`}
        />
      </button>
      {open && (
        <ol className="max-h-[min(55vh,20rem)] space-y-0.5 overflow-y-auto border-t border-ink-200/80 bg-white px-2 py-2 shadow-sm dark:border-ink-800 dark:bg-ink-950">
          {toc.map((item) => {
            const active = activeItem?.slug === item.slug;
            return (
              <li key={item.slug}>
                <button
                  type="button"
                  aria-current={active ? "location" : undefined}
                  onClick={() => onSelect(item.slug)}
                  className={`flex w-full items-center rounded-r-md border-l-2 py-1 pr-2.5 text-left text-[13px] leading-snug transition-colors ${TOC_INDENT_CLASS[item.indent]} ${
                    active
                      ? "border-signal-500 bg-signal-50/70 font-semibold text-ink-950 dark:bg-ink-800/80 dark:text-white"
                      : "border-transparent text-ink-600 hover:bg-ink-100/70 hover:text-ink-900 dark:text-ink-300 dark:hover:bg-ink-800/60 dark:hover:text-white"
                  }`}
                >
                  <span className="min-w-0 flex-1 break-words">
                    {item.text}
                  </span>
                </button>
              </li>
            );
          })}
        </ol>
      )}
    </nav>
  );
}

/** The contents beside the text, when the page is wide. */
export function DocSideToc({
  toc,
  activeSlug,
  onSelect,
}: {
  readonly toc: readonly DocTocItem[];
  readonly activeSlug: string | undefined;
  onSelect(slug: string): void;
}) {
  return (
    <nav
      aria-label="Table of contents"
      className="doc-toc-side w-54 shrink-0 flex-col overflow-y-auto border-r border-ink-200/80 bg-ink-50/40 px-2.5 py-6 dark:border-ink-800 dark:bg-ink-950/30"
    >
      <p className="px-2.5 pb-2 font-mono text-[10.5px] font-medium tracking-[0.08em] text-ink-400 uppercase dark:text-ink-500">
        Contents
      </p>
      <ol className="space-y-0.5">
        {toc.map((item) => {
          const active = activeSlug === item.slug;
          return (
            <li key={item.slug}>
              <button
                type="button"
                aria-current={active ? "location" : undefined}
                onClick={() => onSelect(item.slug)}
                className={`flex w-full items-start rounded-r-md border-l-2 py-1 pr-2 text-left text-[13px] leading-snug transition-colors ${TOC_INDENT_CLASS[item.indent]} ${
                  active
                    ? "border-signal-500 bg-signal-50/70 font-semibold text-ink-950 dark:bg-ink-800/80 dark:text-white"
                    : "border-transparent text-ink-600 hover:bg-ink-100/70 hover:text-ink-900 dark:text-ink-400 dark:hover:bg-ink-800/50 dark:hover:text-ink-100"
                }`}
              >
                <span className="min-w-0 flex-1 break-words">{item.text}</span>
              </button>
            </li>
          );
        })}
      </ol>
    </nav>
  );
}
