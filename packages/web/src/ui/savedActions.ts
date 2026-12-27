/**
 * Saving a message from its "⋯" menu, and removing a save (T-410). The map of saved message ids is read once and
 * kept in the session's query cache, read again by the page's own refresh when the page comes back to the front; a
 * save or a removal writes its answer into that map and into the pages of `#/saved`, after stopping any read of them
 * still under way, so an older answer cannot undo it.
 */

import { type InfiniteData, useQuery, useQueryClient } from "@tanstack/react-query";
import { createContext, useContext } from "react";

import type { MessageDto, SavedIdsResponse, SavedListResponse } from "@pier/shared/protocol";
import { type MenuAction, reportFailure, toasts } from "@pier/design/kit";

import { pagesWithout, SAVED_IDS_KEY, SAVED_LIST_KEY, updateSavedIds, withoutSaved, withSaved } from "../saved/saved.ts";
import { messageOf, useSession } from "./session.ts";

/** False where the reader only looks on (two others' direct conversation, T-235): nothing there can be saved. */
export const SaveAllowedContext = createContext(true);

/** The map of saved message ids, for the menus of a message list: the list reads it once for all its rows. */
export const SavedIdsContext = createContext<SavedIdsResponse | undefined>(undefined);

export function useSavedIds(): SavedIdsResponse | undefined {
  const { api } = useSession();
  const enabled = useContext(SaveAllowedContext);
  return useQuery({ queryKey: SAVED_IDS_KEY, queryFn: () => api.savedIds(), enabled }).data;
}

export function useSavedToggle() {
  const { api } = useSession();
  const queries = useQueryClient();
  const save = async (messageId: string): Promise<void> => {
    try {
      const ref = await api.saveMessage(messageId);
      void updateSavedIds(queries, ids => withSaved(ids, ref));
      void queries.invalidateQueries({ queryKey: SAVED_LIST_KEY });
      toasts.add({ title: "Saved", description: "Find it under Saved.", timeout: 2500 });
    } catch (failure) {
      reportFailure("Could not save the message", messageOf(failure));
    }
  };
  const unsave = async (savedId: string): Promise<void> => {
    try {
      await api.unsaveMessage(savedId);
      void updateSavedIds(queries, ids => withoutSaved(ids, savedId));
      await queries.cancelQueries({ queryKey: SAVED_LIST_KEY });
      queries.setQueryData<InfiniteData<SavedListResponse>>(SAVED_LIST_KEY, (pages) => pagesWithout(pages, savedId));
    } catch (failure) {
      reportFailure("Could not remove the save", messageOf(failure));
    }
  };
  return { save, unsave };
}

/**
 * "Save" or "Unsave" for a chat message's "⋯" menu; "Save thread" for one with replies, which saves its thread. Neither
 * works on a message the browser kept, until the server's own has come.
 */
export function useSaveActions(message: MessageDto): MenuAction[] {
  const allowed = useContext(SaveAllowedContext) && message.kind === "chat";
  const ids = useContext(SavedIdsContext);
  const { fromKept: disabled = false } = useSession();
  const { save, unsave } = useSavedToggle();
  if (!allowed) return [];
  const noun = (message.thread_replies ?? 0) > 0 ? " thread" : "";
  const savedId = ids?.saved[message.id];
  return [
    savedId === undefined
      ? { label: `Save${noun}`, disabled, onSelect: () => void save(message.id) }
      : { label: `Unsave${noun}`, disabled, onSelect: () => void unsave(savedId) },
  ];
}
