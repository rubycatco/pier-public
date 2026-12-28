/**
 * Session-scoped unsaved Doc body drafts per Doc reference, paired with the
 * `baseVersion` the editor started from so resuming after others publish newer
 * versions runs through the existing three-way merge and conflict choices rather
 * than overwriting their blocks. Persisted per `actor.id` in `localStorage` and
 * cleared alongside message and Task drafts on sign-out or
 * account switches.
 */

import { DOC_EDIT_DRAFT_STORAGE_PREFIX } from "../draftStorage.ts";
import { createDocDraftStore, type DocDraftStore, type DocDraftStoreOptions } from "./docDraftStore.ts";

/** A save that went out and is not known to be over (`docSaver.ts`). */
export interface SentText {
  readonly baseVersion: number;
  readonly content: string;
  /** When it went, in ms. */
  readonly at: number;
  /** The text of `baseVersion`, when known: without it a page opened again cannot tell whether the Doc holds this save. */
  readonly base?: string | undefined;
  /** The version it became, once the server said so: only what that holds is still to be read. */
  readonly version?: number | undefined;
  /** It got no answer, but the Doc was seen to hold every word of the draft: nothing is unsaved. */
  readonly there?: boolean | undefined;
  /** The writer took some of it back since, and has not wanted it when it comes after all. */
  readonly undone?: boolean | undefined;
}

export interface DocEditDraft {
  readonly baseVersion: number;
  readonly content: string;
  /** Written before the save goes, so that a page opened again does not take its words for unsent. */
  readonly sent?: SentText | undefined;
}

interface PersistedDocEditDraft {
  readonly base_version: number;
  readonly content: string;
  /**
   * False for words that never went. Without room for more, only that they did: `true` is the shorter, so that it always
   * fits in place of `false`.
   */
  readonly sent?: boolean | { readonly base_version: number; readonly content: string; readonly at: number; readonly base?: string | undefined; readonly version?: number | undefined; readonly there?: boolean | undefined; readonly undone?: boolean | undefined };
}

const sameSent = (left: SentText | undefined, right: SentText | undefined): boolean =>
  left === right ||
  (left !== undefined && right !== undefined &&
    left.baseVersion === right.baseVersion && left.at === right.at && left.version === right.version && left.there === right.there && left.undone === right.undone && left.content === right.content && left.base === right.base);

export const sameDocEditDraft = (left: DocEditDraft, right: DocEditDraft): boolean =>
  left.baseVersion === right.baseVersion && left.content === right.content && sameSent(left.sent, right.sent);

const isValidVersion = (value: unknown): value is number =>
  typeof value === "number" && Number.isInteger(value) && value >= 1;

/** All that is known of a save when only that it went could be written down. */
const wentOut = ({ baseVersion, content }: { readonly baseVersion: number; readonly content: string }): SentText => ({ baseVersion, content, at: 0 });

function parseSent(value: unknown): SentText | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  const { base_version: baseVersion, content, at, base, version, there, undone } = value as Partial<Exclude<PersistedDocEditDraft["sent"], boolean | undefined>>;
  if (!isValidVersion(baseVersion) || typeof content !== "string" || typeof at !== "number") return undefined;
  return { baseVersion, content, at, ...(typeof base === "string" ? { base } : {}), ...(isValidVersion(version) ? { version } : {}), ...(there === true ? { there } : {}), ...(undone === true ? { undone } : {}) };
}

export type DocEditDraftStore = DocDraftStore<DocEditDraft>;

export function createDocEditDraftStore(options: DocDraftStoreOptions = {}): DocEditDraftStore {
  return createDocDraftStore<DocEditDraft>(
    { kind: "EDIT:", before: DOC_EDIT_DRAFT_STORAGE_PREFIX },
    {
      parse(value) {
        const entry = value as Partial<PersistedDocEditDraft>;
        if (!isValidVersion(entry.base_version) || typeof entry.content !== "string") return undefined;
        const sent = entry.sent === true ? wentOut({ baseVersion: entry.base_version, content: entry.content }) : parseSent(entry.sent);
        return { baseVersion: entry.base_version, content: entry.content, ...(sent === undefined ? {} : { sent }) };
      },
      serialize: ({ baseVersion, content, sent }): PersistedDocEditDraft => ({
        base_version: baseVersion,
        content,
        sent: sent === undefined ? false
          : sameSent(sent, wentOut({ baseVersion, content })) ? true
          : { base_version: sent.baseVersion, content: sent.content, at: sent.at, base: sent.base, version: sent.version, there: sent.there, undone: sent.undone },
      }),
      // Those words would be taken for unsent, or for written after a save that is over.
      outdated: (kept, { sent }) =>
        sent !== undefined && kept.sent?.at !== sent.at && (kept.sent === undefined || kept.sent.version !== undefined)
          ? { baseVersion: kept.baseVersion, content: kept.content, sent: wentOut(kept) }
          : undefined,
      same: sameDocEditDraft,
      invalid: (draft) => !isValidVersion(draft.baseVersion),
    },
    options,
  );
}
