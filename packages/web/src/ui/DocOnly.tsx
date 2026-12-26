/**
 * One section of a Doc shown alone (T-1724). The address says so (`&only=1`), so a reload, the browser's Back and a
 * link sent to someone else all show the same. The rest of the text is folded away, not taken out: its offsets and
 * comments work as before, and whatever has to be seen in it, such as a comment's passage, shows the whole Doc again.
 * So does editing: a save takes the whole text, and nobody should save a change they cannot see.
 */

import { useCallback, useLayoutEffect, useRef, type RefObject } from "react";

import { OUTLINE_BUTTON, QUIET_BUTTON } from "@pier/design/bits";

import { headingPath, sectionEnd } from "../docs/docSection.ts";
import type { DocHeading, DocReadingScope } from "../docs/toc.ts";
import { hashForDoc } from "../routes.ts";
import { foldAway, revealFold } from "./DocFolds.tsx";

interface DocOnlyOptions {
  readonly docRef: string;
  /** The address of the same place in the whole Doc. */
  readonly whole: string;
  /** The section the address asks to show alone, once it is found in the text; undefined for the whole Doc. */
  readonly heading: DocHeading | undefined;
  readonly headings: readonly DocHeading[];
  readonly content: string;
  readonly scope: DocReadingScope;
  /** The Doc's text is on the page: not its changes, nor a page still loading. */
  readonly shown: boolean;
  readonly prose: RefObject<HTMLElement | null>;
  /** Where `heading` stands in the page's scroller now, from its top. */
  topOf(heading: DocHeading): number | undefined;
  go(href: string, mode: "push" | "replace"): void;
  /** The whole Doc is back after `slug` was shown alone: put that heading `top` from the scroller's top again, or at it. */
  onBack(slug: string, top: number | undefined): void;
}

/** Folds away what is outside the section. Call it before the effect that scrolls to the address's section. */
export function useDocOnly(options: DocOnlyOptions) {
  const { docRef, whole, heading, headings, content, scope, shown, prose, go } = options;
  const latest = useRef(options);
  latest.current = options;
  const cameFrom = useRef<{ readonly slug: string; readonly top: number } | undefined>(undefined);
  /** What is shown alone, until the whole Doc is back in place. */
  const alone = useRef<string | undefined>(undefined);

  const show = useCallback((next: DocHeading) => {
    const now = latest.current;
    if (now.heading === undefined) {
      const top = now.topOf(next);
      cameFrom.current = top === undefined ? undefined : { slug: next.slug, top };
    }
    // A folded heading would be all there is to read.
    const below = now.prose.current?.querySelector(`#${CSS.escape(next.domId)}`)?.nextElementSibling;
    if (below) revealFold(below);
    // One entry above the whole Doc's, whichever sections are shown in it, so one Back leads there.
    go(hashForDoc(docRef, next.slug, undefined, true), now.heading === undefined && history.state?.docOnly !== docRef ? "push" : "replace");
  }, [docRef, go]);

  const leave = useCallback(() => {
    const now = latest.current.heading;
    if (now === undefined) return;
    if (history.state?.docOnly === docRef) history.back();
    else go(whole, "replace");
  }, [docRef, whole, go]);

  /** Shows the whole Doc from here on, for something in it that is about to be scrolled to. */
  const reveal = useCallback(() => {
    if (latest.current.heading === undefined) return;
    alone.current = cameFrom.current = undefined;
    go(whole, "replace");
  }, [whole, go]);

  useLayoutEffect(() => {
    if (!shown) return;
    if (heading === undefined) {
      const slug = alone.current;
      const from = cameFrom.current;
      alone.current = cameFrom.current = undefined;
      if (slug !== undefined) latest.current.onBack(from?.slug ?? slug, from?.top);
      return;
    }
    alone.current = heading.slug;
    const end = sectionEnd(headings, heading, content.length);
    const away: HTMLElement[] = [];
    let outside = true;
    for (const child of prose.current?.querySelector(".markdown")?.children ?? []) {
      if (!(child instanceof HTMLElement)) continue;
      const id = child.dataset.docBlock ?? child.querySelector<HTMLElement>("[data-doc-block]")?.dataset.docBlock;
      const block = scope.blockById(id);
      // A rule has no place of its own: it goes with what is before it.
      if (block !== undefined) outside = block.start < heading.startOffset || block.start >= end;
      child.toggleAttribute("data-doc-outside", outside);
      if (outside) away.push(child);
    }
    const release = foldAway(away, reveal);
    return () => {
      release();
      for (const child of away) child.removeAttribute("data-doc-outside");
    };
  }, [shown, heading, headings, content, scope, prose, reveal]);

  return { show, leave, reveal };
}

const SLASH = <span aria-hidden="true" className="text-ink-400 dark:text-ink-500">/</span>;

/** Where the section shown alone is, and the way back to the whole Doc. */
export function DocOnlyBar({ title, headings, heading, titleSlug, onShow, onLeave }: {
  readonly title: string;
  readonly headings: readonly DocHeading[];
  readonly heading: DocHeading;
  /** The first heading, when it only repeats the title. */
  readonly titleSlug: string | null;
  onShow(heading: DocHeading): void;
  onLeave(): void;
}) {
  const path = headingPath(headings, heading).filter((each) => each !== heading && each.slug !== titleSlug);
  return (
    <nav aria-label="Section shown" data-doc-only={heading.slug} className="flex min-h-9 items-center gap-1 border-b border-hairline px-4 text-sm print:hidden">
      <span className="flex min-w-0 shrink items-center gap-1 text-ink-600 max-md:hidden dark:text-ink-300"><span className="truncate">{title}</span>{SLASH}</span>
      {path.map((each) => (
        <span key={each.slug} className="flex min-w-0 shrink items-center gap-1">
          <button type="button" className={`${QUIET_BUTTON} min-w-0`} onClick={() => onShow(each)}><span className="truncate">{each.text}</span></button>
          {SLASH}
        </span>
      ))}
      <b className="min-w-0 truncate font-semibold text-ink-950 dark:text-ink-50">{heading.text}</b>
      <button type="button" className={`${OUTLINE_BUTTON} ml-auto shrink-0`} onClick={onLeave}>Whole Doc</button>
    </nav>
  );
}
