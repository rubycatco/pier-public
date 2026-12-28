import { beforeEach, describe, expect, it } from "vitest";

import { DOC_COMMENT_DRAFT_STORAGE_PREFIX, DOC_DRAFT_STORAGE_PREFIX, DOC_EDIT_DRAFT_STORAGE_PREFIX, itemsIn } from "../draftStorage.ts";
import { createDocCommentDraftStore } from "./docCommentDrafts.ts";
import type { DocDraftStore } from "./docDraftStore.ts";
import { createDocEditDraftStore } from "./docEditDrafts.ts";
import { createNewDocDraftStore, unmadeDocs } from "./newDocDrafts.ts";
import { behind, memory } from "./testing.ts";

let storage: ReturnType<typeof memory>;
beforeEach(() => {
  storage = memory();
});

/** One kind of draft: the words of a Doc, or what is to be said about it. */
function kind<T>(prefix: string, open: (disk: typeof storage) => DocDraftStore<T>, draft: (words: string) => T, entry: (words: string) => object) {
  const all = `${prefix}me`;
  return {
    draft,
    open,
    /** A page that is busy, and sees nothing of what others write from here on. */
    late: () => open(behind(storage)),
    /** What a page from before has written, which keeps all in one. */
    before: (words: Readonly<Record<string, string>>) =>
      storage.setItem(all, JSON.stringify(Object.fromEntries(Object.entries(words).map(([key, each]) => [key, entry(each)])))),
    all: () => Object.keys(JSON.parse(storage.getItem(all) ?? "{}") as object),
  };
}
const text = kind(DOC_EDIT_DRAFT_STORAGE_PREFIX, (disk) => createDocEditDraftStore({ actorId: "me", storage: disk }), (content) => ({ baseVersion: 1, content }), (content) => ({ base_version: 1, content, sent: false }));
const comment = kind(DOC_COMMENT_DRAFT_STORAGE_PREFIX, (disk) => createDocCommentDraftStore({ actorId: "me", storage: disk }), (body) => ({ quote: undefined, body, asDraft: false }), (body) => ({ body }));

