import { useRef, type FormEvent, type ReactNode, type RefObject } from "react";

import { MAX_DOC_COMMENT_LENGTH } from "@pier/shared/protocol";
import { ALERT, FIELD, Icon, ICON_BUTTON_SM, OUTLINE_BUTTON, PRESSED_BUTTON, PRIMARY_BUTTON, INSET, NOTICE } from "@pier/design/bits";

import { commentReaches } from "../docs/commentReach.ts";
import { isCommentSubmitChord } from "../docs/docPage.ts";
import type { DocOutline } from "../docs/toc.ts";
import { notifiesLine } from "../messages/sendPreview.ts";
import { useMentions } from "./Mentions.tsx";
import { useActorsIn, useDoc, useSession } from "./session.ts";
import type { DocCommentDraftState } from "./useDocCommentDraft.ts";

interface DocCommentComposerProps {
  readonly docRef: string;
  readonly outline: DocOutline;
  readonly state: DocCommentDraftState;
  /** The pane's composer, or the popup beside the passage. */
  readonly variant: "pane" | "popup";
  readonly fieldRef?: RefObject<HTMLTextAreaElement | null> | undefined;
  /** Left of the `Draft` switch in the pane; above the quote in the popup. */
  readonly header?: ReactNode;
  /** Called once the comment is posted. */
  onPosted?(): void;
}

/** The new comment of a Doc: its quote, text, `Draft` switch and button, the same in the comments pane and the popup. */
export function DocCommentComposer({ docRef, outline, state, variant, fieldRef, header, onPosted }: DocCommentComposerProps) {
  const ownRef = useRef<HTMLTextAreaElement>(null);
  const field = fieldRef ?? ownRef;
  const { draft, quote, busy, error, canSubmit } = state;
  const body = draft?.body ?? "";
  const asDraft = draft?.asDraft ?? false;
  const setBody = (text: string): void => state.update({ body: text });
  const mentions = useMentions(docRef, field, body, setBody, busy);
  const popup = variant === "popup";

  // Said before it is posted, as in a conversation, of the text as it is sent: trimmed, a first line is no longer code. A draft notifies nobody until the review, and a lost quote is not posted.
  const { me } = useSession();
  const blocks = useDoc(docRef, false).data?.blocks;
  const actors = useActorsIn(docRef, draft !== undefined && !asDraft).data?.actors;
  const recipients = (() => {
    if (blocks === undefined || actors === undefined || draft === undefined || asDraft || quote?.ok === false) return undefined;
    const quoted = quote === undefined ? undefined : { start: quote.start, end: quote.start + quote.quote.length };
    const handles = commentReaches({ quoted, body: body.trim() }, blocks, actors, me.id);
    return handles.length === 0 && body.trim() === "" ? undefined : notifiesLine(handles);
  })();

  const submit = (): void => {
    if (!canSubmit) return;
    void state.submit().then((posted) => {
      if (posted) onPosted?.();
    });
  };

  const onSubmit = (event: FormEvent): void => {
    event.preventDefault();
    submit();
  };

  const draftSwitch = (
    <button
      type="button"
      aria-pressed={asDraft}
      onClick={() => state.update({ asDraft: !asDraft })}
      className={asDraft ? PRESSED_BUTTON : OUTLINE_BUTTON}
    >
      Draft
    </button>
  );

  const removeQuote = (label: string) => (
    <button
      type="button"
      aria-label={label}
      title={label}
      onClick={() => state.update({ quote: undefined })}
      className={`${ICON_BUTTON_SM} -my-0.5 -mr-1`}
    >
      <Icon name="close" className="size-3.5" />
    </button>
  );

  return (
    <form
      onSubmit={onSubmit}
      // In the popup only the quote and the field give way when the screen is short, so ✕ and the button stay reachable.
      className={popup ? "flex min-h-0 flex-1 flex-col gap-2 [&>*]:shrink-0" : "flex min-h-0 flex-col gap-2 border-t border-hairline bg-paper px-3 py-3 dark:md:bg-ink-900"}
    >
      {popup ? (
        header
      ) : (
        <div className="flex flex-wrap items-center gap-1.5 text-xs">
          {header}
          <span className="ml-auto">{draftSwitch}</span>
        </div>
      )}

      {quote !== undefined &&
        (quote.ok ? (
          <div
            data-doc-attached-quote
            className={`${INSET} flex min-h-9 shrink! items-start gap-1.5 px-2.5 py-1.5 text-xs text-ink-700 dark:text-ink-300`}
          >
            <p className={`${popup ? "max-h-20" : "max-h-28"} min-w-0 flex-1 self-stretch overflow-y-auto break-words whitespace-pre-wrap`}>
              {outline.text.excerpt(quote.start, quote.quote)}
            </p>
            {!popup && removeQuote("Remove quoted text")}
          </div>
        ) : (
          <div
            role={popup ? "alert" : undefined}
            className={`${NOTICE} flex min-h-0 shrink! items-start gap-1.5 overflow-y-auto px-2.5 py-1.5 text-xs`}
          >
            <p className="min-w-0 flex-1 break-words">{quote.reason}</p>
            {removeQuote("Remove quoted text")}
          </div>
        ))}

      <div className={popup ? "relative flex min-h-11 shrink! flex-col" : "relative"}>
        {mentions.list}
        <textarea
          {...mentions.fieldProps}
          ref={field}
          aria-label="New comment"
          placeholder={draft?.quote !== undefined ? "Comment on the quoted text…" : "Comment on the whole Doc…"}
          rows={popup ? 3 : 2}
          maxLength={MAX_DOC_COMMENT_LENGTH}
          className={`${FIELD} w-full ${popup ? "min-h-11 shrink resize-none" : "resize-y"}`}
          value={body}
          // Clearing it once posted must not take what was typed meanwhile.
          readOnly={busy}
          onChange={(event) => {
            setBody(event.target.value);
            mentions.onChange(event);
          }}
          onKeyDown={(event) => {
            if (mentions.onKeyDown(event)) return;
            if (isCommentSubmitChord(event, mentions.isComposingKey(event))) {
              event.preventDefault();
              if (!event.repeat) submit();
            }
          }}
        />
      </div>
      {error !== undefined && (
        <p role="alert" className={`${ALERT} text-xs`}>
          {error}
        </p>
      )}
      <div className="flex items-center justify-between gap-2">
        {popup ? draftSwitch : (
          <button type="submit" className={PRIMARY_BUTTON} disabled={!canSubmit}>
            {asDraft ? "Save draft" : "Comment"}
          </button>
        )}
        {/* In the row of the button, two lines at most: on a phone with the keyboard up there is no height for a row of its own. */}
        <span
          role="status"
          title={recipients?.text}
          data-comment-reach={recipients?.tone}
          className={`line-clamp-2 min-w-0 flex-1 text-xs leading-4 break-words ${
            recipients?.tone === "amber" ? "text-amber-800 dark:text-amber-300" : "text-ink-500 dark:text-ink-400"
          }`}
        >
          {recipients?.text}
        </span>
        <span className="flex shrink-0 items-center gap-2">
          <span aria-hidden="true" className="font-mono text-[11px] text-ink-400 max-sm:hidden dark:text-ink-500">
            ⌘↵
          </span>
          {popup && (
            <button type="submit" className={PRIMARY_BUTTON} disabled={!canSubmit}>
              {asDraft ? "Save draft" : "Comment"}
            </button>
          )}
        </span>
      </div>
    </form>
  );
}
