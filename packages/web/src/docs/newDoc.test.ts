import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { CreateDocBody, DocDto, SubmitDocBody, SubmitDocResponse } from "@pier/shared/protocol";

import { ApiError } from "../api/request.ts";
import { DOC_DRAFT_STORAGE_PREFIX, itemsIn } from "../draftStorage.ts";
import { createDocEditDraftStore, type DocEditDraftStore } from "./docEditDrafts.ts";
import { NAME_REST } from "./docName.ts";
import { LATE, REST, type SaverDeps, type SaverHands, type SaverProblem } from "./docSaver.ts";
import { createNewDoc, type NewDoc } from "./newDoc.ts";
import { nameKeeper } from "./nameKeeper.ts";
import { createNewDocDraftStore, newDocKey, unmadeDocs, type NewDocDraftStore, type NewDocPlace } from "./newDocDrafts.ts";
import { behind, memory } from "./testing.ts";

const OPS = { id: "0f0e", kind: "channel", name: "ops", target: "#ops" } as const;
const EVERYONE: NewDocPlace = { home: null, folder: null };

let storage: ReturnType<typeof memory>;
let drafts: NewDocDraftStore;
let docDrafts: DocEditDraftStore;
let online: boolean;
let ids: number;
/** The page that writes here; another one offers what it kept once it is gone. */
const PAGE = { id: () => "one", gone: () => new Promise<void>(() => undefined), sure: () => true };
const nameIn = async (store: NewDocDraftStore) => {
  const { left } = nameKeeper(store, () => "D-1", { ...PAGE, id: () => "two", gone: async () => undefined });
  left(() => undefined);
  await pass();
  return left(() => undefined);
};
type NameKeeper = ReturnType<typeof nameKeeper>;

/** The turns that the windows of this browser have taken. */
let taken: Set<string>;
let ended: { problem: SaverProblem | undefined; text: string; kept: boolean }[];

const pass = (ms = 0) => vi.advanceTimersByTimeAsync(ms);
const newStore = () => createNewDocDraftStore({ actorId: "me", storage });
const kept = (store = newStore()) => unmadeDocs(store, "").map(({ draft: { title, content, sent } }) => ({ title, content, sent }));
/** Two that see nothing of each other. */
const both = () => [behind(storage), behind(storage)].map((each) => createNewDocDraftStore({ actorId: "me", storage: each })) as [NewDocDraftStore, NewDocDraftStore];
/** Whatever this browser holds of it. */
const onDisk = () => itemsIn(storage).filter((key) => key.startsWith(DOC_DRAFT_STORAGE_PREFIX)).map((key) => storage.getItem(key)).join("");

beforeEach(() => {
  vi.useFakeTimers();
  storage = memory();
  drafts = newStore();
  docDrafts = createDocEditDraftStore({ actorId: "me", storage });
  [online, ids, ended, taken] = [true, 0, [], new Set()];
});
afterEach(() => void vi.useRealTimers());

type Answer = "ok" | "late" | "lost" | "never" | ApiError;

/** A server that makes Docs, and what became of each. */
function server() {
  const asked: CreateDocBody[] = [];
  const docs: { title: string; versions: string[]; home: string | null; folder: string | null }[] = [];
  const next: Answer[] = [];
  const waiting: (() => void)[] = [];
  return {
    asked,
    docs,
    next: (...answers: Answer[]) => void next.push(...answers),
    /** What was late is answered now. */
    arrive: () => { for (const each of waiting.splice(0)) each(); },
    create: (body: CreateDocBody) => {
      asked.push(body);
      const answer = next.shift() ?? "ok";
      if (answer instanceof ApiError) return Promise.reject(answer);
      if (answer === "never") return Promise.reject(new ApiError(0, "INTERNAL", "Could not reach Pier"));
      docs.push({ title: body.title, versions: [body.content], home: body.home ?? null, folder: body.folder ?? null });
      if (answer === "lost") return Promise.reject(new ApiError(0, "INTERNAL", "Could not reach Pier"));
      const doc = { ref: `D-${docs.length}`, title: body.title, version: 1 } as DocDto;
      return answer === "ok" ? Promise.resolve(doc) : new Promise<DocDto>((resolve) => void waiting.push(() => resolve(doc)));
    },
    rename: (ref: string, title: string) => {
      docs[Number(ref.slice(2)) - 1]!.title = title;
      return Promise.resolve();
    },
    called: async (ref: string) => docs[Number(ref.slice(2)) - 1]!.title,
    of(ref: () => string) {
      const versions = () => docs[Number(ref().slice(2)) - 1]!.versions;
      return {
        submit: async (body: SubmitDocBody) => {
          if (body.base_version !== versions().length) throw new Error("Nobody else writes here.");
          versions().push(body.content);
          return { doc: { version: versions().length } as DocDto, changed: true, merged: false } as SubmitDocResponse;
        },
        read: async () => ({ version: versions().length, content: versions().at(-1)! }),
      };
    },
  };
}

