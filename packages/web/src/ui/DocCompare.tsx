import { useQueries } from "@tanstack/react-query";
import { useLayoutEffect, useMemo, useState } from "react";

import { ALERT, Icon, INLINE_QUIET_BUTTON, LINK } from "@pier/design/bits";

import { briefDiff, hunksOf } from "../docs/briefDiff.ts";
import { docBlocks } from "@pier/editor/docBlocks";
import { parseDoc } from "@pier/editor/passages";
import { spanLabel, type ComparedSpan } from "../docs/docChangeLine.ts";
import { diffDocVersions, docVersionQuery, linkIntoText } from "../docs/docVersions.ts";
import { followPassage } from "../docs/passageLink.ts";
import { extractDocOutline } from "../docs/toc.ts";
import { hashForDoc, isPlainLeftClick } from "../routes.ts";
import { DocHunk, sectionName } from "./DocHunk.tsx";
import { messageOf, useSession } from "./session.ts";
import { PlaceLink } from "./TaskLink.tsx";

/**
 * What an agent changed in a Doc for one conversation, under the line that says so (T-1723). Each stretch of its versions is
 * compared on its own, since what others changed in between is not its doing, and read only once it is opened.
 */
export function DocCompare({ docRef, spans, onShown }: {
  readonly docRef: string;
  readonly spans: readonly ComparedSpan[];
  /** Called when what is shown has changed its height, before it is painted. */
  readonly onShown: () => void;
}) {
  return (
    <div data-doc-compare={docRef} className="grid min-w-0 gap-2 border border-t-0 border-hairline bg-paper p-2 text-[13px] leading-normal text-ink-900 dark:text-ink-100">
      {spans.length === 1
        ? spans.map((span) => <Span key={span.to} docRef={docRef} span={span} onShown={onShown} />)
        : spans.map((span, index) => <FoldedSpan key={span.to} docRef={docRef} span={span} onShown={onShown} openFirst={index === 0} />)}
      <p className="px-1.5 text-xs">
        <PlaceLink href={hashForDoc(docRef)} data-pier-ref={docRef} className={LINK}>Open {docRef}</PlaceLink>
      </p>
    </div>
  );
}

function FoldedSpan({ docRef, span, onShown, openFirst }: { readonly docRef: string; readonly span: ComparedSpan; readonly onShown: () => void; readonly openFirst: boolean }) {
  const [open, setOpen] = useState(openFirst);
  useLayoutEffect(onShown, [open, onShown]);
  return (
    <section aria-label={spanLabel(span)} className="grid min-w-0 gap-2">
      <button type="button" aria-expanded={open} className={`${INLINE_QUIET_BUTTON} justify-self-start`} onClick={() => setOpen(!open)}>
        <Icon name={open ? "chevronDown" : "next"} className="size-2.5" />
        {spanLabel(span)}
      </button>
      {open && <Span docRef={docRef} span={span} onShown={onShown} />}
    </section>
  );
}

function Span({ docRef, span: { from, to }, onShown }: { readonly docRef: string; readonly span: ComparedSpan; readonly onShown: () => void }) {
  const { api } = useSession();
  const [whole, setWhole] = useState(false);
  const versions = useQueries({ queries: [docVersionQuery(api, docRef, from), docVersionQuery(api, docRef, to)] });
  const [before, after] = [versions[0].data, versions[1].data];
  const compared = useMemo(() => {
    if (before === undefined || after === undefined) return undefined;
    // Parsing is most of the work on a long Doc: once for each version.
    const root = parseDoc(after.content);
    const outlines = { before: extractDocOutline(before.content), after: extractDocOutline(after.content, root) };
    const diff = diffDocVersions(before, outlines.before, after, outlines.after);
    return { outlines, diff, brief: briefDiff(diff), content: after.content, blocks: docBlocks(after.content, root) };
  }, [before, after]);
  const failed = versions.findIndex((version) => version.isError);
  useLayoutEffect(onShown, [compared, failed, whole, onShown]);

  if (failed !== -1) {
    return (
      <p role="alert" className={ALERT}>
        Could not load v{failed === 0 ? from : to}: {messageOf(versions[failed]!.error)}{" "}
        <button type="button" className={INLINE_QUIET_BUTTON} onClick={() => void versions[failed]!.refetch()}>Try again</button>
      </p>
    );
  }
  if (compared === undefined) return <p role="status" className="text-xs text-ink-500 dark:text-ink-400">Loading what changed…</p>;
  const { outlines, diff, brief, content, blocks } = compared;
  if (diff.changes === 0) return <p className="text-xs text-ink-500 dark:text-ink-400">No changes to the text</p>;
  const shortened = !whole && (brief.more > 0 || brief.cut);
  return (
    <>
      {(whole ? hunksOf(diff) : brief.hunks).map((piece, index) => (
        <DocHunk
          key={index}
          piece={piece}
          brief={!whole}
          heading={sectionName(piece, outlines)}
          action={piece.target !== undefined && <InText docRef={docRef} {...linkIntoText(docRef, content, blocks, piece.target.start)} />}
        />
      ))}
      {shortened && (
        <button type="button" className={`${INLINE_QUIET_BUTTON} justify-self-start`} onClick={() => setWhole(true)}>
          {brief.more === 0 ? "Show all of it" : `Show ${brief.more} more ${brief.more === 1 ? "change" : "changes"}`}
        </button>
      )}
    </>
  );
}

/** Leads to the change in the Doc as it is now, beside the conversation when there is room. */
function InText({ docRef, href, source }: { readonly docRef: string; readonly href: string; readonly source: string | undefined }) {
  return (
    <PlaceLink
      href={href}
      data-pier-ref={docRef}
      className={`${INLINE_QUIET_BUTTON} shrink-0`}
      onClick={(event) => {
        // The link opens the Doc first: only then is there a page to look for the passage on.
        if (source !== undefined && isPlainLeftClick(event)) requestAnimationFrame(() => followPassage(source, href));
      }}
    >
      Show in text
    </PlaceLink>
  );
}
