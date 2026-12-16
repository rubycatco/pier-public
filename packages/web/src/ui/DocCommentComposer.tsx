import { useRef, type FormEvent, type ReactNode, type RefObject } from "react";

import { MAX_DOC_COMMENT_LENGTH } from "@pier/shared/protocol";

import { isCommentSubmitChord } from "../docs/docPage.ts";
import type { DocOutline } from "../docs/toc.ts";
import { ALERT, FIELD, Icon, ICON_BUTTON_SM, PRIMARY_BUTTON } from "./bits.tsx";
import { useMentions } from "./Mentions.tsx";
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
      className={`inline-flex h-5 items-center gap-1 rounded-md border px-2 text-[11px] font-medium transition-colors ${
        asDraft
          ? "border-amber-500/60 bg-amber-50 text-amber-950 dark:border-amber-400/50 dark:bg-amber-950/60 dark:text-amber-100"
          : "border-ink-200 bg-white text-ink-600 hover:bg-ink-100 hover:text-ink-900 dark:border-ink-700 dark:bg-ink-900 dark:text-ink-300 dark:hover:bg-ink-800"
      }`}
    >
      {asDraft && <span aria-hidden="true" className="size-1.5 rounded-full bg-amber-500" />}
      <span>Draft</span>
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
      className={popup ? "flex min-h-0 flex-1 flex-col gap-2 [&>*]:shrink-0" : "flex min-h-0 flex-col gap-2 border-t border-ink-200 bg-white px-3 py-3 dark:border-ink-800 dark:bg-ink-900"}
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
            className="flex min-h-9 shrink! items-start gap-1.5 rounded-md border border-ink-200/80 bg-white px-2.5 py-1.5 text-xs text-ink-700 dark:border-ink-800 dark:bg-ink-900 dark:text-ink-300"
          >
            <p className={`${popup ? "max-h-20" : "max-h-28"} min-w-0 flex-1 self-stretch overflow-y-auto break-words whitespace-pre-wrap`}>
              {outline.text.excerpt(quote.start, quote.quote)}
            </p>
            {!popup && removeQuote("Remove quoted text")}
          </div>
        ) : (
          <div
            role={popup ? "alert" : undefined}
            className="flex min-h-0 shrink! items-start gap-1.5 overflow-y-auto rounded-md border border-amber-300/80 bg-amber-50/80 px-2.5 py-1.5 text-xs text-amber-900 dark:border-amber-500/40 dark:bg-amber-950/40 dark:text-amber-200"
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
        <span className="flex items-center gap-2">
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
