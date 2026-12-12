import {
  useCallback,
  useLayoutEffect,
  useMemo,
  useRef,
  useSyncExternalStore,
  type ClipboardEvent,
  type DragEvent,
  type KeyboardEvent,
} from "react";

import { MAX_ATTACHMENT_BYTES } from "@pier/shared/protocol";

import { ApiError } from "../api/client.ts";
import { enterKeyAction } from "../keyboard.ts";
import { EMPTY_DRAFT } from "../messages/drafts.ts";
import { archivedMentionNotice, channelMentionNotice, mentionedHandles } from "../messages/mention.ts";
import { randomKey } from "../messages/sendAttempt.ts";
import { computeComposerMaxHeightPx } from "../pwa/viewport.ts";
import { AttachButton } from "./Attachments.tsx";
import { ALERT, formatTime, OUTLINE_BUTTON, PRIMARY_BUTTON, QUIET_BUTTON } from "./bits.tsx";
import { reportFailure, toasts } from "./kit.tsx";
import { useMentions } from "./Mentions.tsx";
import { messageOf, useActors, useActorsIn, useChannels, useCoarsePointer, useKeyboardViewport, useSession } from "./session.ts";

export interface ComposerProps {
  readonly placeholder: string;
  /** Accessible name for the input when `placeholder` gives conversational guidance (e.g. `Message #dev`). */
  readonly ariaLabel?: string | undefined;
  /** The conversation files attached here are uploaded to. */
  readonly target: string;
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
  placeholder,
  ariaLabel,
  target,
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
  const { text, sending, uploading, problem } = useSyncExternalStore(subscribe, getSnapshot);
  const subscribeLegacy = useCallback(
    (notify: () => void) => (legacyKey === undefined ? noopSubscribe() : drafts.subscribe(legacyKey, notify)),
    [drafts, legacyKey],
  );
  const getLegacySnapshot = useCallback(
    () => (legacyKey === undefined ? EMPTY_DRAFT : drafts.get(legacyKey)),
    [drafts, legacyKey],
  );
  const legacyDraft = useSyncExternalStore(subscribeLegacy, getLegacySnapshot);
  const busyUploading = uploading > 0;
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