function open(on: ReturnType<typeof server>, { place = EVERYONE, store = drafts }: { place?: NewDocPlace; store?: NewDocDraftStore } = {}) {
  const refs: string[] = [];
  const depsOf = (): SaverDeps => ({
    ...on.of(() => refs[0]!),
    comments: async () => [],
    canSend: () => online,
    byHand: () => false,
    onStored: () => undefined,
    onEnd: (problem, text, stays) => void ended.push({ problem, text, kept: stays }),
  });
  const doc = createNewDoc(store, docDrafts, () => newDocKey(`k${(ids += 1)}`), place, depsOf(), {
    async first(turn) {
      const free = !taken.has(turn);
      taken.add(turn);
      return free;
    },
    create: (body) => on.create(body),
    onMade: ({ ref }) => void refs.push(ref),
    rename: on.rename,
    called: on.called,
    pages: PAGE,
    onNameLost: () => undefined,
  });
  doc.namer.open();
  return { doc, refs };
}

const typed = (doc: NewDoc, title: string, text?: string) => {
  doc.namer.type(title, false);
  if (text !== undefined) doc.change(text);
};

describe("a Doc that is written before it is there", () => {
  it("is made once there are words and the writer rests, and saved from then on as any other", async () => {
    const on = server();
    const { doc, refs } = open(on, { place: { home: OPS, folder: "pier/release" } });
    await pass(60_000);
    expect(on.asked).toEqual([]);
    typed(doc, "Harbor", "One.");
    await pass(REST - 1);
    expect(on.asked).toEqual([]);
    expect(kept()).toEqual([{ title: "Harbor", content: "One.", sent: false }]);
    await pass(1);
    expect(on.asked).toEqual([{ title: "Harbor", content: "One.", home: OPS.id, folder: "pier/release" }]);
    expect(refs).toEqual(["D-1"]);
    expect(doc.ref()).toBe("D-1");
    expect(doc.view()).toMatchObject({ unsaved: false, problem: undefined });
    expect(kept()).toEqual([]);
    doc.change("One.\n\nTwo.");
    await pass(20_000);
    expect(on.docs).toMatchObject([{ versions: ["One.", "One.\n\nTwo."] }]);
    expect(on.asked).toHaveLength(1);
  });

  it("is never made without words, and leaves nothing behind", async () => {
    const on = server();
    const { doc } = open(on);
    typed(doc, "A", "b");
    typed(doc, " ", "\n");
    await pass(LATE);
    doc.leave();
    await pass(LATE);
    expect(on.asked).toEqual([]);
    expect(onDisk()).toBe("");
    expect(ended).toEqual([{ problem: undefined, text: "", kept: true }]);
  });

  it("keeps the name and the text typed while it is being made", async () => {
    const on = server();
    const { doc } = open(on);
    on.next("late");
    typed(doc, "Har", "One.");
    await pass(REST);
    typed(doc, "Harbor", "One. Two.");
    expect(doc.open()).toBe(false);
    await pass(REST * 2);
    expect(on.asked).toHaveLength(1);
    expect(kept()).toEqual([{ title: "Harbor", content: "One. Two.", sent: true }]);
    on.arrive();
    await pass();
    expect(doc.text()).toBe("One. Two.");
    expect(doc.namer.view().text).toBe("Harbor");
    await pass(20_000);
    expect(on.docs).toMatchObject([{ title: "Harbor", versions: ["One.", "One. Two."] }]);
    expect(kept()).toEqual([]);
  });

  it("is called `Untitled` without a name, and takes one later", async () => {
    const on = server();
    const { doc } = open(on);
    doc.change("One.");
    await pass(REST);
    expect(on.docs).toMatchObject([{ title: "Untitled" }]);
    expect(doc.namer.view().text).toBe("");
    typed(doc, "Harbor");
    doc.namer.now();
    await pass();
    expect(on.docs).toMatchObject([{ title: "Harbor" }]);
  });

  it("waits while a name is composed", async () => {
    const on = server();
    const { doc } = open(on);
    doc.namer.type("g", true);
    await pass(LATE);
    expect(on.asked).toEqual([]);
    typed(doc, "港");
    await pass(REST);
    expect(on.asked).toMatchObject([{ title: "港" }]);
  });

  it.each(["lost", "never"] as const)("is not made again by itself when the answer is %s", async (answer) => {
    const on = server();
    const { doc } = open(on);
    on.next(answer);
    typed(doc, "Harbor", "One.");
    await pass(REST);
    expect(doc.view()).toMatchObject({ unsaved: true, kept: true, problem: { kind: "unmade" } });
    doc.change("One. Two.");
    doc.again();
    doc.now();
    await pass(LATE * 10);
    expect(on.asked).toHaveLength(1);
    expect(kept()).toEqual([{ title: "Harbor", content: "One. Two.", sent: true }]);
    doc.goOn();
    await pass();
    expect(on.asked).toHaveLength(2);
    expect(on.docs.at(-1)).toMatchObject({ versions: ["One. Two."] });
    expect(doc.view()).toMatchObject({ unsaved: false, problem: undefined });
  });

  it.each([
    { code: "CONVERSATION_ARCHIVED", said: "#ops is archived." },
    { code: "CONVERSATION_NOT_FOUND", said: "#ops is not there any more, or you cannot see it." },
  ] as const)("is not made for everyone when its Home is refused: $code", async ({ code, said }) => {
    const on = server();
    const { doc } = open(on, { place: { home: OPS, folder: null } });
    on.next(new ApiError(409, code, "Conversation 0f0e …"));
    typed(doc, "Harbor");
    await pass(LATE);
    expect(doc.view().problem).toEqual({ kind: "refused", message: `${said} Choose who can see this Doc, and it is made.` });
    expect(on.docs).toEqual([]);
    // More words do not change who can be shown it.
    typed(doc, "Harbor plan", "One.");
    await pass(LATE);
    expect(on.asked).toHaveLength(1);
    expect(doc.view().problem).toMatchObject({ kind: "refused" });
    doc.put(EVERYONE);
    await pass(REST);
    expect(on.docs).toMatchObject([{ title: "Harbor plan", home: null }]);
  });

  it("tells the page that the place is settled as soon as it is asked for, and open again when it is refused", async () => {
    const on = server();
    const { doc } = open(on, { place: { home: OPS, folder: null } });
    const seen: boolean[] = [];
    doc.subscribe(() => void seen.push(doc.open()));
    on.next("late");
    typed(doc, "Harbor");
    await pass(REST);
    expect(seen.at(-1)).toBe(false);
    doc.put(EVERYONE);
    expect(doc.place().home).toEqual(OPS);
    const refused = open(on);
    refused.doc.subscribe(() => void seen.push(refused.doc.open()));
    on.next(new ApiError(400, "INVALID_REQUEST", "Too long."));
    typed(refused.doc, "Quay");
    await pass(REST);
    expect(seen.slice(-2)).toEqual([false, true]);
  });

  it("is made by one of two windows that go on with the same words at the same moment", async () => {
    const on = server();
    const first = open(on);
    online = false;
    typed(first.doc, "Harbor");
    first.doc.leave();
    const [{ key, draft }] = unmadeDocs(drafts, "") as [ReturnType<typeof unmadeDocs>[number]];
    drafts.dispose({ clearPersisted: false });
    online = true;
    const windows = [newStore(), newStore()].map((store) => open(on, { store }));
    on.next("late", "late");
    for (const each of windows) each.doc.resume(key, draft);
    await pass(REST);
    expect(on.asked).toHaveLength(1);
    expect(windows.map(({ doc }) => doc.view().problem?.kind)).toEqual([undefined, "taken"]);
  });

  it("is made once also when a window sees nothing of what another did with the draft until it is there", async () => {
    const on = server();
    const { doc } = open(on);
    typed(doc, "Harbor");
    const other = open(on, { store: createNewDocDraftStore({ actorId: "me", storage: behind(storage) }) }).doc;
    const [copy] = unmadeDocs(drafts, "") as [ReturnType<typeof unmadeDocs>[number]];
    other.resume(copy.key, copy.draft);
    await pass(REST);
    expect(on.docs).toHaveLength(1);
    other.change("One more.");
    await pass(LATE);
    expect(other.view().problem).toEqual({ kind: "taken" });
    expect(other.words()).toBe("Harbor\n\nOne more.");
    expect(on.asked).toHaveLength(1);
  });

  it.each([false, true])("is shown to nobody else after the browser had no room for the channel chosen (sent before: %s)", async (sent) => {
    const on = server();
    const { doc } = open(on);
    typed(doc, "Journal", "Private note");
    storage.room = onDisk().length;
    doc.put({ home: { ...OPS, name: "a-longer-name" }, folder: null });
    expect(doc.view().kept).toBe(false);
    if (sent) {
      on.next("never");
      await pass(REST);
      expect(on.asked).toMatchObject([{ home: OPS.id }]);
    }
    // The page is closed, and the words are gone on with another time.
    vi.clearAllTimers();
    const later = open(on, { store: newStore() }).doc;
    const [copy] = unmadeDocs(newStore(), later.key()) as [ReturnType<typeof unmadeDocs>[number]];
    later.resume(copy.key, copy.draft);
    if (sent) {
      expect(later.view().problem).toEqual({ kind: "unmade" });
      later.goOn();
    }
    for (const act of [() => undefined, () => later.change("Private notes"), later.goOn, () => later.put({ home: undefined, folder: "a" }), later.now]) {
      act();
      await pass(LATE);
      expect(later.view().problem).toEqual({ kind: "nowhere" });
    }
    expect(on.asked).toHaveLength(sent ? 1 : 0);
    storage.room = Infinity;
    later.put({ home: OPS, folder: "a" });
    await pass(REST);
    expect(on.docs).toMatchObject([{ title: "Journal", versions: ["Private notes"], home: OPS.id, folder: "a" }]);
  });

  it("does not ask again for a channel that refused it when only the folder is another", async () => {
    const on = server();
    const { doc } = open(on, { place: { home: OPS, folder: null } });
    on.next(new ApiError(409, "CONVERSATION_ARCHIVED", "Archived"));
    typed(doc, "Harbor");
    await pass(REST);
    doc.put({ home: OPS, folder: "a" });
    await pass(LATE);
    expect(on.asked).toHaveLength(1);
    doc.goOn();
    await pass(REST);
    expect(on.docs).toMatchObject([{ home: OPS.id, folder: "a" }]);
  });

  it("keeps the name typed while it was made in the browser until the Doc has it", async () => {
    const on = server();
    const { doc } = open(on);
    on.next("late");
    typed(doc, "Half");
    await pass(REST);
    typed(doc, "Halfway home");
    on.arrive();
    await pass();
    expect(doc.view()).toMatchObject({ unsaved: false });
    expect(on.docs).toMatchObject([{ title: "Half" }]);
    expect(await nameIn(newStore())).toEqual(["Halfway home"]);
    expect(unmadeDocs(newStore(), "")).toEqual([]);
    await pass(NAME_REST);
    expect(on.docs).toMatchObject([{ title: "Halfway home" }]);
    expect(await nameIn(newStore())).toEqual([]);
  });

  it("says that the browser cannot keep the last name", async () => {
    const on = server();
    const { doc } = open(on);
    on.next("late");
    typed(doc, "Half");
    await pass(REST);
    typed(doc, "Half here");
    on.arrive();
    await pass();
    expect(doc.namer.view()).toMatchObject({ unsaved: true, kept: true });
    storage.room = onDisk().length;
    typed(doc, "Half here and there");
    expect(doc.namer.view()).toMatchObject({ unsaved: true, kept: false });
    // The page is loaded again: the one before is only offered.
    expect(await nameIn(newStore())).toEqual(["Half here"]);
    await pass(NAME_REST);
    expect(on.docs).toMatchObject([{ title: "Half here and there" }]);
    expect(doc.namer.view()).toMatchObject({ unsaved: false, kept: true });
    expect(onDisk()).toBe("");
  });

  it.each(["name", "text"])("makes no second one when the words were taken back before there was no answer, and are typed again (%s)", async (part) => {
    const on = server();
    const { doc } = open(on);
    const type = (words: string) => (part === "name" ? typed(doc, words) : doc.change(words));
    on.next("lost");
    type("Letter");
    let answered!: () => void;
    const create = on.create;
    on.create = (body) => create(body).catch((error: unknown) => new Promise((_, fail) => { answered = () => fail(error); }));
    await pass(REST);
    type("");
    answered();
    await pass();
    expect(doc.view().problem).toEqual({ kind: "unmade" });
    expect(doc.open()).toBe(false);
    type("Letter");
    doc.now();
    await pass(LATE);
    expect(on.docs).toHaveLength(1);
    doc.goOn();
    await pass(REST);
    expect(on.docs).toHaveLength(2);
  });

  it("waits for the server when it has too much to do", async () => {
    const on = server();
    const { doc } = open(on);
    on.next(new ApiError(429, "TOO_MANY_REQUESTS" as never, "Later"));
    typed(doc, "Harbor");
    await pass(REST);
    expect(doc.view().problem).toBeUndefined();
    await pass(LATE);
    expect(on.docs).toHaveLength(1);
  });

  it("leaves the server alone also when a file waits for the Doc or the writer leaves", async () => {
    const on = server();
    const { doc } = open(on);
    on.next(new ApiError(429, "TOO_MANY_REQUESTS" as never, "Later"), new ApiError(429, "TOO_MANY_REQUESTS" as never, "Later"));
    const ref = doc.make();
    await pass(9_000);
    expect(on.asked).toHaveLength(1);
    typed(doc, "Harbor");
    doc.leave();
    await pass(10_000);
    expect(on.asked).toHaveLength(2);
    await pass(10_000);
    expect(on.asked).toHaveLength(3);
    expect(await ref).toBe("D-1");
  });

  it("waits for the writer's rest also when the empty text was opened and left before", async () => {
    const on = server();
    const { doc } = open(on);
    doc.attach({ put: () => undefined, composing: () => false } as unknown as SaverHands);
    doc.detach();
    doc.leave();
    doc.setDeps({ ...on.of(() => "D-1"), comments: async () => [], canSend: () => online, byHand: () => false, onStored: () => undefined, onEnd: () => undefined });
    typed(doc, "H");
    await pass(REST - 1);
    expect(on.asked).toEqual([]);
    typed(doc, "Harbor");
    await pass(REST);
    expect(on.asked).toMatchObject([{ title: "Harbor" }]);
  });

  it("is made on leaving, and once the network is back", async () => {
    const on = server();
    const { doc } = open(on);
    online = false;
    typed(doc, "Harbor", "One.");
    doc.leave();
    await pass(LATE);
    expect(on.asked).toEqual([]);
    expect(kept()).toHaveLength(1);
    online = true;
    doc.again();
    await pass();
    expect(on.docs).toMatchObject([{ title: "Harbor", versions: ["One."] }]);
    expect(ended).toMatchObject([{ problem: undefined }]);
  });

  it("takes along what was typed last when the page goes while it is being made", async () => {
    const on = server();
    const { doc } = open(on);
    on.next("late");
    typed(doc, "Har", "One.");
    await pass(REST);
    typed(doc, "Harbor", "One. Two.");
    doc.leave();
    on.arrive();
    await pass(20_000);
    expect(on.docs).toMatchObject([{ title: "Harbor", versions: ["One.", "One. Two."] }]);
    expect(ended).toMatchObject([{ problem: undefined, text: "One. Two." }]);
  });

  it("says on leaving that it was not made, and offers its words another time, which are not sent by themselves", async () => {
    const on = server();
    const first = open(on);
    on.next("never");
    typed(first.doc, "Harbor", "One.");
    await pass(REST);
    first.doc.leave();
    // The name too is nowhere else.
    expect(ended).toEqual([{ problem: { kind: "unmade" }, text: "Harbor\n\nOne.", kept: true }]);

    const { doc } = open(on, { store: newStore() });
    const [offered] = unmadeDocs(drafts, doc.key());
    await pass(LATE);
    expect(on.asked).toHaveLength(1);
    doc.resume(offered!.key, offered!.draft);
    expect(doc.text()).toBe("One.");
    expect(doc.namer.view().text).toBe("Harbor");
    await pass(LATE);
    expect(doc.view().problem).toEqual({ kind: "unmade" });
    expect(on.asked).toHaveLength(1);
    doc.goOn();
    await pass();
    expect(on.docs).toMatchObject([{ title: "Harbor", versions: ["One."] }]);
    expect(kept()).toEqual([]);
  });

  it("goes on with words that never went, in their own place", async () => {
    const on = server();
    const first = open(on, { place: { home: OPS, folder: "a" } });
    typed(first.doc, "Harbor", "One.");
    const { doc } = open(on, { store: newStore() });
    const [offered] = unmadeDocs(drafts, doc.key());
    doc.resume(offered!.key, offered!.draft);
    // The first window writes no more into what is this one's now.
    doc.change("One. Two.");
    first.doc.check();
    expect(first.doc.view()).toMatchObject({ problem: { kind: "taken" }, kept: false });
    await pass(REST);
    expect(on.docs).toMatchObject([{ title: "Harbor", versions: ["One. Two."], home: OPS.id, folder: "a" }]);
    expect(on.asked).toHaveLength(1);
  });

  it("does not go out where the browser cannot note that it did", async () => {
    const on = server();
    const { doc } = open(on);
    typed(doc, "Harbor", "One.");
    const room = storage.setItem;
    storage.setItem = () => { throw new Error("Full"); };
    storage.removeItem = () => { throw new Error("Full"); };
    await pass(REST);
    expect(on.asked).toEqual([]);
    expect(doc.view().problem).toMatchObject({ kind: "refused" });
    storage.setItem = room;
    doc.goOn();
    await pass();
    expect(on.docs).toHaveLength(1);
  });

  it("notes that it went also where there is no room for the last words", async () => {
    const on = server();
    const { doc } = open(on);
    typed(doc, "Harbor", "One.");
    storage.room = onDisk().length;
    doc.change("One. And more than there is room for.");
    expect(doc.view().kept).toBe(false);
    on.next("never");
    await pass(REST);
    expect(on.asked).toHaveLength(1);
    expect(kept()).toEqual([{ title: "Harbor", content: "One.", sent: true }]);
  });

  it("waits while the writer chooses who sees it, and goes out with what was chosen", async () => {
    const on = server();
    const { doc } = open(on);
    doc.choosing(true);
    typed(doc, "Harbor");
    await pass(60_000);
    expect(on.asked).toEqual([]);
    doc.put({ home: OPS, folder: "pier" });
    doc.choosing(false);
    await pass(1_000);
    expect(on.asked).toEqual([{ title: "Harbor", content: "", home: OPS.id, folder: "pier" }]);
    // It is settled from then on.
    doc.put(EVERYONE);
    expect(doc.place()).toEqual({ home: OPS, folder: "pier" });
  });

  it("does not wait for a choice that the writer walked away from", async () => {
    const on = server();
    const { doc } = open(on, { place: { home: OPS, folder: null } });
    doc.choosing(true);
    typed(doc, "Harbor");
    doc.leave();
    await pass();
    expect(on.asked).toEqual([{ title: "Harbor", content: "", home: OPS.id }]);
  });

  it("is made for a file without a word in it", async () => {
    const on = server();
    const { doc } = open(on);
    const ref = doc.make();
    await pass();
    expect(await ref).toBe("D-1");
    expect(on.docs).toMatchObject([{ title: "Untitled", versions: [""] }]);
    await expect(doc.make()).resolves.toBe("D-1");
  });

  it.each([
    { answer: "never", why: "Pier did not answer, so a Doc without this file may be there already. Look for it in Docs before you attach it again." },
    { answer: new ApiError(409, "CONVERSATION_ARCHIVED", "Archived"), why: "#ops is archived. Choose who can see this Doc, and attach the file again." },
  ] as const)("says why at the file when nothing else was to be made, and is an empty page again: $why", async ({ answer, why }) => {
    const on = server();
    const { doc } = open(on, { place: { home: OPS, folder: null } });
    on.next(answer);
    const file = expect(doc.make()).rejects.toThrow(why);
    await pass(LATE);
    await file;
    expect(on.asked).toHaveLength(1);
    expect(doc.blank()).toBe(true);
    expect(onDisk()).toBe("");
    const again = doc.make();
    await pass(REST);
    expect(await again).toBe(`D-${on.docs.length}`);
    expect(on.asked).toHaveLength(2);
  });

  it("takes every word once it is there, also when another window dropped the draft meanwhile", async () => {
    const on = server();
    const { doc } = open(on);
    on.next("late");
    typed(doc, "Harbor", "One.");
    await pass(REST);
    drafts.clear(doc.key(), drafts.get(doc.key())!);
    doc.change("One.\n\nTwo.");
    expect(doc.view()).toMatchObject({ problem: undefined, kept: false });
    on.arrive();
    await pass(20_000);
    expect(on.docs).toMatchObject([{ versions: ["One.", "One.\n\nTwo."] }]);
  });

  it("drops the words when the writer says so, but not another window's", async () => {
    const on = server();
    const { doc } = open(on);
    on.next("never");
    typed(doc, "Harbor", "One.");
    await pass(REST);
    doc.discard();
    expect(doc.blank()).toBe(true);
    expect(kept()).toEqual([]);
    typed(doc, "Quay");
    await pass(REST);
    expect(on.docs).toMatchObject([{ title: "Quay" }]);
  });
});

