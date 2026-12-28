import { useQueryClient } from "@tanstack/react-query";
import { useEffect, useMemo, useState, useSyncExternalStore } from "react";

import type { DocContentResponse } from "@pier/shared/protocol";

import { namersOf } from "../docs/docName.ts";
import type { SaverDeps } from "../docs/docSaver.ts";
import { createNewDoc, type NewDoc } from "../docs/newDoc.ts";
import { pages, SEEN, take } from "../docs/pageLocks.ts";
import { newDocKey, parseNewDocPlace, type NewDocPlace } from "../docs/newDocDrafts.ts";
import { openFromDocs, type DocVisit } from "../docs/visits.ts";
import { randomKey } from "../messages/sendAttempt.ts";
import { hashForDoc, NEW_DOC_HASH } from "../routes.ts";
import { queryPrefix } from "../sync/queryRefresh.ts";
import { dropMount, keepMount, newDocMount } from "./docMounts.ts";
import { useDoc, useSession } from "./session.ts";
import { finishingOf, tellNotRenamed } from "./useDocSaver.ts";

const EVERYONE: NewDocPlace = { home: null, folder: null };

/** Opens an empty page for a Doc in this place. Nothing is made before there are words in it. */
export function openNewDoc(session: object, visit: DocVisit, place: NewDocPlace): void {
  openFromDocs(session, visit, NEW_DOC_HASH, { newDoc: { ...place, id: randomKey() } });
}

/** Until the page has given its own (`useDocSaver.ts`). */
const NONE: SaverDeps = {
  submit: () => Promise.reject(new Error("The Doc is not made yet.")),
  read: () => Promise.reject(new Error("The Doc is not made yet.")),
  comments: () => Promise.resolve([]),
  canSend: () => false,
  byHand: () => false,
  onStored: () => undefined,
  onEnd: () => undefined,
};

/**
 * `NewDocDeps.first`: the turn is taken for as long as this page is there. Without locks, whichever window wrote into the
 * draft last has it.
 */
const first = async (turn: string, holds: () => boolean): Promise<boolean> =>
  (await take(`pier-new-doc ${turn}`)) ?? new Promise((tell) => void setTimeout(() => tell(holds()), SEEN));

/** The Doc begun on this page, also once it is made; undefined on the page of any other. */
export function useNewDoc(isNew: boolean): NewDoc | undefined {
  const { api, docDrafts, newDocDrafts, refreshAfterMutation } = useSession();
  const queries = useQueryClient();
  const [begun] = useState(() => {
    if (!isNew) return undefined;
    const [mount, page] = [newDocMount(), { here: true }];
    // Opened from a notice or by its address, no place is chosen yet. The page says who will see it.
    const place = parseNewDocPlace((history.state as { readonly newDoc?: unknown } | null)?.newDoc) ?? EVERYONE;
    const doc: NewDoc = createNewDoc(newDocDrafts, docDrafts, () => newDocKey(randomKey()), place, NONE, {
      first,
      pages,
      create: (body) => api.createDoc(body).then((made) => made.doc),
      rename: (ref, title) => api.updateDoc(ref, { title }).then(() => void refreshAfterMutation(queryPrefix("docs"))),
      called: (ref) => api.doc(ref).then(({ doc: { title } }) => title),
      onNameLost: tellNotRenamed,
      onMade(info, content) {
        queries.setQueryData<DocContentResponse>(["docs", "one", info.ref], { doc: info, content, blocks: [], has_discussion: false });
        void refreshAfterMutation(queryPrefix("docs"));
        namersOf(newDocDrafts).set(info.ref, doc.namer);
        if (page.here) {
          keepMount(info.ref, mount);
          const { newDoc: _, ...state } = (history.state ?? {}) as Record<string, unknown>;
          history.replaceState(state, "", hashForDoc(info.ref));
          window.dispatchEvent(new PopStateEvent("popstate"));
          return;
        }
        const finishing = finishingOf(docDrafts);
        if (finishing.delete(doc.key())) finishing.set(info.ref, doc);
      },
    });
    return { doc, page };
  });
  const doc = begun?.doc;
  const ref = useSyncExternalStore(doc?.subscribe ?? never, () => doc?.ref());
  const place = useSyncExternalStore(doc?.subscribe ?? never, () => doc?.place());
  useEffect(() => {
    if (place === undefined || ref !== undefined || location.hash !== NEW_DOC_HASH) return;
    // An empty page that is loaded again is still for those the writer chose.
    const state = history.state as { readonly newDoc?: object } | null;
    history.replaceState({ ...state, newDoc: { ...state?.newDoc, ...place } }, "");
  }, [place, ref]);
  useEffect(() => {
    if (begun === undefined) return;
    begun.page.here = true;
    return () => {
      begun.page.here = false;
      const made = begun.doc.ref();
      if (made !== undefined) dropMount(made);
    };
  }, [begun]);
  return doc;
}

const never = () => () => undefined;

/** The Doc of the page: from the server, or while it is not made yet, an empty one in the place it will have. */
export function useDocHere(ref: string, fresh: NewDoc | undefined): Pick<ReturnType<typeof useDoc>, "data" | "error" | "isFetchedAfterMount" | "isStale" | "isFetching" | "refetch"> {
  const { me } = useSession();
  const { data, error, isFetchedAfterMount, isStale, isFetching, refetch } = useDoc(ref, ref !== "");
  const place = useSyncExternalStore(fresh?.subscribe ?? never, () => fresh?.place());
  const toBe = useMemo((): DocContentResponse | undefined => {
    if (place === undefined) return undefined;
    const now = new Date().toISOString();
    return {
      doc: { id: "", ref: "", title: "New Doc", status: "working", folder: place.folder, version: 1, settled_version: null, open_comments: 0, created_by: me.handle, home: place.home ?? null, conversation_id: "", created_at: now, updated_at: now },
      content: "",
      blocks: [],
      has_discussion: false,
    };
  }, [place, me.handle]);
  return { data: ref === "" ? toBe : data, error, isFetchedAfterMount, isStale, isFetching, refetch };
}
