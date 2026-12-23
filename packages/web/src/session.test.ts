import { describe, expect, it } from "vitest";

import {
  clearSessionKey,
  loadSessionActor,
  loadSessionKey,
  saveSessionActor,
  saveSessionKey,
  type TokenStorage,
} from "./session.ts";

function createMemoryStorage(): TokenStorage {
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

describe("session key and bound offline actor hint", () => {
  const alice = {
    id: "actor-alice",
    handle: "alice",
    kind: "human",
    role: "owner",
  } as const;

  it("keeps the known expiry only for this sign-in, including after a profile update", () => {
    const storage = createMemoryStorage();
    saveSessionKey("first", storage);
    const ends = "2027-01-04T00:00:00.000Z";
    saveSessionActor(alice, storage, ends);
    saveSessionActor({ ...alice, handle: "ada" }, storage);
    expect(loadSessionActor(storage)?.expiresAt).toBe(ends);
    saveSessionKey("second", storage);
    saveSessionActor(alice, storage);
    expect(loadSessionActor(storage)?.expiresAt).toBeUndefined();
  });

  it("refuses to persist an actor hint without an active session key", () => {
    const storage = createMemoryStorage();
    saveSessionActor(alice, storage);
    expect(loadSessionActor(storage)).toBeUndefined();
  });

  it("returns the actor hint only while bound to the matching session key and clears it on sign-out or session rotation", () => {
    const storage = createMemoryStorage();
    saveSessionKey("sk-1", storage);
    saveSessionActor(alice, storage);

    expect(loadSessionKey(storage)).toBe("sk-1");
    expect(loadSessionActor(storage)).toEqual(alice);

    // Rotating to a different session key invalidates the prior session's actor hint immediately.
    saveSessionKey("sk-2", storage);
    expect(loadSessionActor(storage)).toBeUndefined();

    saveSessionActor(alice, storage);
    expect(loadSessionActor(storage)).toEqual(alice);

    clearSessionKey(storage);
    expect(loadSessionKey(storage)).toBeUndefined();
    expect(loadSessionActor(storage)).toBeUndefined();
  });
});