describe("a name that a Doc does not have yet", () => {
  it("is written over by no other page, and had by one only once the page that typed it is gone", async () => {
    const closes = new Map<string, () => void>();
    const [first, second, third] = ["a", "b", "c"].map((id) => nameKeeper(newStore(), () => "D-1", { ...PAGE, id: () => id, gone: (other) => new Promise((resolve) => void closes.set(other, resolve)) })) as [NameKeeper, NameKeeper, NameKeeper];
    first.keep("Incom");
    await pass(1);
    second.keep("Tide");
    let more = 0;
    const left = () => third.left(() => (more += 1));
    expect(left()).toEqual([]);
    first.keep("Incoming");
    closes.get("a")!();
    await pass(1);
    expect([left(), more]).toEqual([["Incoming"], 1]);
    second.keep("Low tide");
    closes.get("b")!();
    await pass(1);
    // The latest first.
    expect([left(), more]).toEqual([["Low tide", "Incoming"], 2]);
    third.keep("Incoming tide");
    third.keep();
    third.held("Low tide")();
    await pass(1);
    third.aside("High tide");
    expect(left()).toEqual(["High tide", "Incoming"]);
    third.held("High tide")();
    third.held("Incoming")();
    expect([left(), onDisk()]).toEqual([[], ""]);
  });
});

