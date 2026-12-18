/** A Doc's table of contents: folded above the text when narrow, beside it when wide. */
import type { ReactNode } from "react";

import type { DocTocItem } from "../docs/toc.ts";
import { Icon, GROUP_LABEL } from "./bits.tsx";

const TOC_INDENT_CLASS: Readonly<Record<0 | 1 | 2, string>> = {
  0: "pl-2.5",
  1: "pl-5 text-[12.5px]",
  2: "pl-8 text-xs",
};

/** The contents above the text, folded, when the page is narrow. */
export function DocTopToc({
  toc,
  activeItem,
  comments,
  open,
  onToggle,
  onSelect,
}: {
  readonly toc: readonly DocTocItem[];
  readonly comments: ReactNode;
  readonly activeItem: DocTocItem | undefined;
  readonly open: boolean;
  onToggle(): void;
  onSelect(slug: string): void;
}) {
  // The top level of the outline, and the one the reader is in (a subsection counts as its section).
  const sections = toc.filter((item) => item.indent === 0);
  const activeAt = activeItem === undefined ? -1 : toc.indexOf(activeItem);
  const activeTop = activeAt === -1 ? undefined : toc.slice(0, activeAt + 1).findLast((item) => item.indent === 0);
  return (
    <nav
      aria-label="Table of contents"
      className="doc-toc-top sticky top-0 z-20 shrink-0 border-b border-ink-200 bg-ink-50 dark:border-ink-800 dark:bg-ink-900"
    >
      <div className="flex items-center">
        <button
          type="button"
          aria-expanded={open}
          onClick={onToggle}
          className="flex h-8 min-w-0 flex-1 items-center gap-2 px-4 text-left text-xs font-medium text-ink-700 transition-colors hover:bg-ink-100/80 md:flex-none md:pr-3 dark:text-ink-200 dark:hover:bg-ink-800/70"
        >
          <Icon name="toc" className="size-3.5 text-ink-400 dark:text-ink-500" />
          <span className="shrink-0 font-semibold text-ink-900 dark:text-ink-100">
            Contents
          </span>
          <span aria-hidden="true" className="text-ink-300 md:hidden dark:text-ink-600">
            ·
          </span>
          <span className="min-w-0 flex-1 truncate text-ink-600 md:hidden dark:text-ink-300">
            {activeItem !== undefined
              ? activeItem.text
              : `${toc.length} sections`}
          </span>
          <Icon
            name="chevronDown"
            className={`size-4 shrink-0 text-ink-400 transition-transform ${open ? "rotate-180" : ""}`}
          />
        </button>
        {/* Wider screens list the sections themselves, one click from each; the button above keeps the full outline. */}
        <ol
          aria-label="Sections"
          className="flex h-8 min-w-0 flex-1 items-center gap-0.5 overflow-x-auto border-l border-ink-200 pr-2 pl-2 [scrollbar-width:none] max-md:hidden dark:border-ink-800"
        >
          {sections.map((item, index) => {
            const active = activeTop?.slug === item.slug;
            return (
              <li key={item.slug} className="shrink-0">
                <button
                  type="button"
                  aria-current={active ? "location" : undefined}
                  onClick={() => onSelect(item.slug)}
                  title={item.text}
                  className={`flex h-6 max-w-[16rem] items-center gap-1.5 rounded-md px-2 text-xs transition-colors ${
                    active
                      ? "bg-white font-semibold text-ink-950 shadow-xs ring-1 ring-ink-200 dark:bg-ink-800 dark:text-white dark:ring-ink-700"
                      : "text-ink-600 hover:bg-ink-100/80 hover:text-ink-900 dark:text-ink-300 dark:hover:bg-ink-800/60 dark:hover:text-white"
                  }`}
                >
                  {/* Drawn by CSS, so the button's text is the section's name alone. */}
                  <span aria-hidden="true" data-n={index + 1} className="font-mono text-[10.5px] text-ink-400 tabular-nums before:content-[attr(data-n)] dark:text-ink-500" />
                  <span className="truncate">{item.text}</span>
                </button>
              </li>
            );
          })}
        </ol>
        {comments}
      </div>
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
                  className={`flex w-full items-center rounded-md py-1 pr-2.5 text-left text-[13px] leading-snug transition-colors ${TOC_INDENT_CLASS[item.indent]} ${
                    active
                      ? "bg-ink-200/60 font-semibold text-ink-950 dark:bg-ink-800/80 dark:text-white"
                      : "text-ink-600 hover:bg-ink-100/70 hover:text-ink-900 dark:text-ink-300 dark:hover:bg-ink-800/60 dark:hover:text-white"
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
      className="doc-toc-side order-last mr-6 w-[clamp(14rem,23cqw,18.25rem)] shrink-0 flex-col overflow-y-auto py-5"
    >
      <p className={`mb-1.5 flex items-center justify-between border-b border-ink-200 px-2.5 pb-2.5 dark:border-ink-800 ${GROUP_LABEL}`}>
        Contents
        <span className="text-xs font-normal text-ink-500 tabular-nums dark:text-ink-400">{toc.length} sections</span>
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
                className={`flex w-full items-start rounded-md py-1.5 pr-2 text-left text-[13px] leading-snug transition-colors ${TOC_INDENT_CLASS[item.indent]} ${
                  active
                    ? "bg-ink-200/60 font-semibold text-ink-950 dark:bg-ink-800/80 dark:text-white"
                    : "text-ink-600 hover:bg-ink-100/70 hover:text-ink-900 dark:text-ink-400 dark:hover:bg-ink-800/50 dark:hover:text-ink-100"
                }`}
              >
                <span className="min-w-0 flex-1 text-balance break-words">{item.text}</span>
              </button>
            </li>
          );
        })}
      </ol>
    </nav>
  );
}
