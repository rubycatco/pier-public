import { skipToken, useQuery } from "@tanstack/react-query";
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type ClipboardEvent,
  type DragEvent,
  type KeyboardEvent,
} from "react";

import { ApiError } from "../api/client.ts";
import { enterKeyAction, pageFocusHold } from "../keyboard.ts";
import { canSubmitDraft, draftContent, type Upload } from "../messages/draftFiles.ts";
import { EMPTY_DRAFT } from "../messages/drafts.ts";
import { archivedMentionNotice, channelMentionNotice, mentionedHandles } from "../messages/mention.ts";
import { randomKey } from "../messages/sendAttempt.ts";
import { PREVIEW_QUERY, PREVIEW_SETTLE_MS, previewKey, recipientsLine } from "../messages/sendPreview.ts";
import type { HeldPreview } from "../messages/sendPreviewQuery.ts";
import { computeComposerMaxHeightPx } from "../pwa/viewport.ts";
import { hashForTarget } from "../routeHash.ts";
import { AttachButton } from "./Attachments.tsx";
import { ALERT, formatTime, OUTLINE_BUTTON, PRIMARY_BUTTON, QUIET_BUTTON } from "./bits.tsx";
import { DraftFiles } from "./DraftFiles.tsx";
import { reportFailure, toasts } from "./kit.tsx";
import { useMentions } from "./Mentions.tsx";
import { messageOf, useActors, useActorsIn, useChannels, useCoarsePointer, useKeyboardViewport, useSession } from "./session.ts";

export interface ComposerProps {
  readonly fullWidth?: boolean;
  /** Inside a card that gives the margins (the Board's Decisions view): no padding of its own. */
  readonly inCard?: boolean;
  readonly placeholder: string;
  readonly action?: "Reply" | "Comment";
  readonly hint?: string;
  /** Accessible name for the input when `placeholder` gives conversational guidance (e.g. `Message #dev`). */
  readonly ariaLabel?: string | undefined;
  /** The conversation files attached here are uploaded to. */
  readonly target: string;
  /** Where the message goes, when not `target`: a reply in a thread, whose files go to its channel. */
  readonly sendTarget?: string | undefined;
  /** In a direct message: the other side's handle, told before sending when it is an archived agent (T-239). */
  readonly dmWith?: string | undefined;
  /** Where an unsent draft is remembered; `target` unless the conversation is a thread that uploads to its channel. */
  readonly draftKey?: string | undefined;
  /** Human-readable display label stored alongside a UUID-keyed draft for the offline draft shell. */
  readonly draftLabel?: string | undefined;
  /** Optional legacy or offline name-based draft key (e.g. `#ops` or `#ops:5`) offered for explicit recovery. */
  readonly legacyDraftKey?: string | undefined;
  readonly autoFocus?: boolean | undefined;
  /** Rejects when the message may not have been stored: the text stays, to be sent again. */
  onSend(content: string, idempotencyKey: string): Promise<void>;
}

const noopSubscribe = (): (() => void) => () => {};

/** `value` once it has stayed the same for `ms`. */
function useSettled<T>(value: T, ms: number): T {
  const [settled, setSettled] = useState(value);
  useEffect(() => {
    const timer = setTimeout(() => setSettled(value), ms);
    return () => clearTimeout(timer);
  }, [value, ms]);
  return settled;
}

/** Whom a draft is for is asked about this: its key, and where it goes and what it says as that key was worked out. */
interface PreviewAsk {
  readonly key: string;
  readonly target: string;
  readonly content: string;
}

/**
 * The ask once the names in the draft have held still for `ms`. It keeps the text from when its key last changed, which
 * names the same handles as the key: asked again while newer names wait to settle, it asks about the draft its key is for.
 */
function useSettledAsk(target: string, content: string, ms: number): PreviewAsk | undefined {
  const key = previewKey(target, content);
  const [asked, setAsked] = useState<PreviewAsk | undefined>(key === undefined ? undefined : { key, target, content });
  if (asked?.key !== key) setAsked(key === undefined ? undefined : { key, target, content });
  return useSettled(asked, ms);
}

function copyDraftText(text: string): void {
  if (navigator.clipboard?.writeText === undefined) {
    reportFailure("Could not copy draft", "Clipboard access is not available in this browser.");
    return;
  }
  void navigator.clipboard.writeText(text).then(
    () => toasts.add({ title: "Copied unsent draft", timeout: 2500 }),
    (error: unknown) => reportFailure("Could not copy draft", messageOf(error)),
  );
}

