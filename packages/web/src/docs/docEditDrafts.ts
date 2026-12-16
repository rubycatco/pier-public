/**
 * Session-scoped unsaved Doc body drafts per Doc reference, paired with the
 * `baseVersion` the editor started from so resuming after others publish newer
 * versions runs through the existing three-way merge and conflict choices rather
 * than overwriting their blocks. Persisted per `actor.id` in `localStorage` and
 * cleared alongside message and Task drafts on sign-out, session expiry, or
 * account switches.
 */

import type { DraftStorage, DraftStoreOptions } from "../messages/drafts.ts";
import { clearPersistedDocDrafts, createDocDraftStore, defaultBrowserStorage, type DocDraftStore } from "./docDraftStore.ts";

export interface DocEditDraft {
  readonly baseVersion: number;
  readonly content: string;
}

interface PersistedDocEditDraft {
  readonly base_version: number;
  readonly content: string;
}

export const DOC_EDIT_DRAFT_STORAGE_PREFIX = "pier.docEditDrafts.";
export const docEditDraftStorageKey = (actorId: string): string => `${DOC_EDIT_DRAFT_STORAGE_PREFIX}${actorId}`;

export function clearPersistedDocEditDrafts(
  actorId: string,
  storage: DraftStorage | undefined = defaultBrowserStorage(),
): void {
  if (actorId === "") return;
  clearPersistedDocDrafts(docEditDraftStorageKey(actorId), storage);
}

export const sameDocEditDraft = (left: DocEditDraft, right: DocEditDraft): boolean =>
  left.baseVersion === right.baseVersion && left.content === right.content;

const isValidVersion = (value: unknown): value is number =>
  typeof value === "number" && Number.isInteger(value) && value >= 1;

export type DocEditDraftStore = DocDraftStore<DocEditDraft>;

export function createDocEditDraftStore(options: DraftStoreOptions = {}): DocEditDraftStore {
  return createDocDraftStore<DocEditDraft>(
    DOC_EDIT_DRAFT_STORAGE_PREFIX,
    {
      parse(value) {
        const entry = value as Partial<PersistedDocEditDraft>;
        if (!isValidVersion(entry.base_version) || typeof entry.content !== "string") return undefined;
        return { baseVersion: entry.base_version, content: entry.content };
      },
      serialize: (draft): PersistedDocEditDraft => ({ base_version: draft.baseVersion, content: draft.content }),
      same: sameDocEditDraft,
      invalid: (draft) => !isValidVersion(draft.baseVersion),
    },
    options,
  );
}
