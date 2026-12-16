/**
 * The unsent new comment of each Doc. The popup beside a selection and the
 * comments pane edit this one draft, so neither overwrites the other. It is
 * persisted per `actor.id` like the Doc edit drafts and cleared with them on
 * sign-out, session expiry and account switches. It never becomes a server-side
 * `draft` comment by itself: that happens only when the person saves it as one.
 */

import type { DraftStorage, DraftStoreOptions } from "../messages/drafts.ts";
import { clearPersistedDocDrafts, createDocDraftStore, defaultBrowserStorage, type DocDraftStore } from "./docDraftStore.ts";

export interface DocCommentDraft {
  /** The quoted source text, or `undefined` for a comment on the whole Doc. */
  readonly quote: string | undefined;
  readonly body: string;
  /** The `Draft` switch: post it as a draft comment, seen only by its author. */
  readonly asDraft: boolean;
}

interface PersistedDocCommentDraft {
  readonly quote?: string;
  readonly body: string;
  readonly as_draft?: true;
}

export const DOC_COMMENT_DRAFT_STORAGE_PREFIX = "pier.docCommentDrafts.";
export const docCommentDraftStorageKey = (actorId: string): string => `${DOC_COMMENT_DRAFT_STORAGE_PREFIX}${actorId}`;

export function clearPersistedDocCommentDrafts(
  actorId: string,
  storage: DraftStorage | undefined = defaultBrowserStorage(),
): void {
  if (actorId === "") return;
  clearPersistedDocDrafts(docCommentDraftStorageKey(actorId), storage);
}

export const EMPTY_DOC_COMMENT_DRAFT: DocCommentDraft = { quote: undefined, body: "", asDraft: false };

export const sameDocCommentDraft = (left: DocCommentDraft, right: DocCommentDraft): boolean =>
  left.quote === right.quote && left.body === right.body && left.asDraft === right.asDraft;

/** Nothing worth keeping: no quote, no text and the `Draft` switch off. */
export const isEmptyDocCommentDraft = (draft: DocCommentDraft): boolean =>
  draft.quote === undefined && draft.body === "" && !draft.asDraft;

/** Text that closing the popup must not lose. */
export const hasDocCommentText = (draft: DocCommentDraft | undefined): draft is DocCommentDraft =>
  draft !== undefined && draft.body.trim() !== "";

export type DocCommentDraftStore = DocDraftStore<DocCommentDraft>;

export function createDocCommentDraftStore(options: DraftStoreOptions = {}): DocCommentDraftStore {
  return createDocDraftStore<DocCommentDraft>(
    DOC_COMMENT_DRAFT_STORAGE_PREFIX,
    {
      parse(value) {
        const entry = value as Partial<PersistedDocCommentDraft>;
        if (typeof entry.body !== "string" || (entry.quote !== undefined && typeof entry.quote !== "string")) return undefined;
        const draft: DocCommentDraft = { quote: entry.quote, body: entry.body, asDraft: entry.as_draft === true };
        return isEmptyDocCommentDraft(draft) ? undefined : draft;
      },
      serialize: (draft): PersistedDocCommentDraft => ({
        ...(draft.quote !== undefined ? { quote: draft.quote } : {}),
        body: draft.body,
        ...(draft.asDraft ? { as_draft: true } : {}),
      }),
      same: sameDocCommentDraft,
      invalid: isEmptyDocCommentDraft,
    },
    options,
  );
}