export function Composer({
  fullWidth = false,
  inCard = false,
  placeholder,
  action: sendLabel,
  hint,
  ariaLabel,
  target,
  sendTarget,
  dmWith,
  draftKey,
  draftLabel,
  legacyDraftKey,
  autoFocus = true,
  onSend,
}: ComposerProps) {
  const { api, drafts, me, canSend, offline, reportNetworkFailure } = useSession();
  const coarsePointer = useCoarsePointer();
  const keyboardViewport = useKeyboardViewport();
  const maxHeightPx = computeComposerMaxHeightPx(keyboardViewport.keyboardOpen, keyboardViewport.visualHeightPx);
  const key = draftKey ?? target;
  const legacyKey = legacyDraftKey !== undefined && legacyDraftKey !== key ? legacyDraftKey : undefined;
  const subscribe = useCallback((notify: () => void) => drafts.subscribe(key, notify), [drafts, key]);
  const getSnapshot = useCallback(() => drafts.get(key), [drafts, key]);
  const draft = useSyncExternalStore(subscribe, getSnapshot);
  const { text, sending, files, problem } = draft;
  const canSubmit = canSend && !sending && canSubmitDraft(draft);
  const subscribeLegacy = useCallback(
    (notify: () => void) => (legacyKey === undefined ? noopSubscribe() : drafts.subscribe(legacyKey, notify)),
    [drafts, legacyKey],
  );
  const getLegacySnapshot = useCallback(
    () => (legacyKey === undefined ? EMPTY_DRAFT : drafts.get(legacyKey)),
    [drafts, legacyKey],
  );
  const legacyDraft = useSyncExternalStore(subscribeLegacy, getLegacySnapshot);
  const busyUploading = files.some((item) => item.state === "uploading");
  const box = useRef<HTMLTextAreaElement>(null);

  // As tall as its text, up to a limit (tighter while the mobile software keyboard is open so message context stays readable).
  // Runs before `useMentions` so mention listbox height measurements see the updated composer top edge.
  useLayoutEffect(() => {
    const area = box.current;
    if (area === null) return;
    if (text === "") {
      area.style.height = "";
      return;
    }
    area.style.height = "auto";
    area.style.height = `${Math.min(area.scrollHeight, maxHeightPx)}px`;
  }, [text, maxHeightPx]);

  const mentions = useMentions(target, box, text, (written) => drafts.write(key, written, draftLabel), sending);

  const channels = useChannels().data?.channels;
  const channel = useMemo(
    () => channels?.find((entry) => entry.target === target || entry.id === target),
    [channels, target],
  );
  const draftHandles = useMemo(() => (channel === undefined ? [] : mentionedHandles(text)), [channel, text]);
  const hasDraftMention = draftHandles.length > 0;
  const channelActors = useActorsIn(target, hasDraftMention);
  const allActors = useActors();
  const notice = useMemo(
    () =>
      archivedMentionNotice(channel === undefined ? mentionedHandles(text) : draftHandles, allActors.data?.actors, dmWith) ??
      (channel === undefined
        ? undefined
        : channelMentionNotice(draftHandles, {
            channelTarget: channel.target,
            channelKind: channel.kind === "private" ? "private" : "channel",
            myHandle: me.handle,
            channelActors: channelActors.data?.actors,
            allActors: allActors.data?.actors,
          })),
    [draftHandles, channel, me.handle, channelActors.data, allActors.data, dmWith, text],
  );

  // Whom the draft is for, asked once the names in it have stopped changing (messages/sendPreview.ts), and asked again
  // when something happens where it goes (timelineStore.ts). Only the answer for the draft as it is now is shown.
  // What Send submits (drafts.beginSend): the text with its files' links, trimmed.
  const previewTarget = sendTarget ?? target;
  const outgoing = draftContent(draft).trim();
  const askKey = previewKey(previewTarget, outgoing);
  const settled = useSettledAsk(previewTarget, outgoing, PREVIEW_SETTLE_MS);
  const preview = useQuery({
    queryKey: [PREVIEW_QUERY, settled?.key],
    queryFn:
      settled === undefined
        ? skipToken
        : async (): Promise<HeldPreview> => ({ key: settled.key, response: await api.previewSend(settled.target, settled.content) }),
    enabled: canSend && me.kind === "human",
    retry: false,
  });
  const recipients =
    askKey === undefined || preview.isError || preview.data?.key !== askKey ? undefined : recipientsLine(preview.data.response, { dmWith });

  const upload: Upload = async (file, options) => {
    try {
      return (await api.attach(target, file, options)).attachment;
    } catch (error) {
      if (!options.signal.aborted && error instanceof ApiError && error.status === 0) reportNetworkFailure();
      throw error;
    }
  };
  const attach = (picked: File[]): void => {
    if (!canSend || sending) return;
    for (const file of picked) void drafts.attach(key, file, upload, draftLabel);
    if (!coarsePointer) box.current?.focus({ preventScroll: true });
  };
  const onPaste = (event: ClipboardEvent<HTMLTextAreaElement>): void => {
    const pasted = [...event.clipboardData.files];
    if (pasted.length === 0) return;
    event.preventDefault();
    attach(pasted);
  };
  const onDrop = (event: DragEvent<HTMLDivElement>): void => {
    const dropped = [...event.dataTransfer.files];
    if (dropped.length === 0) return;
    event.preventDefault();
    attach(dropped);
  };

  const send = async (): Promise<void> => {
    if (!canSend) return;
    const sentKey = key;
    const attempt = drafts.beginSend(sentKey, randomKey);
    if (attempt === undefined) return;
    try {
      await onSend(attempt.content, attempt.idempotencyKey);
      drafts.finishSend(sentKey, attempt);
    } catch (error) {
      if (error instanceof ApiError && error.status === 0) reportNetworkFailure();
      drafts.failSend(sentKey, attempt, `Not sent: ${messageOf(error)} Your draft is still here. Try sending it again.`);
    }
    if (sentKey === key) box.current?.focus({ preventScroll: true });
  };

  const onKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>): void => {
    // Input-method composition takes precedence before mention candidate keys and Enter submission.
    if (mentions.isComposingKey(event)) return;
    if (mentions.onKeyDown(event)) return;
    const action = enterKeyAction(event.nativeEvent, { coarsePointer, canSubmit });
    if (action === "passthrough") return;
    event.preventDefault();
    if (action === "submit") void send();
  };

  return (
    <div className={`@container/composer group w-full ${inCard ? "" : "px-2.5 pt-0 pb-1.5 sm:px-4 sm:pt-1 sm:pb-2"} ${fullWidth || inCard ? "" : "mx-auto max-w-5xl"}`}>
      {problem !== undefined && (
        <p role="alert" className={`${ALERT} mb-2`}>
          {problem}
        </p>
      )}
      {legacyKey !== undefined && draftContent(legacyDraft) !== "" && (
        <div
          data-legacy-draft-recovery={legacyKey}
          className="mb-2 space-y-1.5 rounded-lg bg-ink-50 p-2.5 text-xs ring-1 ring-ink-200 ring-inset dark:bg-ink-900/80 dark:ring-ink-700"
        >
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="font-medium text-ink-700 dark:text-ink-200">
              Unsent draft saved under {legacyKey}
            </span>
            <div className="flex items-center gap-1.5">
              <button
                type="button"
                disabled={sending || busyUploading}
                className={`${OUTLINE_BUTTON} px-2 py-0.5 text-xs`}
                onClick={() => {
                  if (drafts.claimDraft(legacyKey, key, draftLabel)) {
                    box.current?.focus({ preventScroll: true });
                  }
                }}
              >
                Restore
              </button>
              <button
                type="button"
                className={`${OUTLINE_BUTTON} px-2 py-0.5 text-xs`}
                onClick={() => copyDraftText(draftContent(legacyDraft))}
              >
                Copy
              </button>
              <button
                type="button"
                className={`${QUIET_BUTTON} px-2 py-0.5 text-xs`}
                onClick={() => drafts.discard(legacyKey)}
              >
                Discard
              </button>
            </div>
          </div>
          <pre className="max-h-24 overflow-y-auto font-sans text-xs break-words whitespace-pre-wrap text-ink-700 dark:text-ink-300">
            {draftContent(legacyDraft)}
          </pre>
        </div>
      )}
      {notice !== undefined && (
        <p
          role="status"
          data-mention-notice={notice.tone}
          className={`mb-1.5 rounded-lg px-2.5 py-1.5 text-xs font-medium break-words ring-1 ring-inset ${
            notice.tone === "amber"
              ? "bg-amber-50 text-amber-950 ring-amber-600/25 dark:bg-amber-950/50 dark:text-amber-100 dark:ring-amber-400/25"
              : "bg-ink-50 text-ink-700 ring-ink-500/15 dark:bg-ink-900/80 dark:text-ink-300 dark:ring-ink-400/20"
          }`}
        >
          {notice.text}
        </p>
      )}
      {recipients !== undefined && (
        <p
          role="status"
          data-send-preview={recipients.tone}
          className={
            recipients.tone === "amber"
              ? "mb-1.5 rounded-lg bg-amber-50 px-2.5 py-1.5 text-xs font-medium break-words text-amber-950 ring-1 ring-amber-600/25 ring-inset dark:bg-amber-950/50 dark:text-amber-100 dark:ring-amber-400/25"
              : "mb-1 truncate px-1 text-xs text-ink-500 dark:text-ink-400"
          }
        >
          {recipients.text}
        </p>
      )}
      <div className="relative">
        {mentions.list}
        <div
          data-composer-box
          onDrop={onDrop}
          onDragOver={(event) => {
            if (event.dataTransfer.types.includes("Files")) event.preventDefault();
          }}
          className="flex flex-wrap items-end gap-1 rounded-lg border border-ink-300/80 bg-ink-50 p-1 shadow-xs transition-[background-color,border-color,box-shadow] focus-within:border-ink-400 focus-within:bg-white focus-within:ring-3 focus-within:ring-ink-900/[0.06] sm:p-1.5 dark:border-ink-600 dark:bg-ink-950 dark:focus-within:border-ink-400 dark:focus-within:bg-ink-950 dark:focus-within:ring-white/[0.08]"
        >
          {files.length > 0 && (
            <DraftFiles
              files={files}
              disabled={sending}
              canUpload={canSend}
              retry={(file, id) => void drafts.attach(key, file, upload, draftLabel, id)}
              remove={(id) => drafts.removeFile(key, id)}
            />
          )}
          <AttachButton busy={false} disabled={!canSend || sending} onFiles={attach} />
          <textarea
            {...mentions.fieldProps}
            ref={box}
            rows={1}
            autoFocus={autoFocus && !coarsePointer && pageFocusHold.mayTakeFocus(location.hash)}
            enterKeyHint={coarsePointer ? "enter" : "send"}
            value={text}
            readOnly={sending}
            onChange={(event) => {
              drafts.write(key, event.target.value, draftLabel);
              mentions.onChange(event);
            }}
            onKeyDown={onKeyDown}
            onPaste={onPaste}
            placeholder={placeholder}
            aria-label={ariaLabel ?? placeholder}
            className="min-h-7 min-w-0 flex-1 resize-none bg-transparent px-1.5 py-1 text-base leading-5 sm:text-sm outline-none placeholder:text-ink-500 focus-visible:outline-none dark:placeholder:text-ink-400"
          />
          <button
            type="button"
            className={`${PRIMARY_BUTTON} h-7 disabled:bg-ink-100 disabled:text-ink-500 disabled:opacity-100 disabled:shadow-none dark:disabled:bg-ink-800 dark:disabled:text-ink-400`}
            disabled={!canSubmit}
            onMouseDown={(event) => event.preventDefault()}
            onClick={() => void send()}
          >
            {sending ? "Sending…" : offline ? "Offline" : sendLabel ?? "Send"}
          </button>
        </div>
      </div>
      <p
        className={`mt-1 min-h-4 items-center justify-between gap-2 px-1 text-[11px] leading-4 text-ink-500 sm:flex dark:text-ink-400 ${
          sendLabel === "Comment" || (hint !== undefined && text !== "") ? "flex" : "hidden"
        }`}
      >
        {hint !== undefined && (text !== "" || sendLabel === "Comment") && <span className="truncate">{hint}</span>}
        <span className="ml-auto hidden shrink-0 opacity-0 transition-opacity group-focus-within:opacity-100 @min-[24rem]/composer:inline">
          {coarsePointer ? "Return starts a new line." : "Enter sends. Shift+Enter starts a new line."}
        </span>
      </p>
    </div>
  );
}

