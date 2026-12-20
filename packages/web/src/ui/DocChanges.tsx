import { useQuery } from "@tanstack/react-query";
import { useEffect, useMemo, useState } from "react";

import type { DocContentResponse, DocDto } from "@pier/shared/protocol";

import { extractDocOutline, type DocHeading, type DocOutline } from "../docs/toc.ts";
import { diffVersions, versionBlocks, type VersionDiffGap, type VersionDiffHunk, type VersionDiffRow } from "../docs/versionDiff.ts";
import { ALERT, FILTER_SELECT, INLINE_QUIET_BUTTON } from "./bits.tsx";
import { Select } from "./kit.tsx";
import { PassageDiffText } from "./PassageDiffText.tsx";
import { messageOf, useSession } from "./session.ts";

/**
 * What changed in a Doc since one of its earlier versions, in place of its text (T-1270): each change with the
 * unchanged block before and after it, and the unchanged blocks between changes folded.
 */
export function DocChanges({
  current,
  base,
  onBase,
  outline,
  onShown,
  onShowInText,
}: {
  /** The Doc's latest version, as the page shows it. */
  readonly current: DocContentResponse;
  /** The earlier version it is compared with. */
  readonly base: number;
  onBase(version: number): void;
  /** The latest version's outline, to say which section each change is in. */
  readonly outline: Outline;
  /** Called once the changes up to `current` are on screen: only then has the reader seen that version. */
  onShown(doc: DocDto): void;
  /** Leaves the changes for the text, at this span of the latest version. */
  onShowInText(start: number, end: number): void;
}) {
  const { api } = useSession();
  const { doc } = current;
  // Each version's text never changes: kept for the visit apart from the Doc's own queries, which events refresh.
  const earlier = useQuery({
    queryKey: ["doc-version", doc.id, base],
    queryFn: () => api.docVersion(doc.ref, base),
    staleTime: Infinity,
    retry: false,
  });
  const compared = earlier.data?.doc.id === doc.id ? earlier.data : undefined;
  const earlierOutline = useMemo(() => (compared === undefined ? undefined : extractDocOutline(compared.content)), [compared]);
  const diff = useMemo(
    () =>
      compared === undefined || earlierOutline === undefined
        ? undefined
        : diffVersions(
            versionBlocks(compared.content, compared.blocks, earlierOutline.headings.map((heading) => heading.startOffset)),
            versionBlocks(current.content, current.blocks, outline.headings.map((heading) => heading.startOffset)),
          ),
    [compared, earlierOutline, current.content, current.blocks, outline.headings],
  );
  useEffect(() => {
    if (diff !== undefined) onShown(doc);
  }, [diff, doc, onShown]);

  const options = useMemo(
    () =>
      Array.from({ length: doc.version - 1 }, (_, index) => {
        const version = doc.version - 1 - index;
        const notes = [version === doc.version - 1 && "previous", version === doc.settled_version && "settled"].filter(Boolean);
        return { value: version, label: [`v${version}`, ...notes].join(" · ") };
      }),
    [doc.version, doc.settled_version],
  );

  return (
    <section data-doc-changes aria-label={`Changes in ${doc.ref} since version ${base}`} className="mx-auto max-w-[43rem] font-sans">
      <div className="mb-3 flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-ink-500 dark:text-ink-400">
        <span>Changes to v{doc.version} since</span>
        <Select label="Compare with version" value={base} options={options} onChange={onBase} className={FILTER_SELECT} />
        {diff !== undefined && <span role="status">{diff.changes === 0 ? "No changes to the text" : diff.changes === 1 ? "1 change" : `${diff.changes} changes`}</span>}
      </div>
      {earlier.isError ? (
        <p role="alert" className={ALERT}>
          Could not load v{base}: {messageOf(earlier.error)}{" "}
          <button type="button" className={INLINE_QUIET_BUTTON} onClick={() => void earlier.refetch()}>Try again</button>
        </p>
      ) : diff === undefined ? (
        <p role="status" className="text-sm text-ink-500 dark:text-ink-400">Loading v{base}…</p>
      ) : (
        <div className="space-y-3 text-sm leading-relaxed text-ink-900 dark:text-ink-100">
          {diff.pieces.map((piece, index) =>
            piece.kind === "gap" ? (
              <Gap key={`${base}:${index}`} piece={piece} />
            ) : (
              <Hunk key={`${base}:${index}`} piece={piece} heading={sectionName(piece, { before: earlierOutline, after: outline })} onShowInText={onShowInText} />
            ),
          )}
        </div>
      )}
    </section>
  );
}

type Outline = Pick<DocOutline, "headings" | "omittedLeadingH1Slug">;

/** The section a change is in, by its heading's text in that version's outline; the opening before the first section. */
function sectionName({ section }: VersionDiffHunk, outlines: { readonly before: Outline | undefined; readonly after: Outline }): string {
  const outline = section === undefined ? undefined : outlines[section.in];
  if (section === undefined || outline === undefined) return "Opening";
  let found: DocHeading | undefined;
  for (const heading of outline.headings) {
    if (heading.startOffset >= section.block.end) break;
    found = heading;
  }
  return found === undefined || found.slug === outline.omittedLeadingH1Slug ? "Opening" : found.text;
}

function Hunk({ piece, heading, onShowInText }: { readonly piece: VersionDiffHunk; readonly heading: string; onShowInText(start: number, end: number): void }) {
  const { target } = piece;
  return (
    <div data-doc-change className="overflow-hidden rounded-lg border border-ink-200 dark:border-ink-800">
      <div className="flex items-center justify-between gap-2 border-b border-ink-200 bg-ink-50 py-1 pr-1 pl-3 text-xs text-ink-500 dark:border-ink-800 dark:bg-ink-950/40 dark:text-ink-400">
        <span className="min-w-0 truncate font-medium">{heading}</span>
        {target !== undefined && (
          <button type="button" className={INLINE_QUIET_BUTTON} onClick={() => onShowInText(target.start, target.end)}>
            Show in text
          </button>
        )}
      </div>
      <div className="space-y-2 px-3 py-2">
        {piece.rows.map((row, index) => <Row key={index} row={row} />)}
      </div>
    </div>
  );
}

/** Unchanged blocks between changes: folded until opened. */
function Gap({ piece }: { readonly piece: VersionDiffGap }) {
  const [open, setOpen] = useState(false);
  const count = piece.rows.length;
  return (
    <div>
      <button type="button" aria-expanded={open} className={INLINE_QUIET_BUTTON} onClick={() => setOpen(!open)}>
        {open ? "Hide" : "Show"} {count === 1 ? "1 unchanged block" : `${count} unchanged blocks`}
      </button>
      {open && (
        <div className="mt-2 space-y-2 px-3">
          {piece.rows.map((row, index) => <Row key={index} row={row} />)}
        </div>
      )}
    </div>
  );
}

const SOURCE = "whitespace-pre-wrap break-words";

function Row({ row }: { readonly row: VersionDiffRow }) {
  switch (row.kind) {
    case "same":
      return <p className={`${SOURCE} text-ink-500 dark:text-ink-400`}>{row.after.text}</p>;
    case "removed":
      return <p className={SOURCE}><PassageDiffText parts={[{ value: row.before.text, removed: true }]} side="both" /></p>;
    case "added":
      return <p className={SOURCE}><PassageDiffText parts={[{ value: row.after.text, added: true }]} side="both" /></p>;
    case "changed":
      return <p className={SOURCE}><PassageDiffText parts={row.parts} side="both" /></p>;
  }
}
