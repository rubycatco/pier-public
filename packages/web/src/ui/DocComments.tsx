import { useMemo, useRef, useState, type RefObject } from "react";

import type { ActorDto, DocCommentDto, MessageDto } from "@pier/shared/protocol";
import {
  AgentTag,
  ALERT,
  CHIP,
  CHIP_BUTTON,
  FIELD,
  Icon,
  ICON_BUTTON,
  LINK,
  NOTICE,
  OUTLINE_BUTTON,
  QUIET_BUTTON,
  TONE,
} from "@pier/design/bits";
import { BOTTOM_SHEET } from "@pier/design/kit";

import { commentProgress, sentTogether, type CommentProgress } from "../docs/docNews.ts";
import { draftsOf, holdsComment, isCommentSubmitChord, type QuoteCheck, type Thread } from "../docs/docPage.ts";
import { resolveCommentAnchor, type DocOutline } from "../docs/toc.ts";
import { docSelectionOffer } from "../docs/docCommentPopup.ts";
import { Markdown } from "../messages/Markdown.tsx";
import { queryPrefix } from "../sync/queryRefresh.ts";
import { formatTime } from "../time.ts";
import { DocChangeLines } from "./DocChangeLines.tsx";
import { DocCommentChange } from "./DocCommentChange.tsx";
import { DocCommentComposer } from "./DocCommentComposer.tsx";
import { commentFailure, useDocReplies, type DocCommentDraftState, type DocReplies } from "./useDocCommentDraft.ts";
import { useEscapeLayer } from "./KeyboardShortcuts.tsx";
import { useCommentMessages } from "./useDocMessages.ts";
import { useMentions } from "./Mentions.tsx";
import { ReceiptAvatars, UnwokenHint, useUnwokenMessage } from "./ReceiptAvatars.tsx";
import { messageOf, useSession } from "./session.ts";
import { Who } from "./Who.tsx";

export const DOC_COMMENTS_ID = "doc-comments";

interface DocCommentsProps {
  readonly docRef: string;
  readonly outline: DocOutline;
  readonly comments: readonly DocCommentDto[];
  /** The same comments, grouped (`threadsOf`). */
  readonly threads: readonly Thread[];
  readonly actorsByHandle: ReadonlyMap<string, ActorDto>;
  /** The comment a tapped notification is about: its thread shows even when resolved since. */
  readonly landingComment?: number | undefined;
  readonly fallbackOpenCount: number;
  readonly loading: boolean;
  readonly loadError: Error | null;
  readonly visible: boolean;
  onCollapse(): void;
  readonly commentBoxRef: RefObject<HTMLTextAreaElement | null>;
  /** Live text selected inside `.doc-prose`. */
  readonly liveQuote: QuoteCheck | undefined;
  /** The Doc's unsent new comment, shared with the popup beside a selection. */
  readonly newComment: DocCommentDraftState;
  /** While the text is saved by hand, drafts are published by saving it. */
  readonly editing: boolean;
  /** Publishes the drafts, with the words that are not saved yet. */
  onPublish(comments: readonly number[]): Promise<unknown>;
  readonly highlightedCommentNumber?: number | undefined;
  /** The comment opened from its mark in the text. */
  readonly activeCommentNumber?: number | undefined;
  /** The comments for the reader that were unread when the Doc opened, or came since. */
  readonly forMe: readonly number[];
  onJumpToQuote(start: number, end: number): void;
  onJumpToSection(slug: string): void;
}

