import { describe, expect, it } from "vitest";

import { clearDraftsOf } from "../draftStorage.ts";
import type { DraftStorage } from "../messages/drafts.ts";
import { SESSION_KEY } from "../session.ts";
import {
  createDocCommentDraftStore,
  docCommentDraftStorageKey,
  type DocCommentDraft,
} from "./docCommentDrafts.ts";
import { docSelectionOffer, placeBesideAnchor } from "./docCommentPopup.ts";
import { docEditDraftStorageKey } from "./docEditDrafts.ts";

function createMemoryStorage(): DraftStorage {
  const map = new Map<string, string>();
  return {
    getItem: (key) => map.get(key) ?? null,
    setItem: (key, value) => {
      map.set(key, value);
    },
    removeItem: (key) => {
      map.delete(key);
    },
  };
}

const draft = (body: string, quote?: string, asDraft = false): DocCommentDraft => ({ quote, body, asDraft });

describe("Unsent Doc comment store", () => {
  it("keeps one draft per Doc for the signed-in actor, apart from the Doc edit drafts, and across reloads", () => {
    const storage = createMemoryStorage();
    storage.setItem(SESSION_KEY, "sk-1");
    const store = createDocCommentDraftStore({ actorId: "actor-1", sessionKey: "sk-1", storage });

    store.set("d-12", draft("Is this the date?", "Ship on Monday."));
    store.set("D-15", draft("Whole Doc note.", undefined, true));

    expect(store.get("D-12")).toEqual(draft("Is this the date?", "Ship on Monday."));
    const reloaded = createDocCommentDraftStore({ actorId: "actor-1", sessionKey: "sk-1", storage });
    expect(reloaded.get("d-15")).toEqual(draft("Whole Doc note.", undefined, true));
    expect(JSON.parse(storage.getItem(docCommentDraftStorageKey("actor-1"))!)).toEqual({
      "D-12": { quote: "Ship on Monday.", body: "Is this the date?" },
      "D-15": { body: "Whole Doc note.", as_draft: true },
    });
    expect(storage.getItem(docEditDraftStorageKey("actor-1"))).toBeNull();
  });

  it("refuses an empty draft and clears only the snapshot that was posted or discarded", () => {
    const storage = createMemoryStorage();
    const store = createDocCommentDraftStore({ actorId: "actor-1", storage });

    store.set("D-1", draft(""));
    expect(store.get("D-1")).toBeUndefined();

    const posted = draft("First text.", "Ship on Monday.");
    store.set("D-1", posted);
    // Typed while the post was on its way: the post's success must not take it.
    store.set("D-1", draft("First text. And more.", "Ship on Monday."));
    store.clear("D-1", posted);
    expect(store.get("D-1")?.body).toBe("First text. And more.");

    store.clear("D-1", draft("First text. And more.", "Ship on Monday."));
    expect(store.get("D-1")).toBeUndefined();
  });

  it("keeps replies separate by Doc and thread and preserves text another tab changed while sending", () => {
    const storage = createMemoryStorage();
    const options = { actorId: "actor-1", storage };
    const a = createDocCommentDraftStore(options);
    const sent = draft("This looks good.");
    a.set("D-1", draft("A new comment."));
    a.set("D-1:3", sent);
    a.set("D-1:4", draft("Another thread."));
    a.set("D-10:3", draft("Another Doc."));
    const b = createDocCommentDraftStore(options);
    b.set("D-1:3", draft("One more thought."));
    a.clear("D-1:3", sent);
    expect(a.children("d-1")).toEqual(new Map([["3", draft("One more thought.")], ["4", draft("Another thread.")]]));
    expect(b.get("D-1")).toEqual(draft("A new comment."));
    expect(b.children("D-10").get("3")).toEqual(draft("Another Doc."));
  });

  it("is cleared on sign-out and never read by the next person", () => {
    const storage = createMemoryStorage();
    storage.setItem(SESSION_KEY, "sk-ada");
    const ada = createDocCommentDraftStore({ actorId: "actor-ada", sessionKey: "sk-ada", storage });
    ada.set("D-7", draft("Ada's thought."));

    storage.removeItem(SESSION_KEY);
    clearDraftsOf("actor-ada", storage);
    ada.set("D-7", draft("Late keystroke after sign-out."));
    expect(storage.getItem(docCommentDraftStorageKey("actor-ada"))).toBeNull();

    storage.setItem(SESSION_KEY, "sk-keel");
    const keel = createDocCommentDraftStore({ actorId: "actor-keel", sessionKey: "sk-keel", storage });
    expect(keel.get("D-7")).toBeUndefined();
  });

  it("ignores malformed entries", () => {
    const storage = createMemoryStorage();
    storage.setItem(docCommentDraftStorageKey("actor-1"), JSON.stringify({
      "D-1": { body: 3 },
      "D-2": { body: "", quote: 7 },
      "D-3": { body: "" },
      "D-4": { body: "Kept.", quote: "Ship." },
    }));
    const store = createDocCommentDraftStore({ actorId: "actor-1", storage });
    expect([1, 2, 3, 4].map((n) => store.get(`D-${n}`))).toEqual([undefined, undefined, undefined, draft("Kept.", "Ship.")]);
  });
});

