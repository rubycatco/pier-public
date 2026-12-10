import { useId, useSyncExternalStore, type KeyboardEvent } from "react";

import { SIDE_QUESTION_LIMITS } from "@pier/shared/protocol";

import type { Api } from "../api/client.ts";
import { Markdown } from "../messages/Markdown.tsx";
import { ASK_COST_NOTE, askedView, SideQuestionStore, type AskEntry, type Asked } from "../runs/sideQuestion.ts";
import { FIELD, PRIMARY_BUTTON, QUIET_BUTTON, Working } from "./bits.tsx";
import { useCompositionTracker, useEscapeLayer } from "./KeyboardShortcuts.tsx";
import { messageOf, useSession } from "./session.ts";

/** One store for each sign-in, kept while the page is open. */
const stores = new WeakMap<Api, SideQuestionStore>();

function useStore(): SideQuestionStore {
  const { api } = useSession();
  let store = stores.get(api);
  if (store === undefined) {
    store = new SideQuestionStore(api, messageOf);
    stores.set(api, store);
  }
  return store;
}

/** The question last asked of the Run from this page, and how it stands. */
export function useAsked(runId: string): Asked | undefined {
  const store = useStore();
  return useSyncExternalStore(store.subscribe, () => store.get(runId));
}

/**
 * The button that opens the way to ask a Run's agent something. Nothing for whom may never ask; muted, with the
 * reason, when it cannot be asked now.
 */
export function AskButton({
  entry,
  handle,
  open,
  onToggle,
  controls,
  label = "Ask",
  className = "",
}: {
  readonly entry: AskEntry;
  readonly handle: string;
  readonly open: boolean;
  readonly onToggle: () => void;
  /** The `id` of the panel it opens. */
  readonly controls: string;
  readonly label?: string;
  readonly className?: string;
}) {
  if (entry.kind === "hidden") return null;
  const unavailable = entry.kind === "unavailable";
  return (
    <button
      type="button"
      className={`${QUIET_BUTTON} ${unavailable ? "text-ink-400 dark:text-ink-500" : ""} ${className}`}
      aria-expanded={open}
      aria-controls={controls}
      aria-label={`${open ? "Hide the side question to" : "Ask a side question of"} @${handle}${unavailable ? " (not now)" : ""}`}
      title={unavailable ? entry.reason : `Ask @${handle} without interrupting it`}
      onClick={onToggle}
    >
      {open ? "Hide question" : label}
    </button>
  );
}

/**
 * Asking a Run's agent one question, answered from a copy of its conversation; the cost is said before it is
 * sent. The question last asked of the Run from this page, and its answer, stay above.
 */
export function AskPanel({
  id,
  runId,
  handle,
  entry,
  hidden = false,
  onClose,
}: {
  readonly id: string;
  readonly runId: string;
  readonly handle: string;
  readonly entry: AskEntry;
  readonly hidden?: boolean | undefined;
  readonly onClose?: (() => void) | undefined;
}) {
  const asked = useAsked(runId);
  const shown = entry.kind !== "hidden" || asked !== undefined;
  useEscapeLayer(
    shown && !hidden && onClose !== undefined,
    () => {
      const trigger = document.querySelector<HTMLElement>(`[aria-controls="${CSS.escape(id)}"]`);
      trigger?.focus({ preventScroll: true });
      onClose?.();
    },
    "overlay",
  );
  if (!shown) return null;
  return (
    <div id={id} className="min-w-0 basis-full rounded-lg bg-ink-50 px-3 py-2.5 ring-1 ring-ink-200 ring-inset dark:bg-ink-900/60 dark:ring-ink-800">
      {asked !== undefined && <AskedBlock asked={asked} handle={handle} />}
      {entry.kind === "ready" ? (
        <AskForm runId={runId} handle={handle} />
      ) : entry.kind === "unavailable" ? (
        <p className={`text-xs text-ink-600 dark:text-ink-400 ${asked === undefined ? "" : "mt-2"}`}>Cannot ask now: {entry.reason}</p>
      ) : null}
    </div>
  );
}

function AskedBlock({ asked, handle }: { readonly asked: Asked; readonly handle: string }) {
  const view = askedView(asked, handle);
  return (
    <div className="mb-2.5 border-b border-ink-200 pb-2.5 dark:border-ink-800">
      <p className="text-xs text-ink-500">You asked</p>
      <p className="text-sm break-words whitespace-pre-wrap">{asked.question}</p>
      <div aria-live="polite" className="mt-2">
        {view.kind === "waiting" ? (
          <p className="flex items-center gap-2 text-xs text-ink-600 dark:text-ink-400">
            <Working label={`Waiting for @${handle}'s answer`} />
            {view.text}
          </p>
        ) : view.kind === "problem" ? (
          <p role="alert" className="text-sm text-red-700 dark:text-red-400">
            {view.text}
          </p>
        ) : (
          <>
            <p className="text-xs text-ink-500">@{handle} answered</p>
            <div className="max-h-[50vh] overflow-y-auto text-sm">
              <Markdown text={view.answer} />
            </div>
            {view.note !== undefined && <p className="mt-1 text-xs text-ink-500">{view.note}</p>}
          </>
        )}
      </div>
    </div>
  );
}

function AskForm({ runId, handle }: { readonly runId: string; readonly handle: string }) {
  const store = useStore();
  const asked = useAsked(runId);
  const question = useSyncExternalStore(store.subscribe, () => store.draft(runId));
  const composition = useCompositionTracker();
  const noteId = useId();
  const busy = asked?.state === "sending" || asked?.state === "waiting";
  const ready = !busy && question.trim() !== "";

  const send = (): void => {
    if (!ready) return;
    void store.ask(runId, question.trim());
  };
  const onKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>): void => {
    if (composition.isComposingKey(event.nativeEvent)) return;
    if (event.key === "Enter" && (event.metaKey || event.ctrlKey) && !event.shiftKey && !event.altKey) {
      event.preventDefault();
      if (!event.repeat) send();
    }
  };

  return (
    <form
      onSubmit={(event) => {
        event.preventDefault();
        send();
      }}
    >
      <p id={noteId} className="text-xs text-ink-600 dark:text-ink-400">
        @{handle} answers from a copy of its conversation, without tools. It is not interrupted and never sees the question, and nobody else sees the answer.{" "}
        <strong className="font-medium text-ink-800 dark:text-ink-200">{ASK_COST_NOTE}</strong>
      </p>
      <textarea
        rows={2}
        value={question}
        maxLength={SIDE_QUESTION_LIMITS.questionLength}
        onChange={(event) => store.writeDraft(runId, event.target.value)}
        onCompositionStart={composition.onCompositionStart}
        onCompositionEnd={composition.onCompositionEnd}
        onKeyUp={composition.onKeyUp}
        onBlur={composition.onBlur}
        onKeyDown={onKeyDown}
        placeholder="What are you doing, and why?"
        aria-label={`Question for @${handle}`}
        aria-describedby={noteId}
        className={`${FIELD} mt-2 w-full resize-y`}
      />
      <div className="mt-1.5 flex flex-wrap items-center gap-2">
        <button type="submit" className={`${PRIMARY_BUTTON} py-1 text-xs`} disabled={!ready}>
          {busy ? "Waiting for the answer…" : asked === undefined ? `Ask @${handle}` : `Ask @${handle} again`}
        </button>
        <span className="text-xs text-ink-400">One question at a time; ⌘/Ctrl+Enter sends.</span>
      </div>
    </form>
  );
}