/** Read-only footer shown in place of `<Composer>` for archived channels and their threads, preserving any unsent draft for copy/discard. */
/**
 * In place of the box to write in, under another two's direct conversation, or a thread under one, that the owner
 * looks on at (T-235): read-only, and reading it marks nothing read.
 */
export function LookOnNotice({ between }: { readonly between: readonly [string, string] }) {
  return (
    <p
      data-look-on-notice
      className="shrink-0 border-t border-ink-200/80 bg-ink-50/75 px-3 py-2.5 text-xs text-ink-600 sm:px-4 dark:border-ink-800 dark:bg-ink-900/60 dark:text-ink-400"
    >
      Read-only: a direct conversation between @{between[0]} and @{between[1]}. You are not part of it, so you cannot
      write here, and reading it marks nothing read and notifies nobody.
    </p>
  );
}

export function ArchivedComposerNotice({
  draftKey,
  legacyDraftKey,
  archivedAt,
  isThread = false,
  directParent,
}: {
  readonly draftKey: string;
  readonly legacyDraftKey?: string | undefined;
  readonly archivedAt?: string | null | undefined;
  readonly isThread?: boolean | undefined;
  /** Set for a thread kept under a direct message (T-669), which nothing is written to: the conversation to reply in. */
  readonly directParent?: string | undefined;
}) {
  const { drafts } = useSession();
  const legacyKey = legacyDraftKey !== undefined && legacyDraftKey !== draftKey ? legacyDraftKey : undefined;
  const subscribe = useCallback((notify: () => void) => drafts.subscribe(draftKey, notify), [drafts, draftKey]);
  const getSnapshot = useCallback(() => drafts.get(draftKey), [drafts, draftKey]);
  const text = draftContent(useSyncExternalStore(subscribe, getSnapshot));
  const subscribeLegacy = useCallback(
    (notify: () => void) => (legacyKey === undefined ? noopSubscribe() : drafts.subscribe(legacyKey, notify)),
    [drafts, legacyKey],
  );
  const getLegacySnapshot = useCallback(
    () => (legacyKey === undefined ? EMPTY_DRAFT : drafts.get(legacyKey)),
    [drafts, legacyKey],
  );
  const legacyDraft = useSyncExternalStore(subscribeLegacy, getLegacySnapshot);

  return (
    <div
      data-archived-notice
      className="shrink-0 space-y-2 border-t border-ink-200/80 bg-ink-50/75 px-3 py-2.5 text-xs text-ink-600 sm:px-4 dark:border-ink-800 dark:bg-ink-900/60 dark:text-ink-400"
    >
      {text !== "" && (
        <div className="space-y-1.5 rounded-lg bg-white p-2.5 ring-1 ring-ink-200 ring-inset dark:bg-ink-950/70 dark:ring-ink-800">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="font-medium text-ink-700 dark:text-ink-300">
              {directParent === undefined ? "Unsent draft kept from before archiving" : "Unsent draft"}
            </span>
            <div className="flex items-center gap-1.5">
              <button
                type="button"
                className={`${OUTLINE_BUTTON} px-2 py-0.5 text-xs`}
                onClick={() => copyDraftText(text)}
              >
                Copy
              </button>
              <button
                type="button"
                className={`${QUIET_BUTTON} px-2 py-0.5 text-xs`}
                onClick={() => drafts.discard(draftKey)}
              >
                Discard
              </button>
            </div>
          </div>
          <pre className="max-h-28 overflow-y-auto font-sans text-xs break-words whitespace-pre-wrap text-ink-700 dark:text-ink-300">
            {text}
          </pre>
        </div>
      )}
      {legacyKey !== undefined && draftContent(legacyDraft) !== "" && (
        <div
          data-legacy-draft-recovery={legacyKey}
          className="space-y-1.5 rounded-lg bg-white p-2.5 ring-1 ring-ink-200 ring-inset dark:bg-ink-950/70 dark:ring-ink-800"
        >
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="font-medium text-ink-700 dark:text-ink-300">
              Unsent draft saved under {legacyKey}
            </span>
            <div className="flex items-center gap-1.5">
              <button
                type="button"
                className={`${OUTLINE_BUTTON} px-2 py-0.5 text-xs`}
                onClick={() => copyDraftText(draftContent(legacyDraft))}
              >
                Copy
              </button>
              <button
                type="button"
                className={`${QUIET_BUTTON} px-2 py-0.5 text-xs`}
                onClick={() => drafts.discard(legacyKey)}
              >
                Discard
              </button>
            </div>
          </div>
          <pre className="max-h-28 overflow-y-auto font-sans text-xs break-words whitespace-pre-wrap text-ink-700 dark:text-ink-300">
            {draftContent(legacyDraft)}
          </pre>
        </div>
      )}
      {directParent === undefined ? (
        <p className="text-center">
          {isThread ? "This thread is in an archived channel." : "This channel is archived."}
          {archivedAt != null && archivedAt !== "" ? ` Archived ${formatTime(archivedAt)}.` : ""} History is read-only.
        </p>
      ) : (
        <p data-direct-thread-notice className="text-center">
          Direct messages no longer have threads; this one is kept to read.{" "}
          <a href={hashForTarget(directParent)} className="font-medium text-ink-800 underline dark:text-ink-200">
            Reply in {directParent}
          </a>
        </p>
      )}
    </div>
  );
}
