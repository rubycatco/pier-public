/**
 * The words of a Doc that was not made yet (T-2148), each under a key of its own, since two windows may begin one each.
 * They are offered at the next `New Doc`, and never made into a Doc by themselves then. A name that a Doc does not have
 * yet is kept beside them (`nameKeeper.ts`).
 */

import type { ConversationDto } from "@pier/shared/protocol";

import { createDocDraftStore, type DocDraftStore, type DocDraftStoreOptions } from "./docDraftStore.ts";

/** Named by its id, which no other channel ever gets, also when one of the same name is made in its place. */
export type NewDocHome = Pick<ConversationDto, "id" | "kind" | "name" | "target">;

/**
 * Who will see the Doc, everyone where `home` is null, and where it is kept. `home` is undefined where this browser does
 * not know any more who was chosen: that is never everyone, and the writer chooses again.
 */
export interface NewDocPlace {
  readonly home: NewDocHome | null | undefined;
  readonly folder: string | null;
}

export interface NewDocDraft extends NewDocPlace {
  readonly title: string;
  readonly content: string;
  /** When it was last written in, in ms. */
  readonly at: number;
  /** It was asked for and there was no answer: the Doc may be there. */
  readonly sent: boolean;
  /**
   * What the next request for this Doc has to be the first to take, and another one after each request. Two windows may go
   * on with one draft, and one that is busy sees only much later that the other has asked: it still has the turn that is
   * taken by then. Of a kept name, the page that typed it.
   */
  readonly turn: string;
}

export type NewDocDraftStore = DocDraftStore<NewDocDraft>;

/** A Home as a person reads it: an archived channel's target is its id, its name being free again. */
export const homeName = ({ kind, name, target }: NewDocHome): string => (kind === "dm" || name === null ? target : `#${name}`);

const NEW = "NEW";
/** In capitals, as the store has it. */
export const newDocKey = (id: string): string => `${NEW}:${id}`.toUpperCase();

export const sameHome = (left: NewDocPlace["home"], right: NewDocPlace["home"]): boolean => (left && right ? left.id === right.id : left === right);

export const samePlace = (left: NewDocPlace, right: NewDocPlace): boolean => sameHome(left.home, right.home) && left.folder === right.folder;

/** Undefined for what is no Home: that is not everyone. */
function parseHome(value: unknown): NewDocHome | null | undefined {
  if (value === null) return null;
  if (typeof value !== "object") return undefined;
  const { id, kind, name, target } = value as Partial<NewDocHome>;
  return typeof id === "string" && id !== "" && typeof kind === "string" && typeof target === "string" ? { id, kind, name: typeof name === "string" ? name : null, target } : undefined;
}

const parseFolder = (value: unknown): string | null => (typeof value === "string" && value !== "" ? value : null);

/** A place as it was put down in this browser, or undefined when it cannot be read. */
export function parseNewDocPlace(value: unknown): NewDocPlace | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  const { home: kept, folder } = value as Partial<NewDocPlace>;
  const home = parseHome(kept);
  return home === undefined ? undefined : { home, folder: parseFolder(folder) };
}

export function createNewDocDraftStore(options: DocDraftStoreOptions = {}): NewDocDraftStore {
  return createDocDraftStore<NewDocDraft>(
    { kind: "" },
    {
      parse(value) {
        const { home, folder, title, content, at, sent, turn } = value as Partial<NewDocDraft>;
        if (typeof title !== "string" || typeof content !== "string") return undefined;
        return { home: parseHome(home), folder: parseFolder(folder), title, content, at: typeof at === "number" ? at : 0, sent: sent === true, turn: typeof turn === "string" ? turn : "" };
      },
      serialize: (draft) => ({ ...draft }),
      same: (left, right) => left.title === right.title && left.content === right.content && left.at === right.at && left.sent === right.sent && left.turn === right.turn && samePlace(left, right),
      // The Doc would be made a second time from these words, or be shown to those the writer had chosen before. `true` is
      // shorter than `false`, all turns are of one length, and a Home that is not known is not there at all: it always fits.
      outdated(kept, next) {
        const home = sameHome(kept.home, next.home) ? kept.home : undefined;
        const now = { ...kept, home, sent: kept.sent || next.sent, turn: next.turn };
        return now.home === kept.home && now.sent === kept.sent && now.turn === kept.turn ? undefined : now;
      },
    },
    options,
  );
}

/** What was begun and never made, the latest first, but for `mine`. */
export function unmadeDocs(drafts: NewDocDraftStore, mine: string): readonly { readonly key: string; readonly draft: NewDocDraft }[] {
  return [...drafts.children(NEW)]
    .map(([id, draft]) => ({ key: newDocKey(id), draft }))
    .filter(({ key }) => key !== mine)
    .toSorted((left, right) => right.draft.at - left.draft.at);
}