describe("What the button beside a selection offers", () => {
  const selected = { ok: true, quote: "Ship on Monday.", start: 10 } as const;

  it("writes on the selection when nothing is kept, the kept text has no words yet, or it already quotes this passage", () => {
    expect(docSelectionOffer(selected, undefined)).toEqual({ kind: "comment", quote: "Ship on Monday." });
    expect(docSelectionOffer(selected, draft("  ", "Other passage."))).toEqual({ kind: "comment", quote: "Ship on Monday." });
    expect(docSelectionOffer(selected, draft("Half a thought", "Ship on Monday."))).toEqual({ kind: "comment", quote: "Ship on Monday." });
  });

  it("offers to move kept text that is about another passage or the whole Doc, naming where it is now", () => {
    expect(docSelectionOffer(selected, draft("Half a thought", "Other passage."))).toEqual({
      kind: "move",
      quote: "Ship on Monday.",
      from: "Other passage.",
    });
    expect(docSelectionOffer(selected, draft("About everything"))).toEqual({ kind: "move", quote: "Ship on Monday.", from: undefined });
  });

  it("passes on why a selection cannot be quoted", () => {
    expect(docSelectionOffer({ ok: false, reason: "Select more." }, draft("Half"))).toEqual({ kind: "invalid", reason: "Select more." });
  });
});

describe("Placing the popup beside the passage", () => {
  const bounds = { top: 0, left: 0, bottom: 800, right: 1000 };

  it("goes below the passage when it fits, else above, never over it", () => {
    expect(placeBesideAnchor({ top: 100, bottom: 140, left: 200, right: 500 }, bounds, 320, 200)).toEqual({ top: 148, left: 200, side: "below" });
    const low = { top: 600, bottom: 640, left: 200, right: 500 };
    const above = placeBesideAnchor(low, bounds, 320, 200);
    expect(above).toEqual({ top: 392, left: 200, side: "above" });
    expect(above.top + 200).toBeLessThanOrEqual(low.top);
  });

  it("takes the roomier side when neither fits, and stays inside the bounds even if it then covers the passage", () => {
    expect(placeBesideAnchor({ top: 300, bottom: 340, left: 900, right: 990 }, bounds, 320, 500)).toEqual({ top: 292, left: 672, side: "below" });
    expect(placeBesideAnchor({ top: 500, bottom: 540, left: -40, right: 90 }, bounds, 320, 600)).toEqual({ top: 8, left: 8, side: "above" });
  });

  it("follows a passage scrolled out of the text to the nearest edge", () => {
    expect(placeBesideAnchor({ top: -300, bottom: -260, left: 100, right: 300 }, bounds, 320, 200).top).toBe(8);
  });
});
