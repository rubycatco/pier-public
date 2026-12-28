/** The names that a Doc does not have yet, as this browser keeps them (T-2148), beside the words of Docs not made yet. */

import { randomKey } from "../messages/sendAttempt.ts";
import type { NamerDeps } from "./docName.ts";
import type { NewDocDraft, NewDocDraftStore } from "./newDocDrafts.ts";
import type { Pages } from "./pageLocks.ts";

/** The turn of a name that no page is writing any more. */
const ASIDE = "";
const entry = (name: string, turn: string): NewDocDraft => ({ home: null, folder: null, title: name, content: "", at: Date.now(), sent: false, turn });

/**
 * The names this browser has for a Doc that does not have them yet, each under a key that no other one ever gets, and
 * offered only once the page that typed it is gone. A page that is behind may still read the one before: what it then
 * takes away is that one, and not what was typed since.
 */
export function nameKeeper(drafts: NewDocDraftStore, ref: () => string, pages: Pages): Pick<NamerDeps, "keep" | "left" | "watch" | "aside" | "held"> {
  /** This page's. Those before stay for as long as there is no room for the last. */
  let mine: readonly { readonly key: string; readonly draft: NewDocDraft }[] = [];
  /** The pages that are gone, and those of which this one waits to hear it. */
  const [gone, asked] = [new Set([ASIDE]), new Set<string>()];
  const keyOf = (id: string): string => `NAME:${ref()}:${id}`;
  /** The latest first. */
  const kept = (): [string, NewDocDraft][] => [...drafts.children(`NAME:${ref()}`)].toSorted(([, one], [, other]) => other.at - one.at);
  const others = (): [string, NewDocDraft][] => kept().filter(([, { turn }]) => gone.has(turn));
  return {
    keep(...names) {
      const last = names.map((name) => mine.find(({ draft }) => draft.title === name) ?? { key: keyOf(randomKey()), draft: entry(name, pages.id()) });
      for (const { key, draft } of last) drafts.set(key, draft);
      const there = last.every(({ key }) => drafts.persisted(key));
      const before = mine.filter((each) => !last.includes(each));
      const stay = there ? [] : before.filter(({ key }) => drafts.persisted(key));
      for (const each of before) if (!stay.includes(each)) drafts.clear(each.key, each.draft);
      mine = [...last, ...stay];
      return there;
    },
    left(more) {
      for (const [, { turn }] of kept()) {
        if (gone.has(turn) || asked.has(turn)) continue;
        asked.add(turn);
        void pages.gone(turn).then(() => {
          gone.add(turn);
          more();
        });
      }
      return others().map(([, { title }]) => title);
    },
    // It would show here each letter typed on a page that only seems to be gone.
    watch: (changed) => (pages.sure() ? drafts.subscribe(changed) : () => undefined),
    aside: (name) => drafts.set(keyOf(randomKey()), entry(name, ASIDE)),
    held(name) {
      const those = others().filter(([, { title }]) => title === name);
      return () => {
        for (const [id, draft] of those) drafts.clear(keyOf(id), draft);
      };
    },
  };
}