/** A Doc's comments beside its text: its open threads, the reader's drafts, and the box for a new one. */
export function DocComments({
  docRef,
  outline,
  comments,
  threads,
  actorsByHandle,
  fallbackOpenCount,
  loading,
  loadError,
  visible,
  onCollapse,
  commentBoxRef,
  liveQuote,
  newComment,
  editing,
  onPublish,
  highlightedCommentNumber,
  activeCommentNumber,
  forMe,
  landingComment,
  onJumpToQuote,
  onJumpToSection,
}: DocCommentsProps) {
  const { me, refreshAfterMutation } = useSession();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | undefined>();
  const [resolvedChoice, setResolvedChoice] = useState<{ readonly shown: boolean; readonly at: number | undefined }>();
  const refresh = (): Promise<void> => refreshAfterMutation(queryPrefix("docs"));

  const open = threads.filter((thread) => thread.root.state === "published" && thread.root.resolved === null);
  const replies = useDocReplies(docRef);
  // Keep the same keyed card in place while someone types, even after the last open thread is resolved.
  const visibleThreads = threads.filter(({ root }) => root.state === "published" && (root.resolved === null || replies.writing(root.number)));
  const resolved = threads.filter(({ root }) => root.resolved !== null && !replies.writing(root.number));
  // Shown in the same render as the comments, so the page can scroll to it (pendingCommentScrollRef). What the reader
  // chose holds until they are brought to another comment: the foot may step to one in a thread they hid (T-2172).
  const landsInResolved = landingComment !== undefined && resolved.some((thread) => holdsComment(thread, landingComment));
  const showResolved = landsInResolved && resolvedChoice?.at !== landingComment ? true : resolvedChoice?.shown ?? false;
  // Each comment's message says who got it, and which Docs were changed for it.
  const messages = useCommentMessages(docRef, visible ? [...visibleThreads, ...(showResolved ? resolved : [])] : []);
  const progress = useMemo(
    () => new Map(threads.flatMap((thread) => {
      const own = commentProgress(thread, messages, me.id);
      return own === undefined ? [] : [[thread.root.number, own] as const];
    })),
    [threads, messages, me.id],
  );
  // Those published with one for the reader are as new to them, and named only by the message that published them all.
  const isNew = useMemo(() => {
    const published = new Set(forMe.flatMap((number) => messages.get(number)?.id ?? []));
    return (number: number) => forMe.includes(number) || published.has(messages.get(number)?.id ?? "");
  }, [forMe, messages]);
  // As in a conversation, only the reader's latest: each asks for the record of what that message led to.
  const latest = [...progress.values()].toSorted((one, other) => one.message.conv_seq - other.message.conv_seq).at(-1);
  const unwokenMessageId = useUnwokenMessage(visible && latest?.receipts.length === 0 && latest.answered.size === 0 ? latest.message : undefined);
  const draftThreads = threads.filter((thread) => thread.root.state === "draft");
  const drafts = draftsOf(comments).length;

  const act = (work: Promise<unknown>, onReplied?: () => void): void => {
    setBusy(true);
    setError(undefined);
    work
      .then(() => {
        onReplied?.();
        return refresh();
      })
      .catch((failure: unknown) => setError(onReplied === undefined ? messageOf(failure) : commentFailure(failure, refresh)))
      .finally(() => setBusy(false));
  };

  const offer = liveQuote === undefined ? undefined : docSelectionOffer(liveQuote, newComment.draft);
  const kept = newComment.draft;

  const renderThread = (thread: Thread) => (
    <ThreadView
      key={thread.root.number}
      docRef={docRef}
      thread={thread}
      messages={messages}
      progress={progress.get(thread.root.number)}
      unwokenMessageId={unwokenMessageId}
      reply={replies.forThread(thread.root.number)}
      actorsByHandle={actorsByHandle}
      outline={outline}
      busy={busy}
      editing={editing}
      highlighted={highlightedCommentNumber === thread.root.number}
      active={activeCommentNumber !== undefined && holdsComment(thread, activeCommentNumber)}
      isNew={isNew}
      onJumpToQuote={onJumpToQuote}
      onJumpToSection={onJumpToSection}
      act={act}
    />
  );

  const displayedOpenCount = loading ? fallbackOpenCount : open.length;

  return (
    <aside
      id={DOC_COMMENTS_ID}
      aria-label="Comments"
      hidden={!visible}
      className={`${visible ? "flex" : "hidden"} ${BOTTOM_SHEET} min-h-0 shrink-0 flex-col max-md:absolute max-md:inset-x-0 max-md:bottom-0 max-md:z-30 max-md:h-[67%] md:border-t md:border-hairline md:max-[72rem]:h-[42%] md:overflow-y-auto md:bg-ink-100/60 min-[72rem]:w-80 min-[72rem]:border-t-0 min-[72rem]:border-l dark:md:bg-ink-950/40`}
    >
      <div className="flex items-center justify-between gap-2 px-3 pt-2.5 pb-2">
        <h2 className="text-sm font-semibold">
          Comments <span className="ml-1 text-xs font-normal text-ink-500 tabular-nums dark:text-ink-400">{displayedOpenCount} open</span>
        </h2>
        <button
          type="button"
          aria-label="Hide comments"
          title="Hide comments"
          onClick={onCollapse}
          className={`${ICON_BUTTON} -mr-1`}
        >
          <Icon name="next" className="size-4 max-[72rem]:rotate-90" />
        </button>
      </div>
      <div data-doc-comment-list className="min-h-8 flex-1 space-y-2.5 overflow-y-auto overscroll-contain px-3 pb-3 max-md:min-h-24">
        {drafts > 0 && (
          <div className={`${NOTICE} flex items-center gap-2 px-2.5 py-1.5 text-xs`}>
            <span className="flex-1">
              {drafts} draft {drafts === 1 ? "comment" : "comments"}, seen only by you.{editing ? " Saving the text publishes them." : ""}
            </span>
            {!editing && (
              <button type="button" className={`${OUTLINE_BUTTON} px-2.5 py-1 text-xs`} disabled={busy} onClick={() => act(onPublish(draftsOf(comments).map(({ number }) => number)))}>
                Publish
              </button>
            )}
          </div>
        )}
        {[...draftThreads, ...visibleThreads].map(renderThread)}
        {loading ? (
          <p className="text-sm text-ink-500 dark:text-ink-400">Loading comments…</p>
        ) : loadError !== null ? (
          <p role="alert" className={`${ALERT} text-xs`}>
            {messageOf(loadError)}
          </p>
        ) : (
          visibleThreads.length === 0 && drafts === 0 && <p className="text-sm text-ink-500">No open comments.</p>
        )}
        {resolved.length > 0 && (
          <button type="button" className={QUIET_BUTTON} onClick={() => setResolvedChoice({ shown: !showResolved, at: landingComment })}>
            {showResolved ? "Hide" : "Show"} {resolved.length} resolved
          </button>
        )}
        {showResolved && resolved.map(renderThread)}
      </div>
      {error !== undefined && (
        <p role="alert" className={`${ALERT} mx-3 mb-2 text-xs`}>
          {error}
        </p>
      )}
      <DocCommentComposer
        docRef={docRef}
        outline={outline}
        state={newComment}
        variant="pane"
        fieldRef={commentBoxRef}
        header={
          offer?.kind === "invalid" ? (
            <span className="min-w-0 flex-1 truncate text-amber-800 dark:text-amber-300" title={offer.reason}>
              {offer.reason}
            </span>
          ) : offer !== undefined && offer.quote !== kept?.quote ? (
            <button
              type="button"
              onMouseDown={(event) => event.preventDefault()}
              onClick={() => {
                newComment.update({ quote: offer.quote });
                window.getSelection()?.removeAllRanges();
                commentBoxRef.current?.focus({ preventScroll: true });
              }}
              className={CHIP_BUTTON}
            >
              {offer.kind === "move" ? "Move comment here" : "Quote selection"}
            </button>
          ) : kept?.quote !== undefined ? (
            <span className="font-medium text-ink-700 dark:text-ink-200">Quoting selection</span>
          ) : (
            <span className="text-ink-400 dark:text-ink-500">Whole Doc · select text to quote</span>
          )
        }
      />
    </aside>
  );
}

