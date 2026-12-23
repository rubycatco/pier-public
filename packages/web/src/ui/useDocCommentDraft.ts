import { useCallback, useMemo, useState, useSyncExternalStore } from "react";

import { RequestTimeout } from "../api/client.ts";
import {
  EMPTY_DOC_COMMENT_DRAFT,
  isEmptyDocCommentDraft,
  type DocCommentDraft,
} from "../docs/docCommentDrafts.ts";
import { checkQuote, type QuoteCheck } from "../docs/docPage.ts";
import { messageOf, useSession } from "./session.ts";

/** Comments have no idempotency key. Keep the draft and look for the post before suggesting another send. */
export function commentFailure(error: unknown, refresh: () => Promise<void>): string {
  if (!(error instanceof RequestTimeout)) return messageOf(error);
  void refresh().catch(() => undefined);
  return "The request timed out. Your comment may have been posted. Check the thread before sending it again.";
}

/** The one unsent new comment of a Doc, as the popup beside a selection and the comments pane both edit and post it. */
export interface DocCommentDraftState {
  /** What is kept, or `undefined` when nothing is. */
  readonly draft: DocCommentDraft | undefined;
  /** The kept quote checked against the current text, `undefined` for a comment on the whole Doc. */
  readonly quote: QuoteCheck | undefined;
  readonly canSubmit: boolean;
  readonly busy: boolean;
  readonly error: string | undefined;
  update(change: Partial<DocCommentDraft>): void;
  /** Posts the kept draft; true once posted. Only the posted snapshot is cleared, never text written meanwhile. */
  submit(): Promise<boolean>;
  /** Drops `snapshot` if it is still what is kept. */
  discard(snapshot: DocCommentDraft): void;
}

export function useDocCommentDraft(docRef: string, content: string, refresh: () => Promise<void>): DocCommentDraftState {
  const { api, docCommentDrafts: store } = useSession();
  const revision = useSyncExternalStore(store.subscribe, store.getRevision);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();

  // `revision` stands for what the store holds: read it again when it moves.
  const draft = useMemo(() => (revision >= 0 ? store.get(docRef) : undefined), [store, docRef, revision]);
  const quote = draft?.quote === undefined ? undefined : checkQuote(draft.quote, content);
  const canSubmit = !busy && draft !== undefined && draft.body.trim() !== "" && (quote === undefined || quote.ok);

  const update = useCallback(
    (change: Partial<DocCommentDraft>) => {
      const current = store.get(docRef);
      const next = { ...(current ?? EMPTY_DOC_COMMENT_DRAFT), ...change };
      if (!isEmptyDocCommentDraft(next)) store.set(docRef, next);
      else if (current !== undefined) store.clear(docRef, current);
    },
    [store, docRef],
  );

  const submit = useCallback(async (): Promise<boolean> => {
    const snapshot = store.get(docRef);
    if (busy || snapshot === undefined || snapshot.body.trim() === "") return false;
    const check = snapshot.quote === undefined ? undefined : checkQuote(snapshot.quote, content);
    if (check !== undefined && !check.ok) return false;
    setBusy(true);
    setError(undefined);
    try {
      await api.comment(docRef, {
        body: snapshot.body.trim(),
        ...(check?.ok === true ? { quote: check.quote } : {}),
        ...(snapshot.asDraft ? { draft: true } : {}),
      });
      store.clear(docRef, snapshot);
      await refresh().catch(() => undefined);
      return true;
    } catch (failure) {
      setError(commentFailure(failure, refresh));
      return false;
    } finally {
      setBusy(false);
    }
  }, [api, busy, content, docRef, refresh, store]);

  const discard = useCallback((snapshot: DocCommentDraft) => store.clear(docRef, snapshot), [store, docRef]);

  return { draft, quote, canSubmit, busy, error, update, submit, discard };
}

/** A reply with text belongs to the Doc and thread. An open but empty editor belongs only to this visit. */
export function useDocReplies(docRef: string) {
  const { docCommentDrafts: store } = useSession();
  const revision = useSyncExternalStore(store.subscribe, store.getRevision);
  const saved = useMemo(() => (revision >= 0 ? store.children(docRef) : new Map<string, DocCommentDraft>()), [store, docRef, revision]);
  const [opened, setOpened] = useState<ReadonlySet<number>>(new Set());
  const writing = (number: number) => opened.has(number) || saved.has(String(number));
  const forThread = (number: number) => {
    const key = `${docRef}:${number}`;
    const snapshot = saved.get(String(number));
    const start = () => setOpened(current => new Set(current).add(number));
    const clear = () => {
      if (snapshot !== undefined) store.clear(key, snapshot);
    };
    return {
      writing: writing(number),
      autoFocus: opened.has(number),
      text: snapshot?.body ?? "",
      start,
      edit(text: string) {
        if (!opened.has(number)) start();
        if (text === "") clear();
        else store.set(key, { ...EMPTY_DOC_COMMENT_DRAFT, body: text });
      },
      finish() {
        clear();
        setOpened(current => {
          const next = new Set(current);
          next.delete(number);
          return next;
        });
      },
    };
  };
  return { writing, forThread };
}

export type DocReplies = ReturnType<typeof useDocReplies>;