  /** Uploads the files and puts their Markdown where the cursor is, on lines of its own. */
  // A send clears the box once it is stored; a link an upload put there meanwhile would go with it, unsent.
  // So the two never overlap: no attaching while a message is sending, no sending while a file is uploading.
  const attach = async (picked: File[]): Promise<void> => {
    if (picked.length === 0 || !canSend) return;
    const tooLarge = picked.find((file) => file.size > MAX_ATTACHMENT_BYTES);
    if (tooLarge !== undefined) {
      drafts.setProblem(key, `${tooLarge.name} is larger than ${MAX_ATTACHMENT_BYTES / 1024 / 1024} MB.`);
      return;
    }
    const attachKey = key;
    if (!drafts.beginUpload(attachKey, draftLabel)) return;
    try {
      const lines: string[] = [];
      for (const file of picked) lines.push((await api.attach(target, file)).attachment.markdown);
      const area = box.current;
      const at = area !== null && attachKey === key ? area.selectionStart : undefined;
      drafts.endUpload(attachKey, { markdown: lines.join("\n"), at });
      if (attachKey === key) area?.focus({ preventScroll: true });
    } catch (error) {
      if (error instanceof ApiError && error.status === 0) reportNetworkFailure();
      drafts.endUpload(attachKey, { problem: `Not attached: ${messageOf(error)}` });
    }
  };
  const onPaste = (event: ClipboardEvent<HTMLTextAreaElement>): void => {
    const pasted = [...event.clipboardData.files];
    if (pasted.length === 0) return;
    event.preventDefault();
    void attach(pasted);
  };
  const onDrop = (event: DragEvent<HTMLTextAreaElement>): void => {
    const dropped = [...event.dataTransfer.files];
    if (dropped.length === 0) return;
    event.preventDefault();
    void attach(dropped);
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
      drafts.failSend(sentKey, attempt, `Not sent: ${messageOf(error)} Your text is still here; send it again.`);
    }
    if (sentKey === key) box.current?.focus({ preventScroll: true });
  };

  const onKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>): void => {
    // Input-method composition takes precedence before mention candidate keys and Enter submission.
    if (mentions.isComposingKey(event)) return;
    if (mentions.onKeyDown(event)) return;
    const canSubmit = canSend && text.trim() !== "" && !sending && !busyUploading;
    const action = enterKeyAction(event.nativeEvent, { coarsePointer, canSubmit });
    if (action === "passthrough") return;
    event.preventDefault();
    if (action === "submit") void send();
  };

  return (
    <div className="group px-2.5 pt-0 pb-1.5 sm:px-4 sm:pt-1 sm:pb-2">
      {problem !== undefined && (
        <p role="alert" className={`${ALERT} mb-2`}>
          {problem}
        </p>
      )}
      {legacyKey !== undefined && legacyDraft.text !== "" && (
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
                onClick={() => copyDraftText(legacyDraft.text)}
              >
                Copy
              </button>
              <button
                type="button"
                className={`${QUIET_BUTTON} px-2 py-0.5 text-xs`}
                onClick={() => drafts.write(legacyKey, "")}
              >
                Discard
              </button>
            </div>
          </div>
          <pre className="max-h-24 overflow-y-auto font-sans text-xs break-words whitespace-pre-wrap text-ink-700 dark:text-ink-300">
            {legacyDraft.text}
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
      <div className="relative">
        {mentions.list}
        <div
          data-composer-box
          className="flex items-end gap-1 rounded-xl border border-ink-200 bg-white p-1 shadow-xs transition-[border-color,box-shadow] focus-within:border-ink-400 focus-within:ring-3 focus-within:ring-ink-900/[0.06] sm:p-1.5 dark:border-ink-700 dark:bg-ink-950 dark:focus-within:border-ink-500 dark:focus-within:ring-white/[0.06]"
        >
          <AttachButton busy={busyUploading} disabled={!canSend || sending} onFiles={(picked) => void attach(picked)} />
          <textarea
            {...mentions.fieldProps}
            ref={box}
            rows={1}
            autoFocus={autoFocus && !coarsePointer}
            enterKeyHint={coarsePointer ? "enter" : "send"}
            value={text}
            readOnly={sending}
            onChange={(event) => {
              drafts.write(key, event.target.value, draftLabel);
              mentions.onChange(event);
            }}
            onKeyDown={onKeyDown}
            onPaste={onPaste}
            onDrop={onDrop}
            placeholder={placeholder}
            aria-label={ariaLabel ?? placeholder}
            className="min-h-7 min-w-0 flex-1 resize-none bg-transparent px-1.5 py-1 text-base leading-5 sm:text-sm outline-none placeholder:text-ink-400 focus-visible:outline-none dark:placeholder:text-ink-500"
          />
          <button
            type="button"
            className={`${PRIMARY_BUTTON} h-7`}
            disabled={!canSend || text.trim() === "" || sending || busyUploading}
            onMouseDown={(event) => event.preventDefault()}
            onClick={() => void send()}
          >
            {sending ? "Sending…" : busyUploading ? "Uploading…" : offline ? "Offline" : "Send"}
          </button>
        </div>
      </div>
      {/* Only while writing: the rest of the time it is noise. */}
      <p className="mt-1 hidden h-4 truncate px-1 text-[11px] text-ink-400 opacity-0 transition-opacity group-focus-within:opacity-100 sm:block dark:text-ink-500">
        {coarsePointer
          ? "Tap Send to post; Return starts a new line. Type @ to mention someone or # for a channel."
          : "Enter sends, Shift+Enter starts a new line. Type @ to mention someone or # for a channel. Markdown works; paste or drop files to attach them."}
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
}: {
  readonly draftKey: string;
  readonly legacyDraftKey?: string | undefined;
  readonly archivedAt?: string | null | undefined;
  readonly isThread?: boolean | undefined;
}) {
  const { drafts } = useSession();
  const legacyKey = legacyDraftKey !== undefined && legacyDraftKey !== draftKey ? legacyDraftKey : undefined;
  const subscribe = useCallback((notify: () => void) => drafts.subscribe(draftKey, notify), [drafts, draftKey]);
  const getSnapshot = useCallback(() => drafts.get(draftKey), [drafts, draftKey]);
  const { text } = useSyncExternalStore(subscribe, getSnapshot);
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
            <span className="font-medium text-ink-700 dark:text-ink-300">Unsent draft kept from before archiving</span>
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
                onClick={() => drafts.write(draftKey, "")}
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
      {legacyKey !== undefined && legacyDraft.text !== "" && (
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
                onClick={() => copyDraftText(legacyDraft.text)}
              >
                Copy
              </button>
              <button
                type="button"
                className={`${QUIET_BUTTON} px-2 py-0.5 text-xs`}
                onClick={() => drafts.write(legacyKey, "")}
              >
                Discard
              </button>
            </div>
          </div>
          <pre className="max-h-28 overflow-y-auto font-sans text-xs break-words whitespace-pre-wrap text-ink-700 dark:text-ink-300">
            {legacyDraft.text}
          </pre>
        </div>
      )}
      <p className="text-center">
        {isThread ? "This thread is in an archived channel." : "This channel is archived."}
        {archivedAt != null && archivedAt !== "" ? ` Archived ${formatTime(archivedAt)}.` : ""} History is read-only.
      </p>
    </div>
  );
}
