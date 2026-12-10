import { describe, expect, it } from "vitest";

import { SESSION_KEY } from "../session.ts";
import { createDraftStore, draftStorageKey, EMPTY_DRAFT, type DraftStorage } from "./drafts.ts";

function createMemoryStorage(): DraftStorage & { readonly map: Map<string, string> } {
  const map = new Map<string, string>();
  return {
    map,
    getItem: (key) => map.get(key) ?? null,
    setItem: (key, value) => {
      map.set(key, value);
    },
    removeItem: (key) => {
      map.delete(key);
    },
  };
}

describe("drafts in conversation message boxes", () => {
  it("keep a channel's draft separate from each thread's", () => {
    const store = createDraftStore();
    store.write("#dev", "channel note");
    store.write("#dev:12", "reply under 12");
    store.write("#dev:15", "reply under 15");

    expect(store.get("#dev").text).toBe("channel note");
    expect(store.get("#dev:12").text).toBe("reply under 12");
    expect(store.get("#dev:15").text).toBe("reply under 15");
    expect(store.get("#dev:99")).toBe(EMPTY_DRAFT);
  });

  it("drop a draft once its send finishes, and ignore late completions after sign-out", () => {
    const store = createDraftStore();
    store.write("#dev", "channel note");
    store.write("#dev:12", "reply");
    const attempt = store.beginSend("#dev:12", () => "k1");
    expect(attempt).toEqual({ content: "reply", idempotencyKey: "k1" });
    expect(store.get("#dev:12").sending).toBe(true);

    store.finishSend("#dev:12", attempt!);
    expect(store.get("#dev:12")).toBe(EMPTY_DRAFT);
    expect(store.get("#dev").text).toBe("channel note");

    expect(store.beginUpload("#dev")).toBe(true);
    store.dispose();
    // An upload that finishes after sign-out cannot write into the disposed store.
    store.endUpload("#dev", { markdown: "![secret](/api/attachments/1/secret.png)" });
    expect(store.get("#dev")).toBe(EMPTY_DRAFT);
  });

  it("preserve a failed send's idempotency key across switching threads, and issue a new key only when edited", () => {
    const store = createDraftStore();
    store.write("#dev:12", "first reply");
    const first = store.beginSend("#dev:12", () => "k1")!;
    store.failSend("#dev:12", first, "Not sent: connection lost.");

    expect(store.get("#dev:12")).toEqual({
      text: "first reply",
      sending: false,
      uploading: 0,
      problem: "Not sent: connection lost.",
      attempt: { content: "first reply", idempotencyKey: "k1" },
    });
    const retry = store.beginSend("#dev:12", () => "k2")!;
    expect(retry.idempotencyKey).toBe("k1");
    store.failSend("#dev:12", retry, "Not sent: connection lost.");

    store.write("#dev:12", "updated reply");
    const edited = store.beginSend("#dev:12", () => "k3")!;
    expect(edited).toEqual({ content: "updated reply", idempotencyKey: "k3" });
  });

  it("never wipe a newer draft when an earlier in-flight send finishes, and block sending during an upload", () => {
    const store = createDraftStore();
    store.write("#dev:12", "old reply");
    const inFlight = store.beginSend("#dev:12", () => "k1")!;

    store.write("#dev:12", "newer reply");
    store.finishSend("#dev:12", inFlight);
    expect(store.get("#dev:12")).toEqual({
      text: "newer reply",
      sending: false,
      uploading: 0,
      problem: undefined,
      attempt: undefined,
    });

    // While an upload is in flight, sending is held back even across remounts until the upload settles.
    expect(store.beginUpload("#dev:12")).toBe(true);
    expect(store.beginSend("#dev:12", () => "k2")).toBeUndefined();
    store.endUpload("#dev:12", { markdown: "[log.txt](/api/attachments/2/log.txt)" });
    expect(store.get("#dev:12").text).toBe("newer reply\n[log.txt](/api/attachments/2/log.txt)\n");
    expect(store.beginSend("#dev:12", () => "k2")?.idempotencyKey).toBe("k2");
  });

  it("persists drafts and in-flight idempotency keys per actor.id across process kill, isolates actors, and clears on sign-out", () => {
    const storage = createMemoryStorage();
    storage.setItem(SESSION_KEY, "sk-alice");

    const firstSession = createDraftStore({ actorId: "actor-alice", sessionKey: "sk-alice", storage });
    firstSession.write("#dev", "half-written reply");
    firstSession.write("T-53", "ship it");
    // Simulate process kill right after POST left the phone, before the server's 201 response arrived.
    const interrupted = firstSession.beginSend("T-53", () => "idem-key-1")!;
    expect(interrupted.idempotencyKey).toBe("idem-key-1");

    // Another actor on the same browser storage never sees Alice's drafts.
    storage.setItem(SESSION_KEY, "sk-bob");
    const bobSession = createDraftStore({ actorId: "actor-bob", sessionKey: "sk-bob", storage });
    expect(bobSession.get("#dev")).toBe(EMPTY_DRAFT);
    expect(bobSession.get("T-53")).toBe(EMPTY_DRAFT);

    // Reopen as Alice after process eviction: both the unsent draft and the interrupted send's idempotency key survive.
    storage.setItem(SESSION_KEY, "sk-alice");
    const reopened = createDraftStore({ actorId: "actor-alice", sessionKey: "sk-alice", storage });
    expect(reopened.get("#dev").text).toBe("half-written reply");
    expect(reopened.get("T-53")).toEqual({
      text: "ship it",
      sending: false,
      uploading: 0,
      problem: undefined,
      attempt: { content: "ship it", idempotencyKey: "idem-key-1" },
    });

    // Tapping Send reuses idem-key-1 so the server deduplicates and returns 200 with the stored message.
    const retried = reopened.beginSend("T-53", () => "idem-key-2")!;
    expect(retried.idempotencyKey).toBe("idem-key-1");
    reopened.finishSend("T-53", retried);
    expect(reopened.get("T-53")).toBe(EMPTY_DRAFT);
    expect(reopened.get("#dev").text).toBe("half-written reply");

    // Sign-out wipes Alice's persisted drafts completely.
    reopened.dispose();
    expect(storage.getItem(draftStorageKey("actor-alice"))).toBeNull();
  });

  it("refuses to write cleared drafts back into storage when another tab already signed out or rotated the session", () => {
    const storage = createMemoryStorage();
    storage.setItem(SESSION_KEY, "sk-alice");

    const tabOne = createDraftStore({ actorId: "actor-alice", sessionKey: "sk-alice", storage });
    tabOne.write("#dev", "sensitive draft");
    const inFlight = tabOne.beginSend("#dev", () => "idem-1")!;

    // Tab two signs out: clears pier.sessionKey and pier.drafts.actor-alice.
    storage.removeItem(SESSION_KEY);
    storage.removeItem(draftStorageKey("actor-alice"));

    // Late network failure and late typing in tab one must not resurrect pier.drafts.actor-alice.
    tabOne.failSend("#dev", inFlight, "Not sent: connection lost.");
    tabOne.write("#dev", "late keystroke");
    expect(storage.getItem(draftStorageKey("actor-alice"))).toBeNull();
    expect(tabOne.get("#dev")).toBe(EMPTY_DRAFT);
  });

  it("move to a renamed channel's new name, with a send under way, and never over another draft", () => {
    const storage = createMemoryStorage();
    storage.setItem(SESSION_KEY, "s1");
    const store = createDraftStore({ actorId: "me", sessionKey: "s1", storage });
    store.write("#dev:12", "reply");
    const attempt = store.beginSend("#dev:12", () => "k1");
    expect(attempt).toBeDefined();

    expect(store.adopt("#dev:12", "#pier-dev:12")).toBe(true);
    expect(store.get("#pier-dev:12")).toMatchObject({ text: "reply", sending: true, attempt });
    // Old and new address show the same draft; what comes back for the old one lands on the new.
    expect(store.get("#dev:12")).toBe(store.get("#pier-dev:12"));
    store.failSend("#dev:12", attempt!, "Not sent");
    expect(store.get("#pier-dev:12")).toMatchObject({ text: "reply", sending: false, problem: "Not sent", attempt });
    expect(store.beginSend("#pier-dev:12", () => "k2")).toEqual({ content: "reply", idempotencyKey: "k1" });
    expect(JSON.parse(storage.map.get(draftStorageKey("me")) ?? "{}")).toStrictEqual({
      "#dev:12": { text: "", moved_to: "#pier-dev:12" },
      "#pier-dev:12": { text: "reply", attempt: { content: "reply", idempotencyKey: "k1" } },
    });

    store.write("#dev", "old channel note");
    store.write("#pier-dev", "new channel note");
    expect(store.adopt("#dev", "#pier-dev")).toBe(false);
    expect(store.get("#dev").text).toBe("old channel note");
    expect(store.get("#pier-dev").text).toBe("new channel note");
    expect(store.adopt("#nothing", "#else")).toBe(true);
  });

  it("follow a channel renamed twice, and renamed back", () => {
    const store = createDraftStore();
    store.write("#a", "note");
    const attempt = store.beginSend("#a", () => "k1");
    store.adopt("#a", "#b");
    store.adopt("#b", "#c");
    store.finishSend("#a", attempt!);
    expect(store.get("#c")).toBe(EMPTY_DRAFT);

    store.write("#c", "again");
    store.adopt("#c", "#a");
    expect(store.get("#a").text).toBe("again");
    store.write("#a", "edited");
    expect(store.get("#a").text).toBe("edited");
  });

  it("follow a draft another tab moved, and forget the move once the draft is sent", () => {
    const storage = createMemoryStorage();
    storage.setItem(SESSION_KEY, "s1");
    const here = createDraftStore({ actorId: "me", sessionKey: "s1", storage });
    const there = createDraftStore({ actorId: "me", sessionKey: "s1", storage });
    here.write("#dev:12", "reply");
    there.reloadFromStorage();

    expect(there.adopt("#dev:12", "#pier-dev:12")).toBe(true);
    here.reloadFromStorage();
    // This tab still shows the old address: it shows the draft where it went.
    expect(here.get("#dev:12").text).toBe("reply");
    here.write("#dev:12", "reply, edited");
    expect(here.get("#pier-dev:12").text).toBe("reply, edited");
    // A page loaded later knows the move too.
    expect(createDraftStore({ actorId: "me", sessionKey: "s1", storage }).get("#dev:12").text).toBe("reply, edited");

    const attempt = here.beginSend("#dev:12", () => "k1");
    here.finishSend("#dev:12", attempt!);
    expect(storage.map.get(draftStorageKey("me"))).toBeUndefined();
  });

  it("follow a channel renamed back in another tab, so no draft hides between two moves", () => {
    const storage = createMemoryStorage();
    storage.setItem(SESSION_KEY, "s1");
    const here = createDraftStore({ actorId: "me", sessionKey: "s1", storage });
    const there = createDraftStore({ actorId: "me", sessionKey: "s1", storage });
    here.write("#a", "note");
    there.reloadFromStorage();

    here.adopt("#a", "#b");
    there.reloadFromStorage();
    expect(there.get("#a").text).toBe("note");
    here.adopt("#b", "#a");
    there.reloadFromStorage();

    expect(there.get("#a").text).toBe("note");
    expect(there.get("#b").text).toBe("note");
    there.write("#a", "note, edited");
    here.reloadFromStorage();
    expect(here.get("#a").text).toBe("note, edited");
    expect(JSON.parse(storage.map.get(draftStorageKey("me")) ?? "{}")).toStrictEqual({
      "#b": { text: "", moved_to: "#a" },
      "#a": { text: "note, edited" },
    });
  });

  it("forget an old move when the channel is renamed back after its draft was sent, and tell whoever shows either name", () => {
    const store = createDraftStore();
    const heard: string[] = [];
    store.subscribe("#a", () => heard.push("#a"));
    store.write("#a", "note");
    store.adopt("#a", "#b");
    const attempt = store.beginSend("#b", () => "k1");
    store.finishSend("#b", attempt!);

    heard.length = 0;
    // The page still on #a writes, before it moves: the box showing #a hears it.
    store.write("#a", "typed on the old address");
    expect(heard).toContain("#a");
    expect(store.get("#b").text).toBe("typed on the old address");
    store.write("#a", "");

    expect(store.adopt("#b", "#a")).toBe(true);
    heard.length = 0;
    store.write("#a", "after the rename back");
    expect(heard).toContain("#a");
    expect(store.get("#a").text).toBe("after the rename back");
    expect(store.get("#b").text).toBe("after the rename back");
    // Kept under the name the channel has again, not under the one it gave up.
    expect(store.targets()).toStrictEqual(["#a"]);
  });

  it("take a draft this tab is still sending to where another tab moved it, so the send clears it there", () => {
    const storage = createMemoryStorage();
    storage.setItem(SESSION_KEY, "s1");
    const sending = createDraftStore({ actorId: "me", sessionKey: "s1", storage });
    const other = createDraftStore({ actorId: "me", sessionKey: "s1", storage });
    sending.write("#old:3", "reply");
    const attempt = sending.beginSend("#old:3", () => "k1");
    other.reloadFromStorage();

    expect(other.adopt("#old:3", "#new:3")).toBe(true);
    sending.reloadFromStorage();
    expect(sending.get("#new:3")).toMatchObject({ text: "reply", sending: true, attempt });
    expect(sending.adopt("#old:3", "#new:3")).toBe(true);

    sending.finishSend("#old:3", attempt!);
    expect(sending.get("#new:3")).toBe(EMPTY_DRAFT);
    expect(storage.map.get(draftStorageKey("me"))).toBeUndefined();
    other.reloadFromStorage();
    expect(other.get("#new:3")).toBe(EMPTY_DRAFT);
  });

  it("persists human-readable labels on UUID-keyed drafts for offline lookup while isolating different UUIDs with the same name", () => {
    const storage = createMemoryStorage();
    storage.setItem(SESSION_KEY, "s1");
    const oldOpsId = "c0000000-0000-4000-8000-000000000111";
    const newOpsId = "c0000000-0000-4000-8000-000000000222";

    const first = createDraftStore({ actorId: "me", sessionKey: "s1", storage });
    first.write(oldOpsId, "private ops draft", "#ops");

    const offline = createDraftStore({ actorId: "me", sessionKey: "s1", storage });
    expect(offline.findByLabel("#ops")).toBe(oldOpsId);
    expect(offline.labelOf(oldOpsId)).toBe("#ops");
    expect(offline.get(oldOpsId).text).toBe("private ops draft");
    // Online lookup by a brand-new public #ops UUID never sees the old private #ops draft.
    expect(offline.get(newOpsId)).toBe(EMPTY_DRAFT);
  });

  it("claims legacy/offline name-keyed drafts into UUID keys with retry attempts preserved and without creating permanent redirects", () => {
    const storage = createMemoryStorage();
    storage.setItem(SESSION_KEY, "s1");
    const opsUuid = "c0000000-0000-4000-8000-000000000111";
    const replacementUuid = "c0000000-0000-4000-8000-000000000222";

    // Pre-upgrade draft with a failed send attempt saved under `#ops` (or after `#old-ops` -> `#ops` rename).
    const store = createDraftStore({ actorId: "me", sessionKey: "s1", storage });
    store.write("#old-ops", "investigate alert");
    const attempt = store.beginSend("#old-ops", () => "idem-legacy-1")!;
    store.failSend("#old-ops", attempt, "Not sent: offline.");
    expect(store.adopt("#old-ops", "#ops")).toBe(true);

    // Claiming into the channel's UUID moves text + idempotency attempt and sets label, without binding `#ops` permanently.
    expect(store.claimDraft("#ops", opsUuid, "#ops")).toBe(true);
    expect(store.get("#ops")).toBe(EMPTY_DRAFT);
    expect(store.get("#old-ops")).toBe(EMPTY_DRAFT);
    expect(store.get(opsUuid)).toEqual({
      text: "investigate alert",
      sending: false,
      uploading: 0,
      problem: undefined,
      attempt: { content: "investigate alert", idempotencyKey: "idem-legacy-1" },
      label: "#ops",
    });
    expect(store.beginSend(opsUuid, () => "idem-new")?.idempotencyKey).toBe("idem-legacy-1");
    // While sending on opsUuid, claiming another draft into it is refused.
    store.write("#ops", "written offline later");
    expect(store.claimDraft("#ops", opsUuid, "#ops")).toBe(false);
    // Future writes to `#ops` stay on `#ops` (no permanent redirect into `opsUuid`) and never leak into a replacement channel.
    expect(store.get("#ops").text).toBe("written offline later");
    expect(store.get(replacementUuid)).toBe(EMPTY_DRAFT);

    // Claiming into a non-empty UUID draft appends without overwriting existing text and drops stale attempts.
    store.write(replacementUuid, "existing text", "#ops");
    expect(store.claimDraft("#ops", replacementUuid, "#ops")).toBe(true);
    expect(store.get("#ops")).toBe(EMPTY_DRAFT);
    expect(store.get(replacementUuid).text).toBe("existing text\nwritten offline later");
    expect(store.get(replacementUuid).attempt).toBeUndefined();

    // Discarding a legacy draft that held a failed attempt deletes it completely from memory and storage.
    store.write("#dev", "stale failed draft");
    const failed = store.beginSend("#dev", () => "idem-dev")!;
    store.failSend("#dev", failed, "Not sent.");
    store.write("#dev", "");
    expect(store.get("#dev")).toBe(EMPTY_DRAFT);
  });
});
