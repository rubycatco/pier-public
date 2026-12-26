/**
 * The Docs an agent changed, where it says so (T-1723): a line under its reply, and a list on its Task. A line opens in its
 * place to what changed. The changes already stand: nothing here approves them or counts as unread.
 */
import { createContext, useCallback, useContext, useLayoutEffect, useRef, useState } from "react";

import type { DocChangeDto, TaskDocChangeDto } from "@pier/shared/protocol";
import { Icon, INLINE_QUIET_BUTTON, INSET_ROW_BUTTON } from "@pier/design/bits";

import { comparedSpans, spansLabel } from "../docs/docChangeLine.ts";
import { hashForDoc } from "../routes.ts";
import { createLazyComponent, LazySlot } from "./LazySlot.tsx";
import { showItself } from "./pageScroll.ts";
import { RefStub } from "./RefStub.tsx";
import { useSession } from "./session.ts";
import { PlaceLink } from "./TaskLink.tsx";

// Comparing two versions loads when a line is first opened: it takes no room in the first load.
const LazyDocCompare = createLazyComponent(async () => (await import("./DocCompare.tsx")).DocCompare);

/**
 * Called when a line opens or closes anywhere in a list of messages, also in what stands above its first message: the list
 * keeps the reader's place instead of following its end, as when a long message is opened.
 */
export const DocChangeResizeContext = createContext<(() => void) | undefined>(undefined);

export function DocChangeLines({ changes, label, first = Infinity }: {
  readonly changes: readonly (TaskDocChangeDto | DocChangeDto)[] | undefined;
  /** What the lines are, for who cannot see where they stand. */
  readonly label: string;
  /** How many Docs to list before the reader asks for the rest. */
  readonly first?: number;
}) {
  const [all, setAll] = useState(false);
  if (changes === undefined || changes.length === 0) return null;
  const more = all ? 0 : Math.max(0, changes.length - first);
  return (
    <div role="group" aria-label={label} data-doc-change-lines className="mt-1.5 grid max-w-3xl min-w-0 gap-1 whitespace-normal">
      {changes.slice(0, changes.length - more).map((change) => <DocChangeLine key={change.doc_ref} change={change} />)}
      {more > 0 && (
        <button type="button" className={`${INLINE_QUIET_BUTTON} justify-self-start`} onClick={() => setAll(true)}>
          Show {more} more {more === 1 ? "Doc" : "Docs"}
        </button>
      )}
    </div>
  );
}

function DocChangeLine({ change }: { readonly change: TaskDocChangeDto | DocChangeDto }) {
  const { me } = useSession();
  const onResize = useContext(DocChangeResizeContext);
  const [open, setOpen] = useState(false);
  const box = useRef<HTMLDivElement>(null);
  const pressed = useRef(false);
  const { doc_ref: ref, title, spans } = change;
  // The line that was pressed stays on screen with what changed under it.
  const keepInView = useCallback(() => {
    showItself(box.current);
    onResize?.();
  }, [onResize]);
  useLayoutEffect(() => {
    if (pressed.current) keepInView();
  }, [open, keepInView]);

  const compared = comparedSpans(spans);
  const face = (
    <>
      {/* Where the versions would leave no room for the title, they go under it. */}
      <span className="flex min-w-0 flex-1 flex-wrap items-center gap-x-2">
        <span className="flex min-w-0 grow basis-32 gap-2">
          <RefStub text={ref} />
          <span className="min-w-0 flex-1 truncate text-ink-950 dark:text-ink-50">{title}</span>
        </span>
        <span className="flex min-w-0 flex-wrap gap-x-2 tabular-nums">
          <span>{spansLabel(spans)}</span>
          {compared.length > 0 && "added" in change && <span>+{change.added} −{change.removed}</span>}
        </span>
      </span>
    </>
  );
  // A Doc made here has nothing to compare with, and only the signed-in owner may read earlier versions: the line leads to the Doc.
  if (compared.length === 0 || me.kind !== "human" || me.role !== "owner") {
    return <PlaceLink href={hashForDoc(ref)} data-pier-ref={ref} className={INSET_ROW_BUTTON}>{face}</PlaceLink>;
  }
  return (
    // Room at the bottom for the button that floats there and leads back to the newest message.
    <div ref={box} className="min-w-0 scroll-mt-2 scroll-mb-12">
      <button
        type="button"
        aria-expanded={open}
        className={INSET_ROW_BUTTON}
        onClick={() => {
          pressed.current = true;
          setOpen(!open);
        }}
      >
        {face}
        <Icon name={open ? "chevronDown" : "next"} className="size-3 shrink-0" />
      </button>
      {open && (
        <LazySlot resetKey={ref} label="what changed" loadingLabel="Loading what changed…" compact>
          <LazyDocCompare docRef={ref} spans={compared} onShown={keepInView} />
        </LazySlot>
      )}
    </div>
  );
}
