import { useQueryClient } from "@tanstack/react-query";
import { useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from "react";

import type { DocContentResponse } from "@pier/shared/protocol";
import { reportFailure, toasts } from "@pier/design/kit";

import type { DocEditDraftStore } from "../docs/docEditDrafts.ts";
import { createDocSaver, startFrom, type DocSaver, type SaverDeps, type SaverView } from "../docs/docSaver.ts";
import { DOCS_HASH, hashForDoc, navigateHash, NEW_DOC_HASH } from "../routes.ts";
import type { NewDoc } from "../docs/newDoc.ts";
import { queryPrefix } from "../sync/queryRefresh.ts";
import { messageOf, useChannels, useSession } from "./session.ts";

/** Those whose page is gone while their last words are on the way. Coming back finds them. */
const finishing = new WeakMap<DocEditDraftStore, Map<string, DocSaver>>();
/** The notice of a new Doc that was not made while its words are kept: `New Doc` offers them, and then it can go. */
export const NOT_MADE = "doc-not-made";
const notRenamed = (ref: string): string => `doc-not-renamed ${ref}`;

/** For a writer who has left the Doc. Its page offers the name again, and says why it was not taken. */
export function tellNotRenamed(ref: string, name: string, problem: string): void {
  toasts.add({ id: notRenamed(ref), title: `${ref} was not renamed to “${name}”`, description: problem, type: "error", priority: "high" });
}

/** The notice of edits that were not saved while they are kept: the page of the Doc offers them, and then it can go. */
const notSaved = (ref: string): string => `doc-not-saved ${ref}`;
const untellNotSaved = (ref: string): void => toasts.close(notSaved(ref));

/** It would lie over the offer. */
export const untellNotRenamed = (ref: string): void => toasts.close(notRenamed(ref));
const onEnds = new Set<() => void>();
let ends = 0;
/** How many of them have ended: the page is drawn again with each. */
export const useEnded = (): number => useSyncExternalStore((listener) => {
  onEnds.add(listener);
  return () => onEnds.delete(listener);
}, () => ends);

export function finishingOf(drafts: DocEditDraftStore): Map<string, DocSaver> {
  const known = finishing.get(drafts);
  if (known !== undefined) return known;
  const all = new Map<string, DocSaver>();
  finishing.set(drafts, all);
  // For as long as the browser's page: there is one of these for each sign-in on it.
  window.addEventListener("online", () => { for (const saver of all.values()) saver.again(); });
  return all;
}

/** Where the words of a Doc that was not made are offered. */
function openEmptyPage(): void {
  // One with words in it is left for the list first: another at the same address would not be opened.
  if (location.hash === NEW_DOC_HASH) navigateHash(DOCS_HASH);
  setTimeout(navigateHash, 0, NEW_DOC_HASH);
}

export function copyWords(text: string): void {
  if (!navigator.clipboard?.writeText) return reportFailure("Could not copy", "Clipboard access is unavailable.");
  void navigator.clipboard.writeText(text).then(
    () => toasts.add({ title: "Copied the text", timeout: 2000 }),
    (error: unknown) => reportFailure("Could not copy", messageOf(error)),
  );
}

export interface DocSaving {
  readonly saver: DocSaver | undefined;
  readonly view: SaverView | undefined;
  /**
   * Goes on with the words that are on their way, with the draft, or with the Doc as it is. `reopen`: what the writer
   * pressed said that it puts the settled Doc back to work.
   */
  begin(reopen?: boolean): DocSaver;
}

/**
 * What saves this Doc while it is written in and after (`docSaver.ts`), as the page sees it. `fresh`: it is begun on this
 * page, and has no reference before it is made.
 */
export function useDocSaver(docRef: string, stored: DocContentResponse | undefined, fresh?: NewDoc): DocSaving {
  const { api, canSend, docDrafts, newDocDrafts, refreshAfterMutation } = useSession();
  const queries = useQueryClient();
  const [saver, setSaver] = useState<DocSaver | undefined>(() => fresh ?? finishingOf(docDrafts).get(docRef));
  const refNow = (): string => fresh?.ref() ?? docRef;
  /** Under which it is found while it finishes. */
  const slot = (): string => refNow() || fresh!.key();
  const view = useSyncExternalStore(saver?.subscribe ?? never, () => saver?.view());
  const online = useRef(canSend);
  online.current = canSend;
  const guides = useGuideOf(docRef);
  const guide = useRef(false);
  if (guides !== undefined) guide.current = guides.length > 0;

  const depsOf = (here: boolean): SaverDeps => ({
    submit: (body) => api.submitDoc(refNow(), body),
    read: () => api.doc(refNow()).then(({ doc, content }) => ({ version: doc.version, content })),
    comments: () => api.docComments(refNow(), { peek: true }).then(({ comments }) => comments),
    canSend: () => (here ? online.current : navigator.onLine),
    byHand: () => guide.current,
    onStored(version) {
      queries.setQueryData<number>(["savedDocVersion", refNow()], (previous) => Math.max(previous ?? 0, version));
      void refreshAfterMutation(queryPrefix("docs"));
    },
    onEnd(problem, text, kept) {
      if (here) return setSaver((now) => (now === saver ? undefined : now));
      finishingOf(docDrafts).delete(slot());
      ends += 1;
      for (const listener of onEnds) listener();
      if (problem === undefined) return;
      const ref = refNow();
      const named = ref !== "";
      toasts.add({
        ...(kept && { id: named ? notSaved(ref) : NOT_MADE }),
        title: named ? `Your last edits to ${ref} weren't saved` : problem.kind === "unmade" ? "Your new Doc may not have been made" : "Your new Doc wasn't made",
        description: kept
          ? named ? "They are kept in this browser. Open the Doc to go on." : "Your words are kept in this browser. Press New Doc to go on with them."
          : `${problem.kind === "taken" ? "Your draft changed elsewhere" : `This browser cannot keep ${named ? "them" : "your words"}`}. Copy them before you dismiss this.`,
        type: "error",
        priority: "high",
        timeout: 0,
        actionProps: kept ? { children: named ? `Open ${ref}` : "New Doc", onClick: () => (named ? navigateHash(hashForDoc(ref)) : openEmptyPage()) } : { children: "Copy this text", onClick: () => copyWords(text) },
      });
    },
  });

  useLayoutEffect(() => {
    if (saver === undefined) return;
    finishingOf(docDrafts).delete(slot());
    saver.setDeps(depsOf(true));
    return () => {
      finishingOf(docDrafts).set(slot(), saver);
      saver.setDeps(depsOf(false));
      saver.leave();
    };
    // The page of a Doc is mounted with its reference as its key: that changes only when a new one is made.
  }, [saver, docDrafts]);
  // Before the page is painted, so that no notice comes and goes.
  useLayoutEffect(() => {
    if (saver !== undefined && stored !== undefined) saver.seen({ version: stored.doc.version, content: stored.content });
  }, [saver, stored?.doc.version, stored?.content]);
  useEffect(() => {
    if (canSend) saver?.again();
  }, [saver, canSend]);
  const ended = useEnded();
  const read = stored !== undefined;
  useEffect(() => {
    if (read) untellNotSaved(docRef);
  }, [read, docRef, ended]);
  // Later, as the saver itself may be writing one now.
  useEffect(() => saver && docDrafts.subscribe(() => queueMicrotask(saver.check)), [saver, docDrafts]);
  useEffect(() => fresh && newDocDrafts.subscribe(() => queueMicrotask(fresh.check)), [fresh, newDocDrafts]);

  return {
    saver,
    view,
    begin(reopen) {
      if (saver?.holds()) {
        if (reopen) saver.reopen();
        return saver;
      }
      if (stored === undefined) throw new Error("The Doc is not read yet.");
      const kept = docDrafts.get(docRef);
      const start = startFrom(kept, { version: stored.doc.version, content: stored.content });
      if (kept !== undefined && start.draft === undefined) docDrafts.clear(docRef, kept);
      const next = createDocSaver(docDrafts, docRef, start, depsOf(true));
      if (reopen) next.reopen();
      setSaver(next);
      return next;
    },
  };
}

const never = () => () => undefined;

/**
 * The channels whose guide this Doc is; undefined while that is not known. A guide is read by agents as it is saved, so
 * it is saved when its writer says so, never halfway (T-2148:14).
 */
export function useGuideOf(docRef: string): readonly string[] | undefined {
  const { data, isPlaceholderData } = useChannels();
  return data === undefined || isPlaceholderData ? undefined : data.channels.filter((channel) => channel.guide?.doc === docRef).map((channel) => `#${channel.name}`);
}
