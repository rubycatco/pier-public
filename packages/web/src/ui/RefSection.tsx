/**
 * In a card over `D-2 §1`: which section that is now, and the beginning of what it says (T-1724). Loaded with the first
 * such card, because Markdown draws the cards and this draws Markdown.
 */

import { useLayoutEffect, useMemo } from "react";

import { findDocSection, sectionLead, sectionMarkdown } from "../docs/docSection.ts";
import { sectionLandingNote, sectionNumberOf } from "../docs/sectionLanding.ts";
import { Markdown } from "../messages/Markdown.tsx";

/** About this much of a section is read in the card; the rest is a click away. */
const LEAD_LENGTH = 900;

export function RefSection({ content, section, heading, onFound }: {
  readonly content: string;
  readonly section: string;
  readonly heading?: string | undefined;
  /** Whether there is such a section to open. */
  onFound(found: boolean): void;
}) {
  const found = useMemo(() => findDocSection(content, section, heading), [content, section, heading]);
  const text = useMemo(() => (found.body === undefined ? "" : sectionMarkdown(content, found, sectionLead(content, found, LEAD_LENGTH))), [content, found]);
  const { landing } = found;
  const exists = found.body !== undefined;
  useLayoutEffect(() => onFound(exists), [onFound, exists]);
  const note = sectionLandingNote(landing);
  const asked = sectionNumberOf(section);
  return (
    <>
      {landing?.kind === "found" && (
        <p data-ref-preview-section="" className="mt-1.5 text-sm break-words text-ink-700 dark:text-ink-200">
          {landing.number === undefined ? "§" : `§${landing.number}`} {landing.heading.text}
          {asked !== undefined && landing.number !== undefined && landing.number !== asked && (
            <span className="text-ink-500 dark:text-ink-400"> (written as §{asked})</span>
          )}
        </p>
      )}
      {note !== undefined && (
        <p data-ref-preview-section="" className="mt-1.5 text-sm break-words text-amber-800 dark:text-amber-200">
          {note}
        </p>
      )}
      {text !== "" && (
        // A long section scrolls here. Its links work, and its pictures and pages wait for a click.
        <div data-ref-preview-text="" className="mt-2 max-h-60 overflow-y-auto overscroll-contain border-t border-hairline pt-2 text-sm">
          <Markdown breaks={false} htmlBlocks deferMedia deferBlocks text={text} />
        </div>
      )}
    </>
  );
}
