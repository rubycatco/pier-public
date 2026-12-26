import type { ReactNode } from "react";

import { INSET } from "@pier/design/bits";

import type { VersionOutline } from "../docs/docVersions.ts";
import type { DocHeading } from "../docs/toc.ts";
import type { VersionDiffHunk, VersionDiffRow } from "../docs/versionDiff.ts";
import { PassageDiffText } from "./PassageDiffText.tsx";

/** The section a change is in, by its heading's text in that version's outline; the opening before the first section. */
export function sectionName({ section }: VersionDiffHunk, outlines: { readonly before: VersionOutline | undefined; readonly after: VersionOutline }): string {
  const outline = section === undefined ? undefined : outlines[section.in];
  if (section === undefined || outline === undefined) return "Opening";
  let found: DocHeading | undefined;
  for (const heading of outline.headings) {
    if (heading.startOffset >= section.block.end) break;
    found = heading;
  }
  return found === undefined || found.slug === outline.omittedLeadingH1Slug ? "Opening" : found.text;
}

/** One change between two versions, under the name of its section. `brief`: the unchanged blocks around it take two lines at most. */
export function DocHunk({ piece, heading, action, brief = false }: {
  readonly piece: VersionDiffHunk;
  readonly heading: string;
  /** What leads to the change in the text. */
  readonly action?: ReactNode;
  readonly brief?: boolean;
}) {
  return (
    <div data-doc-change className={`${INSET} overflow-hidden`}>
      <div className="flex items-center justify-between gap-2 border-b border-hairline bg-ink-50 py-1 pr-1 pl-3 text-xs text-ink-500 dark:bg-ink-950/40 dark:text-ink-400">
        <span className="min-w-0 truncate font-medium">{heading}</span>
        {action}
      </div>
      <div className="space-y-2 px-3 py-2">
        {piece.rows.map((row, index) => <DocDiffRow key={index} row={row} brief={brief} />)}
      </div>
    </div>
  );
}

const SOURCE = "whitespace-pre-wrap break-words";

export function DocDiffRow({ row, brief = false }: { readonly row: VersionDiffRow; readonly brief?: boolean }) {
  switch (row.kind) {
    case "same":
      return <p className={`${SOURCE} text-ink-500 dark:text-ink-400 ${brief ? "line-clamp-2" : ""}`}>{row.after.text}</p>;
    case "removed":
      return <p className={SOURCE}><PassageDiffText parts={[{ value: row.before.text, removed: true }]} side="both" /></p>;
    case "added":
      return <p className={SOURCE}><PassageDiffText parts={[{ value: row.after.text, added: true }]} side="both" /></p>;
    case "changed":
      return <p className={SOURCE}><PassageDiffText parts={row.parts} side="both" /></p>;
  }
}