describe.each([
  { what: "the words of two Docs", of: text, one: "D-1", two: "D-2" },
  { what: "comments on two Docs", of: comment, one: "D-1", two: "D-2" },
  { what: "a comment and a reply on one Doc", of: comment, one: "D-1", two: "D-1:3" },
  { what: "two replies on one Doc", of: comment, one: "D-1:3", two: "D-1:4" },
])("$what", ({ of, one, two }) => {
  // The kinds differ in what a draft is, and nothing here looks into one.
  const { draft, open, late, before, all } = of as typeof text;
  const now = (key: string) => open(storage).get(key);

  it("are both kept when two windows write at the same moment", () => {
    const [first, second] = [late(), late()];
    for (const words of ["A", "A, and more"]) {
      first.set(one, draft(words));
      second.set(two, draft(words));
      expect([now(one), now(two)]).toEqual([draft(words), draft(words)]);
      expect([first.holds(one, draft(words)), second.holds(two, draft(words))]).toEqual([true, true]);
    }
    first.clear(one, draft("A, and more"));
    expect([now(one), now(two)]).toEqual([undefined, draft("A, and more")]);
    second.clear(two, draft("A, and more"));
    expect(itemsIn(storage)).toEqual([]);
  });

  it("stay after an upgrade where a page from before looks for them, until they are done with", () => {
    before({ [one]: "Old", [two]: "Other" });
    const page = open(storage);
    expect([page.get(one), page.get(two)]).toEqual([draft("Old"), draft("Other")]);
    expect(page.swap(one, draft("Old"), draft("Old, and more"))).toBe(true);
    expect([now(one), now(two)]).toEqual([draft("Old, and more"), draft("Other")]);
    expect(itemsIn(storage)).toHaveLength(1);
    page.clear(one, draft("Old, and more"));
    expect([now(one), now(two), all()]).toEqual([undefined, draft("Other"), [two]]);
    // Begun anew, it is an item of its own.
    expect(page.swap(one, undefined, draft("New"))).toBe(true);
    expect([now(one), now(two), all()]).toEqual([draft("New"), draft("Other"), [two]]);
    page.clear(two, draft("Other"));
    page.clear(one, draft("New"));
    expect(itemsIn(storage)).toEqual([]);
  });

  it("show what a page from before began of its own, once nothing newer stands over it", () => {
    const page = open(storage);
    page.set(one, draft("New"));
    before({ [one]: "Something else" });
    page.set(one, draft("New, and more"));
    expect([now(one), all()]).toEqual([draft("New, and more"), [one]]);
    page.clear(one, draft("New, and more"));
    expect(now(one)).toEqual(draft("Something else"));
    // Whoever writes here now has not seen those words.
    expect(page.swap(one, undefined, draft("Newer"))).toBe(false);
  });

  it("are not taken for another person's by a page from before a name had more than the person in it", () => {
    before({ [one]: "Old" });
    open(storage).set(two, draft("New"));
    for (const name of itemsIn(storage)) if (/^pier\.(drafts|taskFormDrafts|docEditDrafts|docCommentDrafts)\./.test(name) && !name.endsWith(".me")) storage.removeItem(name);
    expect([now(one), now(two)]).toEqual([draft("Old"), draft("New")]);
  });

  it("stay as they were when there is no room, and change as soon as there is", () => {
    before({ [one]: "Old", [two]: "Other" });
    const page = open(storage);
    storage.full = true;
    page.set(one, draft("Old, and more"));
    page.clear(two, draft("Other"));
    expect([page.get(one), page.get(two)]).toEqual([draft("Old, and more"), undefined]);
    expect([page.persisted(one), page.persisted(two)]).toEqual([false, false]);
    expect([now(one), now(two)]).toEqual([draft("Old"), draft("Other")]);
    storage.full = false;
    page.set("D-9", draft("Next"));
    expect([page.persisted(one), page.persisted(two)]).toEqual([true, true]);
    expect([now(one), now(two)]).toEqual([draft("Old, and more"), undefined]);
  });
});

it("lists the replies of a Doc from either place, each once, and none that is done with", () => {
  const { draft, open, before } = comment;
  before({ "D-1": "On the Doc", "D-1:3": "Old", "D-1:4": "Older", "D-1:5": "Sent", "D-10:3": "Another Doc" });
  const page = open(storage);
  page.set("D-1:3", draft("Old, and more"));
  page.set("D-1:6", draft("New"));
  page.clear("D-1:5", draft("Sent"));
  expect(open(storage).children("d-1")).toEqual(new Map([["3", draft("Old, and more")], ["4", draft("Older")], ["6", draft("New")]]));
});

it("keeps apart what is written in a Doc, what is said about it, and what no Doc has yet", () => {
  text.open(storage).set("D-1", text.draft("Words"));
  comment.open(storage).set("D-1", comment.draft("About them"));
  expect(itemsIn(storage)).toEqual([`${DOC_DRAFT_STORAGE_PREFIX}me:EDIT:D-1`, `${DOC_DRAFT_STORAGE_PREFIX}me:COMMENT:D-1`]);
  expect([text.open(storage).get("D-1"), comment.open(storage).get("D-1")]).toEqual([text.draft("Words"), comment.draft("About them")]);
  const unmade = createNewDocDraftStore({ actorId: "me", storage });
  expect([unmade.get("EDIT:D-1"), unmadeDocs(unmade, "")]).toEqual([undefined, []]);
});

it("clears both places on signing out", () => {
  text.before({ "D-1": "Old" });
  text.open(storage).set("D-2", text.draft("New"));
  text.open(storage).dispose();
  expect(itemsIn(storage)).toEqual([]);
});
