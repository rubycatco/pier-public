import { useQuery } from "@tanstack/react-query";
import { useEffect, useMemo, useState } from "react";

import type { DocContentResponse, DocDto } from "@pier/shared/protocol";
import { ALERT, FILTER_SELECT, INLINE_QUIET_BUTTON } from "@pier/design/bits";
import { Select } from "@pier/design/kitSelect";

import { changesLabel } from "../docs/docNews.ts";
import { diffDocVersions, docVersionQuery, type VersionOutline } from "../docs/docVersions.ts";
import { extractDocOutline } from "../docs/toc.ts";
import type { VersionDiffGap } from "../docs/versionDiff.ts";
import { DocDiffRow, DocHunk, sectionName } from "./DocHunk.tsx";
import { messageOf, useSession } from "./session.ts";

/** A comparison that is drawn: the version it starts from and the Doc it goes to. */
export interface ShownChanges {
  readonly from: number;
  readonly doc: DocDto;
}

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
  readonly outline: VersionOutline;
  /** Called once the changes from `base` up to `current` are on screen: only then has the reader seen them. */
  onShown(shown: ShownChanges): void;
  /** Leaves the changes for the text, at this span of the latest version. */
  onShowInText(start: number, end: number): void;
}) {
  const { api } = useSession();
  const { doc, content, blocks } = current;
  const { headings } = outline;
  const earlier = useQuery(docVersionQuery(api, doc.ref, base));
  const compared = earlier.data?.doc.id === doc.id ? earlier.data : undefined;
  const earlierOutline = useMemo(() => (compared === undefined ? undefined : extractDocOutline(compared.content)), [compared]);
  const diff = useMemo(
    () => (compared === undefined || earlierOutline === undefined ? undefined : diffDocVersions(compared, earlierOutline, { content, blocks }, { headings })),
    [compared, earlierOutline, content, blocks, headings],
  );
  useEffect(() => {
    if (diff !== undefined) onShown({ from: base, doc });
  }, [diff, base, doc, onShown]);

  const options = useMemo(
    () =>
      Array.from({ length: doc.version - 1 }, (_, index) => {
        const version = doc.version - 1 - index;
        const notes = [version === doc.version - 1 && "previous", version === doc.settled_version && "settled"].filter(Boolean);
        return { value: version, label: [`v${version}`, ...notes].join(" · ") };
      }),
    [doc.version, doc.settled_version],
  );

  const inText = (target: { readonly start: number; readonly end: number } | undefined) => target !== undefined && (
    <button type="button" className={INLINE_QUIET_BUTTON} onClick={() => onShowInText(target.start, target.end)}>
      Show in text
    </button>
  );

  return (
    <section data-doc-changes aria-label={`Changes in ${doc.ref} since version ${base}`} className="mx-auto max-w-[43rem] font-sans">
      <div className="mb-3 flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-ink-500 dark:text-ink-400">
        <span>Changes to v{doc.version} since</span>
        <Select label="Compare with version" value={base} options={options} onChange={onBase} className={FILTER_SELECT} />
        {diff !== undefined && <span role="status">{changesLabel(diff.changes)}</span>}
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
              <DocHunk key={`${base}:${index}`} piece={piece} heading={sectionName(piece, { before: earlierOutline, after: outline })} action={inText(piece.target)} />
            ),
          )}
        </div>
      )}
    </section>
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
          {piece.rows.map((row, index) => <DocDiffRow key={index} row={row} />)}
        </div>
      )}
    </div>
  );
}