interface ThreadViewProps {
  readonly reply: ReturnType<DocReplies["forThread"]>;
  readonly docRef: string;
  readonly thread: Thread;
  readonly messages: ReadonlyMap<number, MessageDto>;
  /** How far the reader's latest comment in it has got. */
  readonly progress: CommentProgress | undefined;
  readonly unwokenMessageId: string | undefined;
  readonly actorsByHandle: ReadonlyMap<string, ActorDto>;
  readonly outline: DocOutline;
  readonly busy: boolean;
  readonly editing: boolean;
  readonly highlighted: boolean;
  readonly active: boolean;
  isNew(number: number): boolean;
  onJumpToQuote(start: number, end: number): void;
  onJumpToSection(slug: string): void;
  act(work: Promise<unknown>, onReplied?: () => void): void;
}

function ThreadView({
  reply,
  docRef,
  thread,
  messages,
  progress,
  unwokenMessageId,
  actorsByHandle,
  outline,
  busy,
  editing,
  highlighted,
  active,
  isNew,
  onJumpToQuote,
  onJumpToSection,
  act,
}: ThreadViewProps) {
  const { api } = useSession();
  const { root, replies } = thread;
  const anchor = root.anchor;
  const isResolved = root.resolved !== null;
  const isDraftThread = root.state === "draft";
  const resolvedAnchor = useMemo(
    () => (anchor === null ? null : resolveCommentAnchor(anchor, outline)),
    [anchor, outline],
  );

  const cardSurface = isDraftThread
    ? "border-dashed border-amber-800 bg-amber-50/40 dark:border-amber-300 dark:bg-amber-950/20"
    : isResolved
      ? "border-hairline bg-ink-50/65 opacity-80 dark:bg-ink-900/55"
      : active
        ? "border-line bg-ink-100 dark:bg-ink-800"
        : "border-line bg-paper";

  return (
    <article
      id={`doc-comment-${root.number}`}
      aria-label={`Comment ${root.number}`}
      data-doc-highlighted={highlighted ? "true" : undefined}
      className={`scroll-mt-4 border p-3 ${cardSurface}`}
    >
      {anchor !== null && resolvedAnchor !== null && (
        <div className="mb-2 border-l-2 border-ink-300 px-2 py-0.5 text-xs break-words text-ink-600 dark:border-ink-600 dark:text-ink-300">
          {!editing && resolvedAnchor.kind === "quote" ? (
            <button
              type="button"
              onClick={() => onJumpToQuote(resolvedAnchor.start, resolvedAnchor.end)}
              title="Jump to quoted passage in Doc"
              className="group block w-full text-left"
            >
              {resolvedAnchor.sectionLabel !== null && (
                <span className="mb-0.5 block truncate font-medium text-ink-700 group-hover:text-ink-950 dark:text-ink-200 dark:group-hover:text-white">
                  § {resolvedAnchor.sectionLabel}
                </span>
              )}
              <span className="block max-h-40 overflow-y-auto whitespace-pre-wrap group-hover:text-ink-900 dark:group-hover:text-ink-100">
                {outline.text.excerpt(resolvedAnchor.start, anchor.quote)}
              </span>
            </button>
          ) : (
            <>
              {resolvedAnchor.sectionLabel !== null &&
                (!editing && resolvedAnchor.kind === "section" ? (
                  <button
                    type="button"
                    onClick={() => onJumpToSection(resolvedAnchor.headingSlug)}
                    title="Jump to section in Doc"
                    className={`${LINK} mb-0.5 block max-w-full cursor-pointer truncate text-left`}
                  >
                    § {resolvedAnchor.sectionLabel}
                  </button>
                ) : (
                  <span className="mb-0.5 block truncate font-medium text-ink-500 dark:text-ink-400">
                    § {resolvedAnchor.sectionLabel}
                  </span>
                ))}
              <span className="block max-h-40 overflow-y-auto whitespace-pre-wrap">
                {anchor.start === null ? anchor.quote : outline.text.excerpt(anchor.start, anchor.quote)}
              </span>
              {anchor.changed_in_version !== null && (
                <DocCommentChange docRef={docRef} number={root.number} version={anchor.changed_in_version} />
              )}
            </>
          )}
        </div>
      )}
      {[root, ...replies].map((comment) => {
        const actor = actorsByHandle.get(comment.author);
        const message = messages.get(comment.number);
        const own = progress?.number === comment.number ? progress : undefined;
        return (
          <div
            key={comment.number}
            // The thread's card carries its first comment's number; a reply carries its own, so a link to it lands there.
            id={comment.reply_to === null ? undefined : `doc-comment-${comment.number}`}
            data-comment-said
            className={comment.reply_to === null ? "" : "mt-2.5 border-t border-hairline pt-2"}
          >
            <div className="flex flex-wrap items-center gap-1.5 text-xs text-ink-500 dark:text-ink-400">
              <Who handle={comment.author} className="min-w-0 font-medium break-words text-ink-900 dark:text-ink-100" />
              {actor?.kind === "agent" && <AgentTag />}
              <time dateTime={comment.created_at}>{formatTime(comment.created_at)}</time>
              {isNew(comment.number) && <span data-new-comment={comment.number} className={`${CHIP} ${TONE.signal}`}>New</span>}
              {comment.state === "draft" && <span className={`${CHIP} ${TONE.amber}`}>draft</span>}
              {own !== undefined && own.receipts.length > 0 && (
                <ReceiptAvatars message={own.message} receipts={own.receipts} thinkingOnly={own.answered}>
                  <SentTogether message={own.message} />
                </ReceiptAvatars>
              )}
              <span className="ml-auto font-mono text-[11px] text-ink-400 tabular-nums">[{comment.number}]</span>
            </div>
            <div className="mt-1 text-sm">
              <Markdown text={comment.body} />
            </div>
            {own !== undefined && own.message.id === unwokenMessageId && <UnwokenHint />}
            {message?.doc_changes !== undefined && (
              <>
                <DocChangeLines changes={message.doc_changes} label="Docs changed for this comment" />
                <SentTogether message={message} />
              </>
            )}
          </div>
        );
      })}
      {root.state === "published" && (
        <div className="mt-2 flex flex-wrap items-center gap-1">
          {!reply.writing ? (
            <>
              <button type="button" className={`${QUIET_BUTTON} px-2 py-1 text-xs`} onClick={reply.start}>
                Reply
              </button>
              <button
                type="button"
                className={`${QUIET_BUTTON} px-2 py-1 text-xs`}
                disabled={busy}
                onClick={() => act(api.resolveComment(docRef, root.number, !isResolved))}
              >
                {isResolved ? `Reopen (resolved by @${root.resolved?.by ?? ""})` : "Resolve"}
              </button>
            </>
          ) : (
            <ReplyForm
              docRef={docRef}
              reply={reply.text}
              autoFocus={reply.autoFocus}
              setReply={reply.edit}
              busy={busy}
              label={`Reply to comment ${root.number}`}
              onCancel={reply.finish}
              onSubmit={() => act(api.comment(docRef, { body: reply.text.trim(), reply_to: root.number }), reply.finish)}
            />
          )}
        </div>
      )}
    </article>
  );
}

