import { describe, expect, it } from "vitest";

import { clearDraftsOf } from "../draftStorage.ts";
import type { DraftStorage } from "../messages/drafts.ts";
import { SESSION_KEY } from "../session.ts";
import {
  createDocEditDraftStore,
  docEditDraftStorageKey,
} from "./docEditDrafts.ts";

function createMemoryStorage(): DraftStorage & { readonly raw: Map<string, string> } {
  const map = new Map<string, string>();
  return {
    raw: map,
    getItem: (key) => map.get(key) ?? null,
    setItem: (key, value) => {
      map.set(key, value);
    },
    removeItem: (key) => {
      map.delete(key);
    },
  };
}

const draft = (content: string) => ({ baseVersion: 3, content });

describe("Doc edit draft store", () => {
  it("stores { baseVersion, content } per case-insensitive Doc ref, including an intentionally emptied Doc", () => {
    const storage = createMemoryStorage();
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
    const storage = createMemoryStorage();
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

    // Matching { baseVersion, content } removes the entry and cleans up the empty storage key.
    store.clear("D-12", draftB);
    expect(store.get("D-12")).toBeUndefined();
    expect(storage.getItem(docEditDraftStorageKey("actor-1"))).toBeNull();
  });

  it("preserves concurrent edits across two tabs editing different Docs or the same Doc without StorageEvent", () => {
    const storage = createMemoryStorage();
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
    const storage = createMemoryStorage();
    storage.setItem(SESSION_KEY, "sk-alice");
    const alice = createDocEditDraftStore({ actorId: "actor-alice", sessionKey: "sk-alice", storage });
    alice.set("D-7", { baseVersion: 2, content: "Alice private draft" });

    // Another tab signs out (`SESSION_KEY` disappears) and clears Alice's persisted drafts.
    storage.removeItem(SESSION_KEY);
    clearDraftsOf("actor-alice", storage);

    // Late keystrokes or reads in Alice's stale tab detach without writing back into storage.
    alice.set("D-7", { baseVersion: 2, content: "Late keystroke after sign-out" });
    expect(alice.get("D-7")).toBeUndefined();
    expect(storage.getItem(docEditDraftStorageKey("actor-alice"))).toBeNull();

    // Signing in as Bob never sees Alice's draft, and `dispose({ clearPersisted: false })` preserves Bob's draft across transient remounts.
    storage.setItem(SESSION_KEY, "sk-bob");
    const bob = createDocEditDraftStore({ actorId: "actor-bob", sessionKey: "sk-bob", storage });
    expect(bob.get("D-7")).toBeUndefined();
    bob.set("D-7", { baseVersion: 4, content: "Bob draft" });

    bob.dispose({ clearPersisted: false });
    const bobRemounted = createDocEditDraftStore({ actorId: "actor-bob", sessionKey: "sk-bob", storage });
    expect(bobRemounted.get("D-7")).toEqual({ baseVersion: 4, content: "Bob draft" });

    bobRemounted.dispose({ clearPersisted: true });
    expect(storage.getItem(docEditDraftStorageKey("actor-bob"))).toBeNull();
  });

  it("ignores malformed storage entries and falls back to memory when setItem throws quota errors", () => {
    const storage = createMemoryStorage();
    storage.setItem(SESSION_KEY, "sk-1");
    storage.setItem(
      docEditDraftStorageKey("actor-1"),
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
    const quotaStorage: DraftStorage = {
      getItem: (key) => storage.getItem(key),
      setItem: (key, value) => {
        if (writesBlocked) throw new Error("QuotaExceededError");
        storage.setItem(key, value);
      },
      removeItem: (key) => {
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
    const storage = createMemoryStorage();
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
    const storage = createMemoryStorage();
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
});
