import { useRef } from "react";

import { CONTENT_TITLE, NOTICE, OUTLINE_BUTTON, QUIET_BUTTON } from "@pier/design/bits";

import type { DocEditDraft } from "../docs/docEditDrafts.ts";
import type { NewDoc } from "../docs/newDoc.ts";
import { DocMastheadMeta, type DocMastheadMetaProps } from "./DocMastheadMeta.tsx";
import { DocNameLine } from "./DocRename.tsx";
import { DocTitle, NewDocPlaceLine, OfferedName, UnmadeDocs, useDocNamer } from "./DocTitle.tsx";

/** What stands above a Doc's text: an unsaved draft, the line about the Doc, and its name where the text does not open with it. */
export function DocMasthead({
  info,
  blocks,
  actorsByHandle,
  view,
  onView,
  showTitle,
  showName,
  onRename,
  unsavedDraft,
  onResumeDraft,
  onDiscardDraft,
  fresh,
  canName,
  onDown,
}: DocMastheadMetaProps & {
  /** The Doc begun on this page. */
  readonly fresh: NewDoc | undefined;
  /** The name is written where it stands. */
  readonly canName: boolean;
  /** The writer goes on from the name to the text. */
  onDown(): void;
  readonly showTitle: boolean;
  /** Where the text opens with a heading of its own, say the Doc's name above it. */
  readonly showName: boolean;
  readonly onRename: ((opener: HTMLElement) => void) | undefined;
  readonly unsavedDraft: DocEditDraft | undefined;
  onResumeDraft(): void;
  onDiscardDraft(): void;
}) {
  const resume = useRef<HTMLButtonElement>(null);
  const namer = useDocNamer(info, fresh);
  const line = <DocMastheadMeta info={info} blocks={blocks} actorsByHandle={actorsByHandle} view={view} onView={onView} unmade={info.ref === ""} />;
  return (
    <div
      data-doc-masthead
      className="mx-auto mb-4 max-w-[43rem] font-sans md:mb-5"
    >
      {unsavedDraft !== undefined && (
        <div
          data-doc-draft-banner
          className={`${NOTICE} mb-4 flex flex-wrap items-center justify-between gap-2 px-3 py-2 text-xs`}
        >
          <span className="min-w-0 flex-1">
            {unsavedDraft.baseVersion < info.version
              ? `You have an unsaved edit draft from v${unsavedDraft.baseVersion} (Doc is now at v${info.version}).`
              : "You have an unsaved edit draft on this Doc."}
          </span>
          <span className="flex shrink-0 items-center gap-1.5">
            <button ref={resume} type="button" className={OUTLINE_BUTTON} onClick={onResumeDraft}>
              Resume draft
            </button>
            <button type="button" className={QUIET_BUTTON} onClick={onDiscardDraft}>
              Discard draft
            </button>
          </span>
        </div>
      )}

      {/* The Doc begun here is one like any other once it is made. */}
      {fresh === undefined || info.ref !== "" ? <OfferedName namer={namer} docRef={info.ref} /> : <UnmadeDocs fresh={fresh} onResume={onDown} />}

      {/* Where a new Doc will be stands in the place of the line that says where it is. */}
      {fresh === undefined ? line : (
        <div className="grid">
          <div className="col-start-1 row-start-1 min-w-0">{line}</div>
          <NewDocPlaceLine fresh={fresh} />
        </div>
      )}
      {showName && !showTitle && <DocNameLine name={info.title} onRename={onRename} />}
      {/* An old draft is gone on with only when the writer says so. */}
      {showTitle && canName && <DocTitle namer={namer} fresh={fresh} onDown={unsavedDraft === undefined ? onDown : () => resume.current?.focus()} />}
      {showTitle && !canName && (
        <p
          data-doc-masthead-title
          className={`${CONTENT_TITLE} mt-3 text-balance break-words text-ink-950 dark:text-ink-50`}
        >
          {info.title}
        </p>
      )}
    </div>
  );
}