/** Comments published together are one message: who got it, and what was changed for it, is not each one's own. */
function SentTogether({ message }: { readonly message: MessageDto }) {
  const count = sentTogether(message);
  return count < 2 ? null : <span className="text-[11px] text-ink-500 dark:text-ink-400">{count} comments sent together</span>;
}

interface ReplyFormProps {
  readonly autoFocus: boolean;
  readonly docRef: string;
  readonly reply: string;
  setReply(reply: string): void;
  readonly busy: boolean;
  readonly label: string;
  onCancel(): void;
  onSubmit(): void;
}

function ReplyForm({ docRef, autoFocus, reply, setReply, busy, label, onCancel, onSubmit }: ReplyFormProps) {
  const box = useRef<HTMLInputElement>(null);
  const mentions = useMentions(docRef, box, reply, setReply, busy);
  useEscapeLayer(!busy && reply === "", onCancel, "overlay");

  return (
    <form
      className="relative flex w-full items-center gap-1"
      onSubmit={(event) => {
        event.preventDefault();
        if (reply.trim() !== "") onSubmit();
      }}
    >
      {mentions.list}
      <input
        {...mentions.fieldProps}
        ref={box}
        aria-label={label}
        autoFocus={autoFocus}
        readOnly={busy}
        className={`${FIELD} flex-1`}
        value={reply}
        onChange={(event) => {
          setReply(event.target.value);
          mentions.onChange(event);
        }}
        onKeyDown={(event) => {
          if (mentions.onKeyDown(event)) return;
          if (isCommentSubmitChord(event, mentions.isComposingKey(event))) {
            event.preventDefault();
            if (!event.repeat && !busy && reply.trim() !== "") onSubmit();
          }
        }}
      />
      <button type="submit" className={OUTLINE_BUTTON} disabled={busy || reply.trim() === ""}>
        Send
      </button>
      <button
        type="button"
        aria-label="Cancel reply"
        title="Cancel reply"
        disabled={busy}
        onClick={onCancel}
        className={ICON_BUTTON}
      >
        <Icon name="close" className="size-3.5" />
      </button>
    </form>
  );
}