describe("two names of one page", () => {
  it("are both there until each is done with, and are both offered once the page is gone", async () => {
    const page = nameKeeper(drafts, () => "D-1", PAGE);
    page.keep("Tide");
    expect(page.keep("Quay", "Tide")).toBe(true);
    expect((await nameIn(newStore())).toSorted()).toEqual(["Quay", "Tide"]);
    // The one before stays where there is no room for another, and goes once there is.
    storage.room = onDisk().length / 2;
    expect(page.keep("A longer quay", "Tide")).toBe(false);
    expect((await nameIn(newStore())).toSorted()).toEqual(["Quay", "Tide"]);
    storage.room = Infinity;
    expect(page.keep("A longer quay yet")).toBe(true);
    expect(await nameIn(newStore())).toEqual(["A longer quay yet"]);
    page.keep();
    expect(onDisk()).toBe("");
  });
});

describe("what two pages write at the same moment", () => {
  it("is told of only where the browser knows which pages are gone", () => {
    const told: boolean[] = [];
    const stops = [true, false].map((sure) => nameKeeper(drafts, () => "D-1", { ...PAGE, sure: () => sure }).watch(() => void told.push(sure)));
    nameKeeper(drafts, () => "D-1", PAGE).keep("Tide");
    expect(told).toEqual([true]);
    for (const stop of stops) stop();
    nameKeeper(drafts, () => "D-1", PAGE).keep("High tide");
    expect(told).toEqual([true]);
  });

  it("is kept, both the names of one Doc", async () => {
    const [one, two] = both().map((store, at) => nameKeeper(store, () => "D-1", { ...PAGE, id: () => `page ${at}`, gone: async () => undefined })) as [NameKeeper, NameKeeper];
    for (const text of ["T", "Ti", "Tide"]) {
      one.keep(text);
      two.keep(`${text} two`);
    }
    await pass(1);
    expect((await nameIn(newStore())).toSorted()).toEqual(["Tide", "Tide two"]);
    // Neither does one take the other's away when it is done with its own.
    one.keep();
    expect(await nameIn(newStore())).toEqual(["Tide two"]);
    two.keep();
    expect(onDisk()).toBe("");
  });

  it("is not taken away by one that still reads the name before", async () => {
    const page = nameKeeper(drafts, () => "D-1", PAGE);
    page.keep("Tide");
    const late = nameKeeper(both()[0], () => "D-1", { ...PAGE, id: () => "two", gone: async () => undefined });
    late.left(() => undefined);
    page.keep("Tide at nine");
    await pass();
    expect(late.left(() => undefined)).toEqual(["Tide"]);
    late.held("Tide")();
    expect([late.left(() => undefined), await nameIn(newStore())]).toEqual([[], ["Tide at nine"]]);
  });

  it("is kept, both the words of Docs that are not made yet", async () => {
    const on = server();
    const [one, two] = both().map((store) => open(on, { store }).doc) as [NewDoc, NewDoc];
    for (const text of ["T", "Ti", "Tide"]) {
      typed(one, text);
      typed(two, "", `${text} two`);
    }
    expect(kept().map(({ title, content }) => `${title}${content}`).toSorted()).toEqual(["Tide", "Tide two"]);
  });

  it("is kept once there is room for it", () => {
    const draft = { title: "", home: null, folder: null, sent: false, turn: "k1", at: 1 };
    drafts.set(newDocKey("a"), { ...draft, content: "One" });
    storage.room = onDisk().length;
    drafts.set(newDocKey("b"), { ...draft, content: "Longer" });
    expect([drafts.persisted(newDocKey("a")), drafts.persisted(newDocKey("b")), kept()]).toMatchObject([true, false, [{ content: "One" }]]);
    storage.room = Infinity;
    drafts.set(newDocKey("a"), { ...draft, content: "One." });
    expect([drafts.persisted(newDocKey("b")), kept().map(({ content }) => content).toSorted()]).toEqual([true, ["Longer", "One."]]);
  });
});

describe("the words of Docs that were not made", () => {
  it("are found again, the latest first", () => {
    const draft = { title: "", home: null, folder: null, sent: false, turn: "k1" };
    drafts.set(newDocKey("a"), { ...draft, content: "First", at: 1 });
    drafts.set(newDocKey("b"), { ...draft, content: "Second", at: 2, home: OPS });
    expect(unmadeDocs(newStore(), newDocKey("c")).map(({ draft: { content, home } }) => [content, home?.target])).toEqual([["Second", "#ops"], ["First", undefined]]);
    expect(unmadeDocs(drafts, newDocKey("b"))).toHaveLength(1);
  });

  it("are never read as for everyone when their Home cannot be read", () => {
    storage.setItem(`${DOC_DRAFT_STORAGE_PREFIX}me:NEW:A`, JSON.stringify({ "NEW:A": { title: "x", content: "y", at: 1, sent: false, home: "#ops", folder: null } }));
    expect(unmadeDocs(newStore(), "")).toMatchObject([{ draft: { title: "x", content: "y", home: undefined } }]);
  });
});
