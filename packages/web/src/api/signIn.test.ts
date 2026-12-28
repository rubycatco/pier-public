import { afterEach, describe, expect, it, vi } from "vitest";

import { loadSessionActor, loadSessionKey, saveSessionActor, saveSessionKey } from "../session.ts";
import { endSignIn, rememberSignIn } from "./signIn.ts";

const alice = { id: "a", kind: "human", role: "owner", handle: "alice" } as const;
const bob = { ...alice, id: "b", handle: "bob" };
const drafts = ["drafts", "taskFormDrafts", "docEditDrafts", "docCommentDrafts", "newDocDrafts"];

function device() {
  const items = new Map<string, string>();
  const removed: string[] = [];
  vi.stubGlobal("localStorage", {
    get length() { return items.size; },
    key: (i: number) => [...items.keys()][i] ?? null,
    getItem: (name: string) => items.get(name) ?? null,
    setItem: (name: string, value: string) => items.set(name, value),
    removeItem: (name: string) => {
      removed.push(name);
      items.delete(name);
    },
  });
  vi.stubGlobal("fetch", vi.fn());
  const clearAppBadge = vi.fn();
  vi.stubGlobal("navigator", { clearAppBadge });
  saveSessionKey("current");
  saveSessionActor(bob);
  items.set("pier.push.installation", "current installation");
  for (const name of drafts) {
    items.set(`pier.${name}.a`, "alice's text");
    items.set(`pier.${name}.b`, "bob's text");
  }
  return { items, removed, clearAppBadge };
}

describe("Ending or verifying the page's own sign-in", () => {
  afterEach(() => void vi.unstubAllGlobals());

  it("ignores late identity checks and refusals, even when a new person signs in while the check waits for the lock", async () => {
    const { items, clearAppBadge } = device();
    const lock = Promise.withResolvers<void>();
    vi.stubGlobal("navigator", { clearAppBadge, locks: { request: (_name: string, work: () => void) => lock.promise.then(work) } });
    const checking = rememberSignIn("current", { actor: alice });
    saveSessionKey("next");
    saveSessionActor(bob);
    lock.resolve();
    expect(await checking).toBe(false);
    await endSignIn("current");
    expect(items.get("pier.drafts.a")).toBe("alice's text");
    await endSignIn("current", alice.id);
    expect(items.get("pier.drafts.a")).toBeUndefined();
    for (const name of drafts) expect(items.get(`pier.${name}.b`)).toBe("bob's text");
    expect(loadSessionActor()).toEqual(bob);
    expect(loadSessionKey()).toBe("next");
    expect(items.get("pier.push.installation")).toBe("current installation");
    expect(fetch).not.toHaveBeenCalled();
    expect(clearAppBadge).not.toHaveBeenCalled();
  });

  it("forgets the refused key and notifications without touching drafts or the cookie", async () => {
    const { items, clearAppBadge } = device();
    await endSignIn("current");
    expect(loadSessionKey()).toBeUndefined();
    expect(items.has("pier.sessionActor")).toBe(false);
    for (const name of drafts) expect(items.get(`pier.${name}.b`)).toBe("bob's text");
    expect(items.has("pier.push.installation")).toBe(false);
    expect(fetch).not.toHaveBeenCalled();
    expect(clearAppBadge).toHaveBeenCalledOnce();
  });

  it("purges other people's drafts on verification and removes the key before erasing the rest on explicit sign-out", async () => {
    const { items, removed } = device();
    // Each on its own, also of someone whose id begins like another one.
    const [bobs, others] = ["pier.newDocDrafts.b:EDIT:D-1", ["pier.newDocDrafts.a:EDIT:D-1", "pier.newDocDrafts.a:COMMENT:D-1:3", "pier.newDocDrafts.bc:NEW:1"]];
    for (const name of [bobs, ...others]) items.set(name, "text");
    await rememberSignIn("current", { actor: bob });
    expect([items.has(bobs), others.filter((name) => items.has(name))]).toEqual([true, []]);
    for (const name of drafts) {
      expect(items.get(`pier.${name}.b`)).toBe("bob's text");
      expect(items.has(`pier.${name}.a`)).toBe(false);
    }
    removed.length = 0;
    await endSignIn("current", bob.id);
    expect(removed.slice(0, 2)).toEqual(["pier.sessionKey", "pier.sessionActor"]);
    expect(items.size).toBe(0);
    expect(fetch).toHaveBeenCalledWith("/auth/logout", { method: "POST", signal: expect.any(AbortSignal), headers: { "x-pier-session-key": "current" } });
  });
});
