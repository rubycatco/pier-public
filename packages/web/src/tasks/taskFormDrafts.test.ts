import { describe, expect, it } from "vitest";

import type { DraftStorage } from "../messages/drafts.ts";
import { SESSION_KEY } from "../session.ts";
import { newDraft } from "./newTask.ts";
import {
  activeDecisionFor,
  BOARD_VIEW_FOR_NOT_IN_BUILD,
  createBoardViewStore,
  createTaskFormDraftStore,
  EMPTY_TASK_FORM_DRAFT,
  INITIAL_BOARD_VIEW,
  taskFormDraftStorageKey,
} from "./taskFormDrafts.ts";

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

describe("Task form drafts across sidebar card switches", () => {
  it("keeps private creation drafts in memory until sign-out, even when another Task note is saved", () => {
    const storage = createMemoryStorage();
    const settings = { actorId: "actor-1", sessionKey: "sk-1", storage };
    storage.setItem(SESSION_KEY, settings.sessionKey);
    const store = createTaskFormDraftStore(settings);
    const draft = newDraft({ kind: "global", home: null }, "retry");
    store.creating.set("source", { ...draft, brief: "Private text" });
    store.writeNote("T-1", "Another note", null);
    expect(storage.getItem(taskFormDraftStorageKey(settings.actorId))).not.toContain("Private text");
    expect(createTaskFormDraftStore(settings).creating.size).toBe(0);
    expect(store.creating.get("source")?.brief).toBe("Private text");
    store.dispose();
    expect(store.creating.size).toBe(0);
  });

  it("isolates decision notes and closing conclusions per Task reference (case-insensitive)", () => {
    const store = createTaskFormDraftStore();
    store.chooseDecision("t-12", "approve", "evt-1");
    store.writeNote("T-12", "Merge once CI is green.", "evt-1");
    store.chooseClosing("T-15", "done");
    store.writeConclusion("t-15", "Shipped in PR #62.");

    expect(activeDecisionFor(store.get("T-12", "evt-1"), "evt-1", true)).toEqual({
      choice: "approve",
      note: "Merge once CI is green.",
    });
    expect(store.get("T-15").closing).toBe("done");
    expect(store.get("T-15").conclusion).toBe("Shipped in PR #62.");
    expect(store.get("T-99")).toBe(EMPTY_TASK_FORM_DRAFT);
  });

  it("keeps a new draft when an earlier submission returns on the same Task", () => {
    const store = createTaskFormDraftStore();
    store.chooseDecision("T-7", "approve", "second");
    store.writeNote("T-7", "Wait for review.", "second");
    store.clearDecision("T-7", "first");
    expect(activeDecisionFor(store.get("T-7", "second"), "second", true)).toEqual({ choice: "approve", note: "Wait for review." });
    store.clearDecision("T-7", "second");
    expect(store.get("T-7", "second")).toBe(EMPTY_TASK_FORM_DRAFT);
  });

  it("gives an answer opened to a question put anew the words begun for the one before, also after Escape and a reload", () => {
    const storage = createMemoryStorage();
    storage.setItem(SESSION_KEY, "sk-1");
    const options = { actorId: "actor-1", sessionKey: "sk-1", storage };
    const first = createTaskFormDraftStore(options);
    first.chooseDecision("T-12", "answer", "old");
    first.writeNote("T-12", "Next Tuesday.", "old");
    first.chooseDecision("T-12", undefined, "old");
    first.writePicks("T-12", [{ chosen: ["Yes"], writing: false, other: "" }], "old");
    const store = createTaskFormDraftStore(options);
    // Not before its Answer is opened, and never without knowing which question took the other's place.
    store.takeOver("T-12", "new", ["old"]);
    expect(store.get("T-12", "new")).toBe(EMPTY_TASK_FORM_DRAFT);
    store.chooseDecision("T-12", "answer", "new");
    expect(store.get("T-12", "new").note).toBe("");
    store.takeOver("T-12", "new", ["old"]);
    expect(activeDecisionFor(store.get("T-12", "new"), "new", true)).toEqual({ choice: "answer", note: "Next Tuesday." });
    expect(store.get("T-12", "new").picks).toBeUndefined();
    store.clearDecision("T-12", "old");
    expect(store.get("T-12", "new").note).toBe("Next Tuesday.");
    // What is already written for the new one stays.
    store.chooseDecision("T-12", "answer", "older");
    store.writeNote("T-12", "Never.", "older");
    store.takeOver("T-12", "new", ["older"]);
    expect(store.get("T-12", "new").note).toBe("Next Tuesday.");
  });

  it("keeps the reply to each thing a Task asks apart, whichever is written, sent or given up first (T-1155)", () => {
    const storage = createMemoryStorage();
    storage.setItem(SESSION_KEY, "sk-1");
    const options = { actorId: "actor-1", sessionKey: "sk-1", storage };
    const store = createTaskFormDraftStore(options);
    let told = 0;
    store.subscribe("T-12", () => { told += 1; });
    store.chooseDecision("T-12", "answer", "first");
    store.writeNote("T-12", "Half an answer", "first");
    store.writePicks("T-12", [{ chosen: ["Blue"], writing: false, other: "" }], "second");
    store.chooseDecision("T-12", "decline", "third");
    store.writeNote("T-12", "Too early.", "third");
    store.writeConclusion("T-12", "Shipped.");
    expect(told).toBe(6);
    const reopened = createTaskFormDraftStore(options);
    for (const each of [store, reopened]) {
      expect(each.get("T-12", "first")).toMatchObject({ note: "Half an answer", conclusion: "" });
      expect(each.get("T-12", "second")).toMatchObject({ note: "", picks: { request: "second" } });
      expect(each.get("T-12", "third")).toMatchObject({ decision: { choice: "decline" }, note: "Too early." });
      expect(each.get("T-12")).toMatchObject({ note: "", conclusion: "Shipped." });
    }
    store.clearDecision("T-12", "first");
    expect(store.get("T-12", "first")).toBe(EMPTY_TASK_FORM_DRAFT);
    expect(store.get("T-12", "second").picks?.drafts).toEqual([{ chosen: ["Blue"], writing: false, other: "" }]);
    expect(store.get("T-12", "third").note).toBe("Too early.");
  });

  it("finds a reply kept before each request had its own, under the request it was for", () => {
    const storage = createMemoryStorage();
    storage.setItem(SESSION_KEY, "sk-1");
    const picks = { request: "second", drafts: [{ chosen: ["Blue"], writing: false, other: "" }] };
    storage.setItem(taskFormDraftStorageKey("actor-1"), JSON.stringify({
      "T-12": { decision: { choice: "answer", request: "first" }, noteRequest: "first", note: "Half an answer", closing: "done", conclusion: "Shipped.", picks },
      "T-13": { noteRequest: null, note: "Folded", conclusion: "" },
    }));
    const store = createTaskFormDraftStore({ actorId: "actor-1", sessionKey: "sk-1", storage });
    expect(activeDecisionFor(store.get("T-12", "first"), "first", true)).toEqual({ choice: "answer", note: "Half an answer" });
    expect(store.get("T-12", "first").picks).toBeUndefined();
    expect(store.get("T-12", "second")).toMatchObject({ note: "", picks });
    expect(store.get("T-12")).toMatchObject({ note: "", closing: "done", conclusion: "Shipped." });
    expect(activeDecisionFor(store.get("T-13", null), null, true)).toEqual({ choice: undefined, note: "Folded" });
    expect(store.get("T-13")).toBe(EMPTY_TASK_FORM_DRAFT);
  });

  it("does not carry text to or from an approval", () => {
    const store = createTaskFormDraftStore();
    for (const choice of ["approve", "decline", "discuss"] as const) {
      store.chooseDecision("T-12", choice, "first");
      store.writeNote("T-12", "Only after review.", "first");
      store.chooseDecision("T-12", undefined, "first");
      store.chooseDecision("T-12", "answer", "second");
      store.takeOver("T-12", "second", ["first"]);
      expect(store.get("T-12", "second").note).toBe("");
      store.writeNote("T-12", "Next Tuesday.", "second");
      store.chooseDecision("T-12", choice, "third");
      store.takeOver("T-12", "third", ["second", "first"]);
      expect(store.get("T-12", "third").note).toBe("");
      store.clearDecision("T-12", "second");
    }
  });

  it("keeps typed text when collapsed with Esc, hides stale drafts and clears on submit or sign-out", () => {
    const store = createTaskFormDraftStore();
    store.chooseDecision("T-12", "answer", "evt-1");
    store.writeNote("T-12", "Use #/board?task=T-12.", "evt-1");

    // Collapsed via Esc / "Not yet": hides the form, preserves the typed text for the same request.
    store.chooseDecision("T-12", undefined, "evt-1");
    expect(activeDecisionFor(store.get("T-12", "evt-1"), "evt-1", true)).toEqual({
      choice: undefined,
      note: "Use #/board?task=T-12.",
    });
    store.chooseDecision("T-12", "answer", "evt-1");
    expect(activeDecisionFor(store.get("T-12", "evt-1"), "evt-1", true)).toEqual({
      choice: "answer",
      note: "Use #/board?task=T-12.",
    });

    // Server moved to a new waiting event: old draft does not apply to the new question.
    expect(activeDecisionFor(store.get("T-12", "evt-2"), "evt-2", true)).toEqual({
      choice: undefined,
      note: "",
    });

    store.clearDecision("T-12", "evt-1");
    expect(store.get("T-12", "evt-1")).toBe(EMPTY_TASK_FORM_DRAFT);

    store.chooseClosing("T-12", "canceled");
    store.writeConclusion("T-12", "Superseded.");
    store.dispose();
    expect(store.get("T-12")).toBe(EMPTY_TASK_FORM_DRAFT);
    store.writeConclusion("T-12", "After sign-out");
    expect(store.get("T-12")).toBe(EMPTY_TASK_FORM_DRAFT);
  });

  it("persists Task form notes per actor.id across reload, guards cross-tab sign-out, and clears on sign-out", () => {
    const storage = createMemoryStorage();
    storage.setItem(SESSION_KEY, "sk-1");

    const first = createTaskFormDraftStore({ actorId: "actor-1", sessionKey: "sk-1", storage });
    first.chooseDecision("T-53", "approve", "evt-9");
    first.writeNote("T-53", "Looks good to merge.", "evt-9");

    const reopened = createTaskFormDraftStore({ actorId: "actor-1", sessionKey: "sk-1", storage });
    expect(activeDecisionFor(reopened.get("T-53", "evt-9"), "evt-9", true)).toEqual({
      choice: "approve",
      note: "Looks good to merge.",
    });

    reopened.dispose();
    expect(storage.getItem(taskFormDraftStorageKey("actor-1"))).toBeNull();
  });

  it("keeps what is chosen on a card of questions across reload, for its request, until answered (T-473)", () => {
    const storage = createMemoryStorage();
    storage.setItem(SESSION_KEY, "sk-1");
    const first = createTaskFormDraftStore({ actorId: "actor-1", sessionKey: "sk-1", storage });
    const drafts = [{ chosen: ["Yes"], writing: false, other: "" }, { chosen: [], writing: true, other: "later" }];
    first.writePicks("T-54", drafts, "evt-3");

    const reopened = createTaskFormDraftStore({ actorId: "actor-1", sessionKey: "sk-1", storage });
    expect(reopened.get("T-54", "evt-3").picks).toEqual({ request: "evt-3", drafts });
    // Which question is open is kept with them, where they come one at a time (T-1735).
    first.writePicks("T-54", drafts, "evt-3", 1);
    expect(createTaskFormDraftStore({ actorId: "actor-1", sessionKey: "sk-1", storage }).get("T-54", "evt-3").picks).toEqual({ request: "evt-3", drafts, at: 1 });
    reopened.clearDecision("T-54", "evt-3");
    expect(reopened.get("T-54", "evt-3").picks).toBeUndefined();
    expect(storage.getItem(taskFormDraftStorageKey("actor-1"))).toBeNull();
  });

  it("says once, and only for that request, that the reader chose elsewhere to answer it, and stores nothing of it", () => {
    const storage = createMemoryStorage();
    const store = createTaskFormDraftStore({ actorId: "actor-1", storage });
    store.askToOpen("T-54", "evt-3");
    expect(store.takeOpening("T-54", "evt-4")).toBe(false);
    expect([store.takeOpening("t-54", "evt-3"), store.takeOpening("T-54", "evt-3")]).toEqual([true, false]);
    expect(store.get("T-54", "evt-3")).toBe(EMPTY_TASK_FORM_DRAFT);
    expect(storage.getItem(taskFormDraftStorageKey("actor-1"))).toBeNull();
  });
});

describe("board view state across card switches and full-page round-trips", () => {
  it("preserves filters until sign-out", () => {
    const view = createBoardViewStore();
    view.update({ assignee: "@max", home: "#dev", focus: "review" });

    expect(view.get()).toEqual({ focus: "review", assignee: "@max", home: "#dev" });

    // Jumping from the global undeployed count clears assignee and Home filters so the list explains the count.
    view.update(BOARD_VIEW_FOR_NOT_IN_BUILD);
    expect(view.get()).toEqual({ focus: "not_in_build", assignee: "all", home: "all" });

    view.dispose();
    expect(view.get()).toEqual(INITIAL_BOARD_VIEW);
  });
});
