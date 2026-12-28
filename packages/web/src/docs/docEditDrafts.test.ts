import { describe, expect, it } from "vitest";

import { clearDraftsOf, DOC_DRAFT_STORAGE_PREFIX, DOC_EDIT_DRAFT_STORAGE_PREFIX, isOf, itemsIn } from "../draftStorage.ts";
import { SESSION_KEY } from "../session.ts";
import { createDocEditDraftStore } from "./docEditDrafts.ts";
import { memory } from "./testing.ts";

const itemsOf = (storage: ReturnType<typeof memory>, actorId: string) => itemsIn(storage).filter((name) => isOf(name, DOC_DRAFT_STORAGE_PREFIX + actorId));
const draft = (content: string) => ({ baseVersion: 3, content });

describe("Doc edit draft store", () => {
  it("keeps the save under way with the draft, and reads a broken one as none", () => {
    const storage = memory();
    storage.setItem(SESSION_KEY, "sk-1");
    const open = () => createDocEditDraftStore({ actorId: "actor-1", sessionKey: "sk-1", storage });
    const store = open();
    const sent = { baseVersion: 3, content: "Sent.", at: 1_000 };
    store.set("D-1", { baseVersion: 3, content: "Sent, and more.", sent });
    store.set("D-2", { baseVersion: 3, content: "Sent.", sent: { ...sent, version: 4, there: true } });
    expect(open().get("D-1")).toEqual({ baseVersion: 3, content: "Sent, and more.", sent });
    expect(open().get("D-2")).toEqual({ baseVersion: 3, content: "Sent.", sent: { ...sent, version: 4, there: true } });
    expect([store.persisted("D-1"), store.inUse()]).toEqual([true, true]);
    // Another save of the same words is another draft: who swaps in the first has to know of it.
    expect(store.swap("D-1", { baseVersion: 3, content: "Sent, and more." }, undefined)).toBe(false);

    const key = `${DOC_DRAFT_STORAGE_PREFIX}actor-1:EDIT:D-1`;
    storage.setItem(key, storage.getItem(key)!.replace('"at":1000', '"at":"soon"'));
    expect(open().get("D-1")).toEqual({ baseVersion: 3, content: "Sent, and more." });
    storage.setItem(SESSION_KEY, "sk-2");
    expect(store.inUse()).toBe(false);
  });

  it("stores { baseVersion, content } per case-insensitive Doc ref, including an intentionally emptied Doc", () => {
    const storage = memory();
    storage.setItem(SESSION_KEY, "sk-1");
    const store = createDocEditDraftStore({ actorId: "actor-1", sessionKey: "sk-1", storage });

    store.set("d-12", { baseVersion: 3, content: "# Draft\n\nUpdated body.\n" });
    store.set("D-15", { baseVersion: 2, content: "" });

    expect(store.get("D-12")).toEqual({ baseVersion: 3, content: "# Draft\n\nUpdated body.\n" });
    expect(store.get("d-15")).toEqual({ baseVersion: 2, content: "" });
    expect(store.get("D-99")).toBeUndefined();

    // Reloading in a fresh store instance for the same actor and session restores both drafts.
    const reloaded = createDocEditDraftStore({ actorId: "actor-1", sessionKey: "sk-1", storage });
    expect(reloaded.get("D-12")).toEqual({ baseVersion: 3, content: "# Draft\n\nUpdated body.\n" });
    expect(reloaded.get("D-15")).toEqual({ baseVersion: 2, content: "" });
  });

  it("clears a draft only when { baseVersion, content } still matches the submitted or discarded snapshot", () => {
    const storage = memory();
    storage.setItem(SESSION_KEY, "sk-1");
    const store = createDocEditDraftStore({ actorId: "actor-1", sessionKey: "sk-1", storage });

    const draftA = { baseVersion: 3, content: "First pass" };
    const draftB = { baseVersion: 3, content: "First pass, plus more written while save A was in flight" };
    store.set("D-12", draftA);

    // User re-entered D-12 and wrote B before save A's response returned.
    store.set("D-12", draftB);
    store.clear("D-12", draftA);
    expect(store.get("D-12")).toEqual(draftB);

    // Version mismatch also leaves the newer draft intact.
    store.clear("D-12", { baseVersion: 4, content: draftB.content });
    expect(store.get("D-12")).toEqual(draftB);

    // Matching { baseVersion, content } removes the entry, and nothing is left of it.
    store.clear("D-12", draftB);
    expect(store.get("D-12")).toBeUndefined();
    expect(itemsOf(storage, "actor-1")).toEqual([]);
  });

  it("preserves concurrent edits across two tabs editing different Docs or the same Doc without StorageEvent", () => {
    const storage = memory();
    storage.setItem(SESSION_KEY, "sk-1");
    const tabOne = createDocEditDraftStore({ actorId: "actor-1", sessionKey: "sk-1", storage });
    const tabTwo = createDocEditDraftStore({ actorId: "actor-1", sessionKey: "sk-1", storage });

    tabOne.set("D-1", { baseVersion: 1, content: "Tab one on D-1" });
    tabTwo.set("D-2", { baseVersion: 5, content: "Tab two on D-2" });

    expect(tabOne.get("D-1")).toEqual({ baseVersion: 1, content: "Tab one on D-1" });
    expect(tabOne.get("D-2")).toEqual({ baseVersion: 5, content: "Tab two on D-2" });
    expect(tabTwo.get("D-1")).toEqual({ baseVersion: 1, content: "Tab one on D-1" });
    expect(tabTwo.get("D-2")).toEqual({ baseVersion: 5, content: "Tab two on D-2" });

    // Tab two advances D-1 while tab one still holds its earlier snapshot; tab one finishing save/discard of A keeps B.
    tabTwo.set("D-1", { baseVersion: 1, content: "Tab two newer D-1" });
    tabOne.clear("D-1", { baseVersion: 1, content: "Tab one on D-1" });
    expect(tabTwo.get("D-1")).toEqual({ baseVersion: 1, content: "Tab two newer D-1" });
    expect(tabOne.get("D-2")).toEqual({ baseVersion: 5, content: "Tab two on D-2" });
  });

  it("isolates drafts per actor.id, detaches when SESSION_KEY changes externally, and clears on sign-out", () => {
    const storage = memory();
    storage.setItem(SESSION_KEY, "sk-alice");
    const alice = createDocEditDraftStore({ actorId: "actor-alice", sessionKey: "sk-alice", storage });
    alice.set("D-7", { baseVersion: 2, content: "Alice private draft" });

    // Another tab signs out (`SESSION_KEY` disappears) and clears Alice's persisted drafts.
    storage.removeItem(SESSION_KEY);
    clearDraftsOf("actor-alice", storage);

    // Late keystrokes or reads in Alice's stale tab detach without writing back into storage.
    alice.set("D-7", { baseVersion: 2, content: "Late keystroke after sign-out" });
    expect(alice.get("D-7")).toBeUndefined();
    expect(itemsOf(storage, "actor-alice")).toEqual([]);

    // Signing in as Bob never sees Alice's draft, and `dispose({ clearPersisted: false })` preserves Bob's draft across transient remounts.
    storage.setItem(SESSION_KEY, "sk-bob");
    const bob = createDocEditDraftStore({ actorId: "actor-bob", sessionKey: "sk-bob", storage });
    expect(bob.get("D-7")).toBeUndefined();
    bob.set("D-7", { baseVersion: 4, content: "Bob draft" });

    bob.dispose({ clearPersisted: false });
    const bobRemounted = createDocEditDraftStore({ actorId: "actor-bob", sessionKey: "sk-bob", storage });
    expect(bobRemounted.get("D-7")).toEqual({ baseVersion: 4, content: "Bob draft" });

    bobRemounted.dispose({ clearPersisted: true });
    expect(itemsOf(storage, "actor-bob")).toEqual([]);
  });

  it("ignores malformed storage entries and falls back to memory when setItem throws quota errors", () => {
    const storage = memory();
    storage.setItem(SESSION_KEY, "sk-1");
    storage.setItem(
      `${DOC_EDIT_DRAFT_STORAGE_PREFIX}actor-1`,
      JSON.stringify({
        "D-1": { base_version: 0, content: "invalid zero version" },
        "D-2": { base_version: 2, content: 123 },
        "D-3": { base_version: 3, content: "valid" },
      }),
    );

    const store = createDocEditDraftStore({ actorId: "actor-1", sessionKey: "sk-1", storage });
    expect(store.get("D-1")).toBeUndefined();
    expect(store.get("D-2")).toBeUndefined();
    expect(store.get("D-3")).toEqual({ baseVersion: 3, content: "valid" });
    store.set("D-4", { baseVersion: 1, content: "also persisted before writes fail" });

    let writesBlocked = true;
    const quotaStorage = {
      ...storage,
      length: 0,
      setItem: (key: string, value: string) => {
        if (writesBlocked) throw new Error("QuotaExceededError");
        storage.setItem(key, value);
      },
      removeItem: (key: string) => {
        if (writesBlocked) throw new Error("QuotaExceededError");
        storage.removeItem(key);
      },
    };
    const fallbackStore = createDocEditDraftStore({ actorId: "actor-1", sessionKey: "sk-1", storage: quotaStorage });
    fallbackStore.set("D-8", { baseVersion: 1, content: "Kept in memory for SPA navigation" });
    expect(fallbackStore.get("D-8")).toEqual({ baseVersion: 1, content: "Kept in memory for SPA navigation" });
    fallbackStore.clear("D-8", { baseVersion: 1, content: "Kept in memory for SPA navigation" });
    expect(fallbackStore.get("D-8")).toBeUndefined();

    // Clearing an already-persisted draft while another persisted draft remains masks it via an in-memory tombstone
    // even when `setItem` throws, and flushes cleanly once storage writes succeed again.
    fallbackStore.clear("D-3", { baseVersion: 3, content: "valid" });
    expect(fallbackStore.get("D-3")).toBeUndefined();
    expect(fallbackStore.get("D-4")).toEqual({ baseVersion: 1, content: "also persisted before writes fail" });

    writesBlocked = false;
    fallbackStore.set("D-4", { baseVersion: 1, content: "flushed after quota clears" });
    const afterRecovery = createDocEditDraftStore({ actorId: "actor-1", sessionKey: "sk-1", storage });
    expect(afterRecovery.get("D-3")).toBeUndefined();
    expect(afterRecovery.get("D-4")).toEqual({ baseVersion: 1, content: "flushed after quota clears" });
  });

  it("notifies subscribers when drafts change or clear, skipping identical writes and stopping on dispose", () => {
    const storage = memory();
    storage.setItem(SESSION_KEY, "sk-1");
    const store = createDocEditDraftStore({ actorId: "actor-1", sessionKey: "sk-1", storage });

    let events = 0;
    const unsubscribe = store.subscribe(() => {
      events += 1;
    });
    expect(store.getRevision()).toBe(0);

    store.set("D-1", { baseVersion: 1, content: "Draft v1" });
    expect([events, store.getRevision()]).toEqual([1, 1]);

    // Identical draft write does not notify again.
    store.set("D-1", { baseVersion: 1, content: "Draft v1" });
    expect([events, store.getRevision()]).toEqual([1, 1]);

    store.clear("D-1", { baseVersion: 1, content: "Draft v1" });
    expect([events, store.getRevision()]).toEqual([2, 2]);

    unsubscribe();
    store.set("D-2", { baseVersion: 1, content: "After unsubscribe" });
    expect([events, store.getRevision()]).toEqual([2, 3]);

    let postDisposeEvents = 0;
    store.subscribe(() => {
      postDisposeEvents += 1;
    });
    store.dispose();
    expect(postDisposeEvents).toBe(1);
    store.set("D-2", { baseVersion: 1, content: "Ignored after dispose" });
    expect(postDisposeEvents).toBe(1);
  });

  it("swaps a draft only for the one the writer last held, whichever tab wrote it", () => {
    const storage = memory();
    storage.setItem(SESSION_KEY, "sk-1");
    const tab = () => createDocEditDraftStore({ actorId: "actor-1", sessionKey: "sk-1", storage });
    const [one, two] = [tab(), tab()];

    // Both started with no draft. The first to write has it, and the other is told so.
    expect(two.swap("D-12", undefined, draft("Two"))).toBe(true);
    expect(one.swap("D-12", undefined, draft("One"))).toBe(false);
    expect(one.holds("D-12", undefined)).toBe(false);
    expect(one.get("D-12")).toEqual(draft("Two"));

    // It goes on writing, and may take its text back.
    expect(two.swap("d-12", draft("Two"), draft("Two, more"))).toBe(true);
    expect(two.holds("D-12", draft("Two, more"))).toBe(true);
    expect(one.swap("D-12", draft("Two"), undefined)).toBe(false);
    expect(two.swap("D-12", draft("Two, more"), undefined)).toBe(true);
    expect(one.get("D-12")).toBeUndefined();
    // Dropped elsewhere: what was held is no longer there to go on from.
    expect(two.swap("D-12", draft("Two, more"), draft("Late"))).toBe(false);
    expect(one.swap("D-12", undefined, draft("One"))).toBe(true);

    // The same text from both is no quarrel.
    expect(two.swap("D-12", undefined, draft("One"))).toBe(true);

    // Signed out: nothing is kept, and nobody is stopped.
    storage.setItem(SESSION_KEY, "sk-2");
    expect(one.swap("D-12", draft("One"), draft("After"))).toBe(true);
    expect(one.holds("D-12", draft("Anything"))).toBe(true);
  });

  it("gives way to what another tab wrote after this one had no room, also for a draft it was to remove", () => {
    const storage = memory(new Map([[SESSION_KEY, "key"]]));
    const remove = storage.removeItem;
    // Not even that, as in some private windows.
    storage.removeItem = (key) => {
      if (storage.full) throw new Error("Full");
      remove(key);
    };
    const [one, two] = [1, 2].map(() => createDocEditDraftStore({ actorId: "me", sessionKey: "key", storage }));
    if (one === undefined || two === undefined) throw new Error("Two tabs");
    const [first, mine, theirs, other] = ["first", "mine", "theirs", "other"].map((content) => ({ baseVersion: 1, content }));
    if (first === undefined || mine === undefined || theirs === undefined || other === undefined) throw new Error("Four drafts");
    for (const next of [mine, undefined]) {
      one.set("D-1", first);
      one.set("D-2", other);
      storage.full = true;
      expect(one.swap("D-1", first, next)).toBe(true);
      expect([one.get("D-1"), one.persisted("D-1"), two.get("D-1")]).toEqual([next, false, first]);
      storage.full = false;
      // Another Doc's draft changes nothing about this one.
      two.set("D-3", other);
      expect(one.holds("D-1", next)).toBe(true);
      expect(two.swap("D-1", first, theirs)).toBe(true);
      expect(one.swap("D-1", next, first)).toBe(false);
      one.set("D-2", first);
      expect([one.get("D-1"), two.get("D-1")]).toEqual([theirs, theirs]);
      two.clear("D-1", theirs);
    }
  });
});
