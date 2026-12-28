import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { mergeDocs, type SubmitDocBody, type SubmitDocResponse } from "@pier/shared/protocol";

import { ApiError } from "../api/request.ts";
import { DOC_DRAFT_STORAGE_PREFIX, DOC_EDIT_DRAFT_STORAGE_PREFIX } from "../draftStorage.ts";
import { SESSION_KEY } from "../session.ts";
import { createDocEditDraftStore, type DocEditDraftStore } from "./docEditDrafts.ts";
import { APART, createDocSaver, LATE, LONGEST, LOOKING, REST, startFrom, type DocSaver, type SaverDeps, type SaverHands, type SaverProblem, type SaverView } from "./docSaver.ts";
import { holdsAll } from "./lateSaves.ts";
import { memory } from "./testing.ts";
import { cutDoc, layIn } from "./theirChanges.ts";

/** Paragraphs are written `A/B`, as in the review (T-2148:17). */
const md = (short: string): string => short.split("/").join("\n\n");
const short = (text: string): string => text.trimEnd().split(/\n\n+/).join("/");

/** A Doc on a server that merges by the real rule. */
function fakeDoc(first: string) {
  const versions = [md(first)];
  const answers: ("ok" | "lost" | "late" | ApiError)[] = [];
  const held: (() => void)[] = [];
  const bodies: SubmitDocBody[] = [];
  const comments = new Map<number, "draft" | "published">();
  let settled = false;
  let guide = false;
  let reads: "ok" | "fail" = "ok";
  const write = (content: string): number => versions.push(content);
  function store(body: SubmitDocBody): SubmitDocResponse {
    const [theirs, base] = [versions.at(-1) ?? "", versions[body.base_version - 1] ?? ""];
    const both = mergeDocs({ base: cutDoc(base), theirs: cutDoc(theirs), yours: cutDoc(body.content), theirAuthorIds: [], resolutions: body.resolutions });
    if (both.outcome === "conflict") {
      const conflicts = both.conflicts.map((each) => ({ base: each.base, theirs: each.theirs, their_authors: ["max"], yours: each.yours, base_block: each.baseBlock }));
      throw new ApiError(409, "DOC_CONFLICT", "Both changed it.", { version: versions.length, conflicts });
    }
    if (both.outcome !== "merged") throw new Error("Only for agents");
    const changed = both.content !== theirs;
    const merged = changed && body.base_version !== versions.length;
    if (changed && settled && body.reopen !== true) throw new ApiError(409, "DOC_SETTLED", "It is settled.");
    if (changed && guide && body.by_itself === true) throw new ApiError(409, "DOC_IS_GUIDE", "It is a guide.");
    if (changed) {
      settled = false;
      write(both.content);
    }
    if (body.publish_drafts === true) for (const number of body.drafts ?? comments.keys()) comments.set(number, "published");
    return { doc: { version: versions.length }, changed, merged, kept: [], published: [] } as unknown as SubmitDocResponse;
  }
  return {
    bodies,
    comments,
    write: (text: string) => write(md(text)),
    now: () => ({ version: versions.length, content: versions.at(-1) ?? "" }),
    reads: () => versions.map(short),
    settle: () => { settled = true; },
    guide: () => { guide = true; },
    failReads: (fail: boolean) => { reads = fail ? "fail" : "ok"; },
    /** What becomes of the next saves: stored but unheard, or not arrived yet. */
    next: (...what: (typeof answers)[number][]) => answers.push(...what),
    /** The saves that were still on their way arrive. */
    arrive: () => held.splice(0).forEach((each) => each()),
    async submit(body: SubmitDocBody): Promise<SubmitDocResponse> {
      bodies.push(body);
      const what = answers.shift() ?? "ok";
      if (what instanceof ApiError) throw what;
      if (what === "late") {
        return new Promise((resolve, reject) => held.push(() => {
          try { resolve(store(body)); } catch (error) { reject(error); }
        }));
      }
      const answer = store(body);
      if (what === "lost") throw new ApiError(0, "SERVER_UNREACHABLE", "No answer.");
      return answer;
    },
    async read() {
      if (reads === "fail") throw new ApiError(0, "SERVER_UNREACHABLE", "No answer.");
      return { version: versions.length, content: versions.at(-1) ?? "" };
    },
  };
}

/** An editor with a cursor at the end of the paragraph `at`. */
function fakeEditor(saver: () => DocSaver, first: string) {
  let text = md(first);
  let at = 0;
  let composing = false;
  const cursor = (): number => text.split("\n\n").slice(0, at + 1).join("\n\n").length;
  const hands: SaverHands = {
    composing: () => composing,
    fit(base, theirs) {
      if (composing) return undefined;
      const laid = layIn(base, theirs, text, { from: cursor(), to: cursor() });
      return laid && { from: text, next: laid.text, lay: () => { text = laid.text; } };
    },
    put: (next) => { text = next; },
  };
  return {
    hands,
    text: () => short(text),
    write(next: string, paragraph = next.split("/").length - 1) {
      text = md(next);
      at = paragraph;
      saver().change(text);
    },
    move(paragraph: number) {
      at = paragraph;
      saver().again();
    },
    compose: (now: boolean) => { composing = now; },
  };
}

let storage: ReturnType<typeof memory>;
let drafts: DocEditDraftStore;
let online: boolean;
let guide: boolean;
let ended: { problem: SaverProblem | undefined; text: string; kept: boolean }[];
const newStore = () => createDocEditDraftStore({ actorId: "me", sessionKey: "key", storage });

function open(doc: ReturnType<typeof fakeDoc>, { store = drafts, resume = false } = {}) {
  const kept = resume ? store.get("D-1") : undefined;
  const start = startFrom(kept, doc.now());
  if (kept !== undefined && start.draft === undefined) store.clear("D-1", kept);
  const deps: SaverDeps = {
    submit: (body) => doc.submit(body),
    read: () => doc.read(),
    comments: async () => [...doc.comments].map(([number, state]) => ({ number, state })),
    canSend: () => online,
    byHand: () => guide,
    onStored: () => undefined,
    onEnd: (problem, text, still) => ended.push({ problem, text, kept: still }),
  };
  const saver: DocSaver = createDocSaver(store, "D-1", start, deps);
  const editor = fakeEditor(() => saver, short(start.text));
  saver.attach(editor.hands);
  return { saver, editor, deps };
}

/** The browser gives up on a save that the server has yet to get. */
const cut = (deps: SaverDeps): SaverDeps => ({ ...deps, submit: (body) => (void deps.submit(body), Promise.reject(new ApiError(0, "SERVER_UNREACHABLE", "Too slow."))) });
const take = (side: "theirs" | "yours", { problem }: SaverView) =>
  problem?.kind === "unsure" ? problem.conflicts.map(({ theirs, yours, base_block }) => ({ theirs, yours, base_block, take: side })) : [];

const pass = (ms: number) => vi.advanceTimersByTimeAsync(ms);

/** `A/X` is on its way, the writer undid it, and the Doc was seen as they want it. */
async function undone() {
  const doc = fakeDoc("A");
  const { saver, editor, deps } = open(doc);
  doc.next("late");
  saver.setDeps(cut(deps));
  editor.write("A/X");
  await pass(REST);
  editor.write("A");
  await pass(REST);
  expect(saver.view()).toMatchObject({ unsaved: false, problem: undefined });
  saver.setDeps(deps);
  return { doc, saver, editor };
}

beforeEach(() => {
  vi.useFakeTimers({ now: Date.UTC(2026, 11, 27) });
  storage = memory(new Map([[SESSION_KEY, "key"]]));
  drafts = newStore();
  online = true;
  guide = false;
  ended = [];
});
afterEach(() => vi.useRealTimers());

describe("when a Doc saves itself", () => {
  it("waits for a rest, keeps saves apart, and does not wait forever for a rest", async () => {
    const doc = fakeDoc("A");
    const { saver, editor } = open(doc);
    editor.write("A/X");
    expect(drafts.get("D-1")).toEqual({ baseVersion: 1, content: md("A/X") });
    await pass(REST - 1);
    expect(doc.bodies).toHaveLength(0);
    await pass(1);
    expect(doc.bodies).toEqual([{ base_version: 1, content: md("A/X"), publish_drafts: false, by_itself: true }]);
    expect(drafts.get("D-1")).toBeUndefined();
    expect(saver.view()).toMatchObject({ unsaved: false, saved: true, late: false, base: 2 });

    editor.write("A/XY");
    await pass(REST);
    expect(doc.bodies).toHaveLength(1);
    await pass(APART);
    expect(doc.reads()).toEqual(["A", "A/X", "A/XY"]);

    await pass(APART);
    for (let typed = 0; typed < LONGEST + 1_000; typed += 1_000) {
      editor.write(`A/XY${"z".repeat(typed / 1_000)}`);
      await pass(1_000);
    }
    expect(doc.bodies).toHaveLength(3);
  });

  it("sends at once when the writer leaves or asks, and nothing when there is nothing new", async () => {
    const doc = fakeDoc("A");
    const { saver, editor } = open(doc);
    editor.write("A/X");
    saver.now();
    await pass(0);
    editor.write("A/XY");
    saver.detach();
    await pass(0);
    expect(doc.reads()).toEqual(["A", "A/X", "A/XY"]);
    saver.now();
    // Room to write in is no text.
    saver.change(md("A/XY/"));
    await pass(LATE);
    expect(doc.bodies).toHaveLength(2);
    expect(drafts.get("D-1")).toBeUndefined();
    saver.leave();
    expect(ended).toMatchObject([{ problem: undefined, text: md("A/XY/") }]);
  });

  it("waits for a rest again when the writer comes back after leaving the text", async () => {
    const doc = fakeDoc("A");
    const { saver, editor } = open(doc);
    saver.detach();
    await pass(APART);
    saver.attach(editor.hands);
    editor.write("A/X");
    await pass(REST - 1);
    expect(doc.bodies).toHaveLength(0);
    await pass(1);
    expect(doc.reads()).toEqual(["A", "A/X"]);
  });

  it("does not send while an input method composes, or while it is offline", async () => {
    const doc = fakeDoc("A");
    const { saver, editor } = open(doc);
    editor.compose(true);
    editor.write("A/ni");
    await pass(LATE);
    expect(doc.bodies).toHaveLength(0);
    expect(saver.view().late).toBe(true);
    editor.compose(false);
    editor.write("A/你");
    await pass(REST);
    expect(doc.reads()).toEqual(["A", "A/你"]);

    online = false;
    editor.write("A/你好");
    await pass(APART + LATE);
    expect(doc.bodies).toHaveLength(1);
    expect(drafts.get("D-1")).toEqual({ baseVersion: 2, content: md("A/你好") });
    online = true;
    saver.again();
    await pass(REST);
    expect(doc.reads()).toEqual(["A", "A/你", "A/你好"]);
  });

  it("writes what it sends into the draft before it goes, and is not clean while that is on its way", async () => {
    const doc = fakeDoc("A");
    doc.next("late");
    const { saver, editor } = open(doc);
    editor.write("A/X");
    await pass(REST);
    const sent = { baseVersion: 1, content: md("A/X"), at: Date.now(), base: "A" };
    expect(newStore().get("D-1")).toEqual({ baseVersion: 1, content: md("A/X"), sent });
    // Undone meanwhile: the Doc will still hold it.
    editor.write("A");
    expect(drafts.get("D-1")).toEqual({ baseVersion: 1, content: "A", sent });
    expect(saver.view().unsaved).toBe(true);
    doc.arrive();
    await pass(APART);
    expect(doc.reads()).toEqual(["A", "A/X", "A"]);
    expect(saver.view().unsaved).toBe(false);
    expect(drafts.get("D-1")).toBeUndefined();
  });

  it("says when the browser cannot hold the words either", async () => {
    const doc = fakeDoc("A");
    const { saver, editor } = open(doc);
    storage.full = true;
    online = false;
    editor.write("A/X");
    expect(saver.view()).toMatchObject({ unsaved: true, kept: false });
  });

  it.each([
    // Not a byte more than the words themselves take, and nothing at all.
    { room: "for the words", kept: { content: md("A/X"), sent: { content: md("A/X") } } },
    { room: "for nothing", kept: undefined },
  ])("does not leave words that went as unsent ones when the browser has room $room", async ({ kept }) => {
    const doc = fakeDoc("A");
    const first = open(doc);
    const another = kept === undefined ? undefined : { baseVersion: 1, content: "Another" };
    if (another !== undefined) drafts.set("D-2", another);
    first.editor.write("A/X");
    if (kept === undefined) storage.full = true;
    else storage.room = storage.getItem(`${DOC_DRAFT_STORAGE_PREFIX}me:EDIT:D-1`)?.length ?? 0;
    doc.write("A/Y");
    doc.next("lost");
    await pass(REST);
    expect(doc.reads().at(-1)).toBe("A/Y/X");
    first.saver.leave();
    drafts.dispose({ clearPersisted: false });
    [storage.full, storage.room] = [false, Infinity];
    if (kept === undefined) expect(newStore().get("D-1")).toBeUndefined();
    else expect(newStore().get("D-1")).toMatchObject(kept);
    expect(newStore().get("D-2")).toEqual(another);
    const again = open(doc, { store: newStore(), resume: true });
    await pass(LATE);
    expect(doc.bodies).toHaveLength(1);
    expect(again.saver.view().problem?.kind).toBe(kept === undefined ? undefined : "unsure");
    // What went stays known once there is more to keep.
    if (kept === undefined) return;
    again.editor.write("A/XZ");
    expect(again.saver.view().problem?.kind).toBe("unsure");
    expect(newStore().get("D-1")).toMatchObject({ content: md("A/XZ"), sent: { content: md("A/X") } });
  });

  it("sends nothing while the browser can neither note that nor let go of the words as unsent", async () => {
    const doc = fakeDoc("A");
    const other = { baseVersion: 1, content: "Other" };
    // From a page before, which kept all in one: the other one is not this one's to remove.
    storage.setItem(`${DOC_EDIT_DRAFT_STORAGE_PREFIX}me`, JSON.stringify({ "D-1": { base_version: 1, content: md("A/X"), sent: false }, "D-2": { base_version: 1, content: "Other", sent: false } }));
    storage.full = true;
    const first = open(doc, { resume: true });
    expect(first.editor.text()).toBe("A/X");
    first.editor.write("A/X");
    doc.write("A/Y");
    doc.next("lost");
    await pass(LATE);
    expect(doc.bodies).toHaveLength(0);
    expect(first.saver.view()).toMatchObject({ unsaved: true, kept: false, problem: { kind: "refused" } });
    first.saver.leave();
    drafts.dispose({ clearPersisted: false });
    storage.full = false;

    const store = newStore();
    expect(store.get("D-2")).toEqual(other);
    const again = open(doc, { store, resume: true });
    await pass(LATE);
    expect(doc.reads().at(-1)).toBe("A/Y/X");
    again.saver.goOn();
    await pass(LATE);
    expect(doc.reads().at(-1)).toBe("A/Y/X");
  });

  it.each(["drops the draft", "goes on with it"])("tells a window from before an upgrade when a new one %s, before it saves that by itself", async (what) => {
    const doc = fakeDoc("A");
    // It keeps all in one item, and goes on doing so.
    storage.setItem(`${DOC_EDIT_DRAFT_STORAGE_PREFIX}me`, JSON.stringify({ "D-1": { base_version: 1, content: md("A/X"), sent: false }, "D-2": { base_version: 1, content: "Other", sent: false } }));
    const old = open(doc, { resume: true });
    old.editor.write("A/X/W");
    await pass(REST / 2);
    const store = newStore();
    const kept = store.get("D-1")!;
    expect(kept.content).toBe(md("A/X/W"));
    if (what === "drops the draft") store.clear("D-1", kept);
    else open(doc, { store, resume: true }).editor.write("A/X/WZ");
    old.saver.check();
    expect(old.saver.view().problem).toEqual({ kind: "taken" });
    await pass(LATE);
    expect(doc.reads()).toEqual(what === "drops the draft" ? ["A"] : ["A", "A/X/WZ"]);
    expect(newStore().get("D-1")).toBeUndefined();
    expect(newStore().get("D-2")?.content).toBe("Other");
  });

  it("goes on by itself once the browser can be written again", async () => {
    const doc = fakeDoc("A");
    storage.setItem(`${DOC_EDIT_DRAFT_STORAGE_PREFIX}me`, JSON.stringify({ "D-1": { base_version: 1, content: md("A/X"), sent: false }, "D-2": { base_version: 1, content: "Other", sent: false } }));
    const { saver, editor } = open(doc, { resume: true });
    storage.full = true;
    editor.write("A/X");
    await pass(LATE);
    expect(doc.bodies).toHaveLength(0);
    storage.full = false;
    saver.goOn();
    await pass(REST);
    expect(doc.reads().at(-1)).toBe("A/X");
    expect(saver.view()).toMatchObject({ unsaved: false, problem: undefined });
  });

  it("leaves alone what another window wrote after this one had no room", async () => {
    const doc = fakeDoc("A");
    const first = open(doc);
    first.editor.write("A/X");
    storage.room = storage.getItem(`${DOC_DRAFT_STORAGE_PREFIX}me:EDIT:D-1`)?.length ?? 0;
    doc.next("late");
    await pass(REST);

    const store = newStore();
    expect(store.get("D-1")?.sent).toBeDefined();
    storage.room = Infinity;
    const second = open(doc, { store, resume: true });
    second.editor.write("A/XZ");
    expect(newStore().get("D-1")?.content).toBe(md("A/XZ"));
    second.saver.leave();
    store.dispose({ clearPersisted: false });

    doc.arrive();
    await pass(REST);
    expect(doc.reads().at(-1)).toBe("A/X");
    expect(newStore().get("D-1")?.content).toBe(md("A/XZ"));
    // What is written in the first one now is not that draft.
    first.editor.write("A/X/W");
    expect(first.saver.view().problem).toEqual({ kind: "taken" });
    expect(newStore().get("D-1")?.content).toBe(md("A/XZ"));
  });

  it.each([{ room: 120, kept: false }, { room: Infinity, kept: true }])("does not take another window's draft for its own words, in a browser with room for $room", async ({ room, kept }) => {
    const doc = fakeDoc("A");
    const { saver, editor } = open(doc);
    const long = "Long".repeat(80);
    storage.room = room;
    editor.write(long);
    doc.write("A2");
    await pass(REST);
    expect(saver.view()).toMatchObject({ kept, problem: { kind: "conflict" } });
    const other = { baseVersion: 2, content: "B" };
    newStore().set("D-1", other);
    // Without another word written here.
    if (kept) saver.check();
    else await pass(LATE);
    expect(saver.view()).toMatchObject({ unsaved: true, kept: false, problem: { kind: "taken" } });
    expect(saver.text()).toBe(long);
    saver.leave();
    expect(ended).toEqual([{ problem: { kind: "taken" }, text: long, kept: false }]);
    expect(newStore().get("D-1")).toEqual(other);
  });

  it("does not take a browser without a draft for one that keeps a first paste it refused", async () => {
    const doc = fakeDoc("A");
    const first = open(doc);
    const other = open(doc, { store: newStore() });
    other.editor.write("A/B");
    first.editor.write("A/Paste");
    expect(first.saver.view()).toMatchObject({ problem: { kind: "taken" }, kept: false });
    await pass(REST);
    // The other window saved its words: again there is no draft, as before the paste.
    expect(doc.reads()).toEqual(["A", "A/B"]);
    expect(newStore().get("D-1")).toBeUndefined();
    first.saver.check();
    expect(first.saver.view()).toMatchObject({ problem: { kind: "taken" }, kept: false });
    first.saver.leave();
    expect(ended).toEqual([{ problem: { kind: "taken" }, text: md("A/Paste"), kept: false }]);
  });

  it("does not take a shorter draft that another window went back to for the words it refused", () => {
    const doc = fakeDoc("A");
    const first = open(doc);
    first.editor.write("A/X");
    const other = open(doc, { store: newStore(), resume: true });
    other.editor.write("A/XB");
    first.editor.write("A/XZ");
    expect(first.saver.view().problem).toEqual({ kind: "taken" });
    other.editor.write("A/X");
    first.saver.check();
    first.saver.leave();
    expect(newStore().get("D-1")?.content).toBe(md("A/X"));
    expect(ended).toEqual([{ problem: { kind: "taken" }, text: md("A/XZ"), kept: false }]);
  });

  it("goes on saving once the page is gone, then ends", async () => {
    const doc = fakeDoc("A");
    doc.next("late");
    const { saver, editor } = open(doc);
    editor.write("A/X");
    await pass(REST);
    editor.write("A/XY");
    saver.leave();
    expect(ended).toEqual([]);
    doc.arrive();
    await pass(0);
    expect(doc.reads()).toEqual(["A", "A/X", "A/XY"]);
    expect(ended).toMatchObject([{ problem: undefined, text: md("A/XY") }]);
  });
});

describe("what others write meanwhile", () => {
  it("keeps what was typed after a save that was merged", async () => {
    const doc = fakeDoc("A/B");
    doc.next("late");
    const { saver, editor } = open(doc);
    editor.write("A1/B", 0);
    await pass(REST);
    doc.write("A/B2");
    editor.write("A12/B", 0);
    doc.arrive();
    await pass(0);
    expect(editor.text()).toBe("A12/B2");
    await pass(APART);
    expect(doc.reads()).toEqual(["A/B", "A/B2", "A1/B2", "A12/B2"]);
    expect(saver.view()).toMatchObject({ unsaved: false, theirs: false });
  });

  it("reads what was stored when nothing new was written, though nothing says it was merged", async () => {
    const doc = fakeDoc("A/M/B");
    doc.next("late");
    const { saver, editor } = open(doc);
    editor.write("A1/M/B", 0);
    await pass(REST);
    doc.write("A1/M/B2");
    doc.arrive();
    await pass(0);
    expect(editor.text()).toBe("A1/M/B2");
    expect(doc.reads()).toHaveLength(2);
    expect(saver.view()).toMatchObject({ base: 2, unsaved: false });
  });

  it("reads again until it knows what was stored, and sends nothing before", async () => {
    const doc = fakeDoc("A/B");
    doc.next("late");
    const { editor } = open(doc);
    editor.write("A1/B", 0);
    await pass(REST);
    doc.write("A/B2");
    doc.failReads(true);
    doc.arrive();
    await pass(0);
    editor.write("A12/B", 0);
    expect(newStore().get("D-1")).toMatchObject({ content: md("A12/B"), sent: { content: md("A1/B"), version: 3 } });
    await pass(LOOKING);
    expect(doc.bodies).toHaveLength(1);
    doc.failReads(false);
    await pass(LATE + REST);
    expect(doc.reads().at(-1)).toBe("A12/B2");
    expect(editor.text()).toBe("A12/B2");
  });

  it("does not go back behind a version that came while it read", async () => {
    const doc = fakeDoc("A/B");
    const { saver, editor, deps } = open(doc);
    const answer = Promise.withResolvers<void>();
    saver.setDeps({ ...deps, read: async () => {
      const then = doc.now();
      await answer.promise;
      return then;
    } });
    editor.write("A/B/X");
    doc.write("A2/B");
    await pass(REST);
    doc.write("A3/B/X");
    saver.seen(doc.now());
    expect(editor.text()).toBe("A/B/X");
    answer.resolve();
    await pass(0);
    expect(editor.text()).toBe("A3/B/X");
    expect(saver.view()).toMatchObject({ base: 4, unsaved: false, theirs: false });
  });

  it("reads it on a page opened again", async () => {
    const doc = fakeDoc("A/B");
    doc.write("A1/B2");
    drafts.set("D-1", { baseVersion: 1, content: md("A12/B"), sent: { baseVersion: 1, content: md("A1/B"), at: Date.now() - 86_400_000, version: 2 } });
    const { editor } = open(doc, { resume: true });
    await pass(0);
    expect(editor.text()).toBe("A12/B2");
    await pass(REST);
    expect(doc.reads()).toEqual(["A/B", "A1/B2", "A12/B2"]);
    expect(drafts.get("D-1")).toBeUndefined();
  });

  it("waits for an input method, and for the cursor to leave a paragraph others changed", async () => {
    const doc = fakeDoc("A/B/C");
    const { saver, editor } = open(doc);
    editor.compose(true);
    doc.write("A/B2/C");
    saver.seen(doc.now());
    expect(editor.text()).toBe("A/B/C");
    expect(saver.view().theirs).toBe(true);
    editor.compose(false);
    editor.move(1);
    expect(editor.text()).toBe("A/B/C");
    editor.move(2);
    expect(editor.text()).toBe("A/B2/C");
    expect(saver.view()).toMatchObject({ theirs: false, unsaved: false, base: 2 });
  });

  it("takes in what others changed under the cursor once a writer without unsaved words leaves", async () => {
    const doc = fakeDoc("A/B");
    const { saver, editor } = open(doc);
    editor.move(1);
    doc.write("A/Bee");
    saver.seen(doc.now());
    expect(editor.text()).toBe("A/B");
    expect(saver.view().base).toBe(1);

    saver.detach();
    expect(saver.view().base).toBe(2);
    expect(short(saver.text())).toBe("A/Bee");
    await pass(LONGEST);
    expect(doc.bodies).toEqual([]);
  });

  it("sends nothing while what was stored does not fit, says so in time, and forces nothing until asked", async () => {
    const doc = fakeDoc("abc def/B");
    doc.next("late");
    const { saver, editor } = open(doc);
    editor.write("abc def/B1", 0);
    await pass(REST);
    doc.write("abc xyz/B");
    editor.write("abc def/B12", 0);
    doc.arrive();
    await pass(LATE);
    expect(saver.view()).toMatchObject({ theirs: true, unsaved: true, late: true, problem: undefined });
    expect(editor.text()).toBe("abc def/B12");
    expect(doc.bodies).toHaveLength(1);
    saver.bringIn();
    expect(editor.text()).toBe("abc xyz/B12");
    await pass(REST);
    expect(doc.reads().at(-1)).toBe("abc xyz/B12");
  });

  it("asks when both changed one place, before or after the save, and stores the choice", async () => {
    const doc = fakeDoc("A/B");
    const { saver, editor } = open(doc);
    editor.write("A1/B", 0);
    doc.write("A2/B");
    await pass(REST);
    const problem = saver.view().problem;
    expect(problem).toMatchObject({ kind: "conflict", conflicts: [{ base: "A", theirs: "A2", yours: "A1" }] });
    await pass(LATE);
    expect(doc.bodies).toHaveLength(1);
    if (problem?.kind !== "conflict") throw new Error("No conflict");
    saver.choose(problem.conflicts.map(({ theirs, yours, base_block }) => ({ theirs, yours, base_block, take: "yours" })));
    await pass(REST);
    expect(doc.reads().at(-1)).toBe("A1/B");

    doc.next("late");
    editor.write("A1/B1", 1);
    await pass(APART);
    doc.write("A3/B");
    editor.write("A4/B1", 0);
    doc.arrive();
    await pass(0);
    const here = saver.view().problem;
    expect(here).toMatchObject({ kind: "conflict", conflicts: [{ base: "A1", theirs: "A3", yours: "A4" }] });
    if (here?.kind !== "conflict") throw new Error("No conflict");
    saver.choose(here.conflicts.map(({ theirs, yours, base_block }) => ({ theirs, yours, base_block, take: "theirs" })));
    expect(editor.text()).toBe("A3/B1");
    await pass(APART);
    expect(doc.now().content).toBe(md("A3/B1"));
    expect(saver.view()).toMatchObject({ unsaved: false, problem: undefined });
  });
});

describe("a save without an answer", () => {
  it("is read, and never sent again, when it did arrive", async () => {
    const doc = fakeDoc("A");
    doc.next("lost");
    const { saver, editor } = open(doc);
    editor.write("A/X");
    await pass(REST + 2_000);
    expect(saver.view()).toMatchObject({ unsaved: false, problem: undefined, base: 2 });
    await pass(LOOKING);
    expect(doc.bodies).toHaveLength(1);
    // The words are there, but that save could still be on its way: another window may have stored the same.
    expect(newStore().get("D-1")).toMatchObject({ content: md("A/X"), sent: { content: md("A/X") } });
    editor.write("A/XZ");
    await pass(LATE);
    expect(doc.bodies).toHaveLength(1);
    expect(saver.view().problem).toEqual({ kind: "unsure", conflicts: [] });
    saver.goOn();
    await pass(REST);
    expect(doc.reads()).toEqual(["A", "A/X", "A/XZ"]);
    expect(drafts.get("D-1")).toBeUndefined();
  });

  it.each([
    // Someone else's paragraph came to the same spot first.
    { sent: "A/X", later: "A/XZ", before: "A/Y", ends: "A/Y/XZ" },
    { sent: "A/X", later: "A/X/Z", before: undefined, ends: "A/X/Z" },
  ])("goes on from what a slow save became: $sent, then $later", async ({ sent, later, before, ends }) => {
    const doc = fakeDoc("A");
    doc.next("late");
    const { saver, editor } = open(doc);
    editor.write(sent);
    await pass(REST);
    if (before !== undefined) doc.write(before);
    editor.write(later);
    doc.arrive();
    await pass(APART);
    expect(short(doc.now().content)).toBe(ends);
    expect(saver.view().unsaved).toBe(false);
  });

  it("does not double a paragraph stored beside another's", async () => {
    const doc = fakeDoc("A");
    const { saver, editor } = open(doc);
    editor.write("A/X");
    doc.write("A/Y");
    doc.next("lost");
    await pass(REST);
    expect(doc.reads().at(-1)).toBe("A/Y/X");
    await pass(LOOKING);
    // Every word is there: only what the other wrote comes in.
    expect(saver.view()).toMatchObject({ unsaved: false, saved: true, problem: undefined, base: 3 });
    expect(editor.text()).toBe("A/Y/X");
    editor.write("A/Y/XZ");
    await pass(LATE);
    expect(doc.bodies).toHaveLength(1);
    expect(saver.view().problem).toEqual({ kind: "unsure", conflicts: [] });
    saver.goOn();
    await pass(REST);
    expect(doc.reads()).toEqual(["A", "A/Y", "A/Y/X", "A/Y/XZ"]);
  });

  it("does not send words again that someone changed since", async () => {
    const doc = fakeDoc("A");
    doc.next("lost");
    const { saver, editor } = open(doc);
    editor.write("A/X");
    await pass(REST);
    doc.write("A/XY");
    await pass(LOOKING);
    expect(doc.reads()).toEqual(["A", "A/X", "A/XY"]);
    // Whether X became XY, or never came, is not to be told. Nothing goes before that is chosen.
    expect(saver.view().problem).toMatchObject({ kind: "unsure", conflicts: [{ theirs: "XY", yours: "X" }] });
    saver.goOn();
    await pass(LATE);
    expect(saver.view().problem).toMatchObject({ kind: "unsure", conflicts: [{ theirs: "XY", yours: "X" }] });
    expect(doc.bodies).toHaveLength(1);
    saver.discard();
    await pass(LATE);
    expect(editor.text()).toBe("A/XY");
    expect(doc.bodies).toHaveLength(1);
    expect(saver.view()).toMatchObject({ unsaved: false, problem: undefined });
  });

  it("does not take a Doc without the words for a save that failed", async () => {
    const doc = fakeDoc("A");
    doc.next("late");
    const { saver, editor, deps } = open(doc);
    const submit = deps.submit.bind(deps);
    saver.setDeps({ ...deps, submit: (body) => (void submit(body), Promise.reject(new ApiError(0, "SERVER_UNREACHABLE", "Too slow."))) });
    editor.write("A/X");
    await pass(REST);
    editor.write("A/XZ");
    await pass(LOOKING * 2);
    expect(doc.bodies).toHaveLength(1);
    expect(saver.view().problem).toMatchObject({ kind: "unsure" });
    doc.arrive();
    expect(doc.reads()).toEqual(["A", "A/X"]);
    saver.setDeps(deps);
    saver.goOn();
    await pass(REST);
    expect(doc.reads()).toEqual(["A", "A/X", "A/XZ"]);
  });

  it("is known to a page opened again, which reads first and sends nothing by itself", async () => {
    const doc = fakeDoc("A");
    doc.next("lost");
    const first = open(doc);
    first.editor.write("A/X");
    await pass(REST);
    first.editor.write("A/XZ");
    drafts.dispose({ clearPersisted: false });

    const again = open(doc, { store: newStore(), resume: true });
    await pass(LOOKING);
    expect(doc.bodies).toHaveLength(1);
    expect(again.saver.view().problem).toEqual({ kind: "unsure", conflicts: [] });
    again.saver.goOn();
    await pass(REST);
    expect(doc.reads()).toEqual(["A", "A/X", "A/XZ"]);
  });

  it.each([
    // The save never came, and another wrote the same words somewhere else.
    { first: "A/B", mine: "A/X/B", theirs: "A/B/X", conflicts: [{ theirs: "", yours: "X" }] },
    // Each took out another of two that are alike.
    { first: "A/X/B/X", mine: "A/B/X", theirs: "A/X/B", conflicts: [{ theirs: "X", yours: "" }] },
  ])("is not taken for stored where the Doc has the same words in another place: $mine, then $theirs", async ({ first, mine, theirs, conflicts }) => {
    const doc = fakeDoc(first);
    const { saver, editor, deps } = open(doc);
    saver.setDeps({ ...deps, submit: () => Promise.reject(new ApiError(0, "SERVER_UNREACHABLE", "Offline.")) });
    editor.write(mine);
    await pass(REST);
    doc.write(theirs);
    await pass(LOOKING * 2);
    expect(editor.text()).toBe(mine);
    expect(newStore().get("D-1")?.content).toBe(md(mine));
    expect(saver.view()).toMatchObject({ unsaved: true, problem: { kind: "unsure", conflicts } });
    const { problem } = saver.view();
    if (problem?.kind !== "unsure") throw new Error("Not asked");
    saver.setDeps(deps);
    saver.choose(problem.conflicts.map(({ theirs: there, yours, base_block }) => ({ theirs: there, yours, base_block, take: "yours" })));
    await pass(REST);
    expect(doc.reads().at(-1)).toBe(first === "A/B" ? "A/X/B/X" : "A/B");
    expect(saver.view()).toMatchObject({ unsaved: false, problem: undefined });
  });

  it.each([
    { away: 86_400_000, before: undefined, ends: "A/XZ" },
    // Someone else's paragraph came to the same spot first.
    { away: 0, before: "A/Y", ends: "A/Y/XZ" },
  ])("is not forgotten by a page opened again after $away ms, which puts only the later words in", async ({ away, before, ends }) => {
    const doc = fakeDoc("A");
    doc.next("lost");
    doc.failReads(true);
    const first = open(doc);
    first.editor.write("A/X");
    if (before !== undefined) doc.write(before);
    await pass(REST);
    first.editor.write("A/XZ");
    first.saver.leave();
    drafts.dispose({ clearPersisted: false });
    await pass(away);
    doc.failReads(false);

    const again = open(doc, { store: newStore(), resume: true });
    await pass(LATE);
    expect(doc.bodies).toHaveLength(1);
    expect(again.saver.view().problem).toEqual({ kind: "unsure", conflicts: [] });
    again.saver.goOn();
    await pass(REST);
    expect(doc.reads().at(-1)).toBe(ends);
    expect(again.editor.text()).toBe(ends);
  });

  it("asks, without its old text, which of the whole to keep", async () => {
    const doc = fakeDoc("A");
    drafts.set("D-1", { baseVersion: 1, content: md("A/XZ"), sent: { baseVersion: 1, content: md("A/X"), at: Date.now() } });
    doc.write("A/Y/X");
    const { saver } = open(doc, { resume: true });
    await pass(LOOKING);
    expect(saver.view().problem).toMatchObject({ kind: "unsure", conflicts: [{ theirs: md("A/Y/X"), yours: md("A/XZ") }] });
    expect(doc.bodies).toHaveLength(0);
  });

  it("starts from the Doc as it is once every word was seen in it, and still asks before later words", async () => {
    const doc = fakeDoc("A");
    doc.next("lost");
    const first = open(doc);
    first.editor.write("A/X");
    await pass(LATE);
    expect(first.saver.view()).toMatchObject({ unsaved: false, saved: true });
    first.saver.leave();
    doc.write("A/XY");

    const again = open(doc, { resume: true });
    expect(again.editor.text()).toBe("A/XY");
    await pass(LATE);
    expect(again.saver.view()).toMatchObject({ unsaved: false, problem: undefined, base: 3 });
    again.editor.write("A/XY/Z");
    expect(drafts.get("D-1")?.sent?.there).toBeUndefined();
    await pass(LATE);
    expect(doc.bodies).toHaveLength(1);
    expect(again.saver.view().problem).toEqual({ kind: "unsure", conflicts: [] });
    again.saver.goOn();
    await pass(REST);
    expect(doc.reads().at(-1)).toBe("A/XY/Z");
  });

  it.each([
    // One X would do for both of those that were sent.
    { first: "A/B/C/D", mine: "A/X/B/C/X/D", theirs: "A/C/X/B/D" },
    // Only a blank line was sent.
    { first: "A/- one\n- two/B", mine: "A/- one/- two/B", theirs: "A/- one\n- two/B2" },
  ])("is not taken for stored where only part of it could be there: $mine, then $theirs", async ({ first, mine, theirs }) => {
    const doc = fakeDoc(first);
    const { saver, editor, deps } = open(doc);
    saver.setDeps({ ...deps, submit: () => Promise.reject(new ApiError(0, "SERVER_UNREACHABLE", "Offline.")) });
    editor.write(mine, 0);
    await pass(REST);
    doc.write(theirs);
    await pass(LATE);
    expect(saver.view()).toMatchObject({ unsaved: true, problem: { kind: "unsure" } });
    expect(editor.text()).toBe(mine);
  });

  describe("that comes after its writer took it back", () => {
    const asked = { unsaved: true, problem: { kind: "unsure", conflicts: [{ theirs: "X", yours: "" }] } };

    it.each([{ side: "yours", ends: "A" }, { side: "theirs", ends: "A/X" }] as const)("asks which to keep, and keeps $side", async ({ side, ends }) => {
      const { doc, saver, editor } = await undone();
      doc.arrive();
      saver.seen(doc.now());
      await pass(LATE);
      expect(saver.view()).toMatchObject(asked);
      expect([editor.text(), doc.bodies.length]).toEqual(["A", 1]);
      saver.choose(take(side, saver.view()));
      await pass(REST);
      expect(saver.view()).toMatchObject({ unsaved: false, problem: undefined });
      expect([editor.text(), doc.reads().at(-1)]).toEqual([ends, ends]);
      // Said once: what others write from here on just comes in.
      doc.write(`${ends}/Y`);
      saver.seen(doc.now());
      expect([saver.view().problem, editor.text()]).toEqual([undefined, `${ends}/Y`]);
    });

    it("lets in what others write meanwhile, and asks all the same once it comes", async () => {
      const { doc, saver, editor } = await undone();
      doc.write("Y/A");
      saver.seen(doc.now());
      expect([saver.view().unsaved, editor.text()]).toEqual([false, "Y/A"]);
      doc.arrive();
      expect(doc.reads().at(-1)).toBe("Y/A/X");
      saver.seen(doc.now());
      expect(saver.view()).toMatchObject(asked);
      saver.choose(take("yours", saver.view()));
      await pass(REST);
      expect([editor.text(), doc.reads().at(-1)]).toEqual(["Y/A", "Y/A"]);
    });

    it("asks also once someone changed it", async () => {
      const { doc, saver, editor } = await undone();
      doc.arrive();
      doc.write("A/X2");
      saver.seen(doc.now());
      expect(saver.view()).toMatchObject({ unsaved: true, problem: { kind: "unsure", conflicts: [{ theirs: "X2", yours: "" }] } });
      expect(editor.text()).toBe("A");
    });

    it("asks on a page opened again, before and after it was seen", async () => {
      const { doc, saver } = await undone();
      saver.leave();
      expect(ended).toHaveLength(1);
      doc.write("Y/A");
      expect(startFrom(newStore().get("D-1"), doc.now()).text).toBe(md("Y/A"));
      doc.arrive();
      for (const reads of [false, true]) {
        doc.failReads(!reads);
        const again = open(doc, { store: newStore(), resume: true });
        expect(again.saver.view().unsaved).toBe(true);
        doc.failReads(false);
        await pass(LATE);
        expect(again.saver.view()).toMatchObject(asked);
        expect([again.editor.text(), doc.bodies.length]).toEqual(["A", 1]);
      }
    });

    it("asks as well after the writer dropped their words", async () => {
      const doc = fakeDoc("A");
      const { saver, editor, deps } = open(doc);
      doc.next("late");
      saver.setDeps(cut(deps));
      editor.write("A/X");
      await pass(REST + LOOKING * 2);
      saver.discard();
      expect(saver.view()).toMatchObject({ unsaved: false, problem: undefined });
      expect(editor.text()).toBe("A");
      doc.arrive();
      saver.seen(doc.now());
      expect(saver.view()).toMatchObject(asked);
    });

    it("does not ask about what others make of words the writer kept", async () => {
      const doc = fakeDoc("A");
      doc.next("lost");
      const { saver, editor } = open(doc);
      editor.write("A/X");
      await pass(REST + 2_000);
      for (const next of ["A2/X", "A3/X", "A3", "A3/Y"]) {
        doc.write(next);
        saver.seen(doc.now());
        await pass(0);
        expect(saver.view()).toMatchObject({ unsaved: false, problem: undefined });
      }
    });
  });

  it("is looked at again when the server can be reached", async () => {
    const doc = fakeDoc("A");
    doc.next("lost");
    doc.failReads(true);
    const { saver, editor } = open(doc);
    editor.write("A/X");
    await pass(LOOKING * 2);
    expect(saver.view()).toMatchObject({ late: true, problem: { kind: "unsure", conflicts: [] } });
    doc.failReads(false);
    saver.again();
    await pass(0);
    expect(saver.view()).toMatchObject({ unsaved: false, problem: undefined });
  });
});

describe("a save the server refuses", () => {
  it("stops at a settled Doc, and reopens it once for each yes", async () => {
    const doc = fakeDoc("A");
    const { saver, editor } = open(doc);
    editor.write("A/X");
    doc.settle();
    await pass(REST);
    expect(saver.view().problem).toEqual({ kind: "settled" });
    expect(drafts.get("D-1")).toEqual({ baseVersion: 1, content: md("A/X") });
    editor.write("A/XY");
    await pass(LATE);
    expect(doc.bodies).toHaveLength(1);
    saver.goOn();
    await pass(0);
    expect(doc.reads()).toEqual(["A", "A/XY"]);
    doc.settle();
    editor.write("A/XYZ");
    await pass(APART);
    expect(doc.bodies.map((body) => body.reopen)).toEqual([undefined, true, undefined]);
    expect(saver.view().problem).toEqual({ kind: "settled" });
  });

  it("does not keep the yes of a writer who only looked", async () => {
    const doc = fakeDoc("A");
    doc.settle();
    const { saver, editor } = open(doc);
    saver.reopen();
    saver.detach();
    await pass(LATE);
    expect(doc.bodies).toHaveLength(0);
    saver.change(md("A/X"));
    await pass(REST);
    expect(doc.bodies.map((body) => body.reopen)).toEqual([undefined]);
    expect(saver.view().problem).toEqual({ kind: "settled" });
    expect(editor.text()).toBe("A");
  });

  it("does not take the yes along when a save that had it got no answer", async () => {
    const doc = fakeDoc("A");
    doc.settle();
    const { saver, editor } = open(doc);
    saver.reopen();
    editor.write("A/X");
    doc.next(new ApiError(502, "INTERNAL", "Bad gateway"));
    await pass(REST + LOOKING);
    saver.goOn();
    await pass(REST);
    expect(doc.bodies.map((body) => body.reopen)).toEqual([true, undefined]);
    expect(saver.view().problem).toEqual({ kind: "settled" });
  });

  it.each([false, true])("asks nothing about words taken back meanwhile, and publishes what waited, with the page gone: %s", async (gone) => {
    const doc = fakeDoc("A");
    doc.comments.set(1, "draft");
    doc.next("late");
    const { saver, editor } = open(doc);
    editor.write("A1");
    await pass(REST);
    const published = saver.publish([1]);
    editor.write("A");
    if (gone) saver.leave();
    doc.write("A2");
    doc.arrive();
    await pass(REST);
    await published;
    expect(doc.comments.get(1)).toBe("published");
    // With the cursor still in it, what the other wrote waits.
    expect(saver.view()).toMatchObject({ unsaved: !gone, theirs: !gone, problem: undefined });
    expect(doc.reads()).toEqual(["A", "A2"]);
  });

  it("says why, and tries again with the next words", async () => {
    const doc = fakeDoc("A");
    doc.next(new ApiError(400, "INVALID_REQUEST", "Too long."));
    const { saver, editor } = open(doc);
    editor.write("A/X");
    await pass(REST);
    expect(saver.view()).toMatchObject({ unsaved: true, problem: { kind: "refused", message: "Too long." } });
    await pass(LATE);
    expect(doc.bodies).toHaveLength(1);
    editor.write("A/Y");
    await pass(REST);
    expect(doc.reads()).toEqual(["A", "A/Y"]);

    doc.next(new ApiError(429, "INVALID_REQUEST", "Slow down."));
    editor.write("A/Z");
    await pass(APART);
    expect(saver.view().problem).toBeUndefined();
    await pass(APART);
    expect(doc.reads()).toEqual(["A", "A/Y", "A/Z"]);
  });

  it("waits for the writer's word each time once the Doc is a guide", async () => {
    const doc = fakeDoc("A/B");
    const { saver, editor } = open(doc);
    editor.write("A1/B", 0);
    await pass(REST);
    editor.write("A2/B", 0);
    await pass(REST);
    // This one was already to go.
    guide = true;
    await pass(APART);
    expect(saver.view()).toMatchObject({ unsaved: true, problem: { kind: "guide" } });
    doc.write("A1/B2");
    saver.seen(doc.now());
    expect(editor.text()).toBe("A2/B2");
    expect(saver.view().problem).toEqual({ kind: "guide" });
    await expect(saver.publish([])).rejects.toThrow();
    await expect(saver.clean()).rejects.toThrow();
    expect(doc.bodies).toHaveLength(1);
    saver.goOn();
    await pass(0);
    expect(doc.reads().at(-1)).toBe("A2/B2");
    expect(saver.view()).toMatchObject({ unsaved: false, problem: undefined });

    editor.write("A3/B2", 0);
    expect(saver.view().problem).toEqual({ kind: "guide" });
    saver.now();
    editor.write("A4/B2", 0);
    await pass(LATE);
    expect(doc.bodies).toHaveLength(2);
    saver.now();
    await pass(0);
    expect(doc.reads().at(-1)).toBe("A4/B2");

    editor.write("A5/B2", 0);
    guide = false;
    saver.again();
    await pass(APART);
    expect(doc.reads().at(-1)).toBe("A5/B2");
    guide = true;
    editor.write("A6/B2", 0);
    saver.leave();
    await pass(LATE);
    expect(doc.reads().at(-1)).toBe("A5/B2");
    expect(ended).toMatchObject([{ problem: { kind: "guide" }, text: md("A6/B2") }]);
    expect(drafts.get("D-1")?.content).toBe(md("A6/B2"));
  });

  it("waits for the writer when only the server knows that the Doc is a guide, also once the page is gone", async () => {
    const doc = fakeDoc("A");
    const { saver, editor } = open(doc);
    online = false;
    editor.write("A/X");
    saver.leave();
    doc.guide();
    online = true;
    saver.again();
    await pass(APART);
    expect(doc.reads()).toEqual(["A"]);
    expect(ended).toMatchObject([{ problem: { kind: "guide" }, text: md("A/X") }]);

    const again = open(doc, { resume: true });
    await pass(REST);
    expect(again.saver.view().problem).toEqual({ kind: "guide" });
    again.saver.goOn();
    await pass(0);
    expect(doc.reads()).toEqual(["A", "A/X"]);
    again.editor.write("A/XY");
    await pass(LATE);
    expect(doc.bodies).toHaveLength(3);
    expect(again.saver.view().problem).toEqual({ kind: "guide" });
  });

  it("stops when another window wrote the draft", async () => {
    const doc = fakeDoc("A");
    const { saver, editor } = open(doc);
    editor.write("A/X");
    newStore().set("D-1", { baseVersion: 1, content: "Theirs" });
    editor.write("A/XY");
    await pass(LATE);
    expect(saver.view().problem).toEqual({ kind: "taken" });
    expect(doc.bodies).toHaveLength(0);
    saver.leave();
    expect(ended).toMatchObject([{ problem: { kind: "taken" }, text: md("A/XY") }]);
    expect(drafts.get("D-1")?.content).toBe("Theirs");
  });
});

describe("publishing comments with words that are not saved", () => {
  it("sends both at once, after the save under way", async () => {
    const doc = fakeDoc("A");
    doc.comments.set(1, "draft");
    doc.next("late");
    const { saver, editor } = open(doc);
    editor.write("A/X");
    await pass(REST);
    editor.write("A/XY");
    const published = saver.publish([1]);
    await pass(0);
    expect(doc.bodies).toHaveLength(1);
    doc.arrive();
    await pass(0);
    await published;
    expect(doc.bodies.map((body) => body.publish_drafts)).toEqual([false, true]);
    expect(doc.reads()).toEqual(["A", "A/X", "A/XY"]);
  });

  it("publishes those that were there when it was asked to, though it waits for the save under way", async () => {
    const doc = fakeDoc("A");
    doc.comments.set(1, "draft");
    doc.next("late");
    const { saver, editor } = open(doc);
    editor.write("A/X");
    await pass(REST);
    const published = saver.publish([1]);
    doc.comments.set(2, "draft");
    doc.arrive();
    await pass(0);
    await published;
    expect(doc.bodies.at(-1)).toMatchObject({ publish_drafts: true, drafts: [1] });
    expect([...doc.comments.values()]).toEqual(["published", "draft"]);
  });

  it("publishes them though the writer left the page during the save before, with or without words since", async () => {
    for (const since of ["A/X", "A/XY"]) {
      const doc = fakeDoc("A");
      doc.comments.set(1, "draft");
      doc.next("late");
      const { saver, editor } = open(doc);
      editor.write("A/X");
      await pass(REST);
      if (since !== "A/X") editor.write(since);
      const published = saver.publish([1]);
      saver.leave();
      doc.arrive();
      await pass(0);
      await published;
      expect(doc.comments.get(1)).toBe("published");
      expect(doc.reads().at(-1)).toBe(since);
      expect(ended.splice(0)).toMatchObject([{ problem: undefined, text: md(since) }]);
    }
  });

  it("does not publish a later comment after a lost answer", async () => {
    const doc = fakeDoc("A");
    doc.comments.set(1, "draft");
    doc.next("lost");
    const { saver, editor } = open(doc);
    editor.write("A/X");
    const published = saver.publish([1]);
    await pass(0);
    doc.comments.set(2, "draft");
    await pass(LATE);
    await published;
    editor.write("A/XY");
    saver.now();
    await pass(0);
    saver.goOn();
    await pass(APART);
    expect(doc.reads()).toEqual(["A", "A/X", "A/XY"]);
    expect([...doc.comments.values()]).toEqual(["published", "draft"]);
  });

  it("says so when it cannot tell", async () => {
    const doc = fakeDoc("A");
    doc.comments.set(1, "draft");
    doc.next(new ApiError(504, "INTERNAL", "Too slow"));
    const { saver, editor } = open(doc);
    editor.write("A/X");
    const published = expect(saver.publish([1])).rejects.toThrow("did not hear");
    await pass(LOOKING);
    await published;
    await expect(saver.publish([1])).rejects.toThrow("not saved yet");
  });
});

describe("whether a Doc holds what a save put in it", () => {
  it.each([
    ["A", "A/X", "A/X", true],
    ["A", "A/X", "A/Y/X", true],
    ["A", "A/X", "A/X/Y", true],
    ["A", "A/X", "A/XY", false],
    ["A/B", "A", "A", true],
    ["A/B/C", "A/C", "A/C/D", true],
    ["A/B/C", "A/B2/C", "A/B2/C/D", true],
    // Others may have changed what it took out.
    ["A/B/C", "A/C", "A/B2/C", false],
    ["A/B/C", "A/X/C", "A/X/B2/C", false],
    ["A/B", "A", "A/B/C", false],
    // Somewhere, but not where the save put it.
    ["A/B", "A/X/B", "A/B/X", false],
    ["A/B", "A/X/B", "X/A/B", false],
    ["A/X/B/X", "A/B/X", "A/X/B", false],
    // Put in there twice, or beside a paragraph the Doc has twice: there is no telling.
    ["A/B", "A/X/B", "A/X/X/B", false],
    ["A/B/A", "A/X/B/A", "A/X/B/A/C", false],
    ["A/X", "A/X/X", "A/X", false],
    // A paragraph beside it was changed since.
    ["A/B", "A/X/B", "A2/X/B", false],
    // Moved.
    ["A/B/C", "B/A/C", "A/B/CD", false],
    ["A/B/M/C", "B/A/M/C", "B/A/M/CD", true],
    // In another order, or fewer than it left.
    ["A/B/C/D", "A/X/B/C/X/D", "A/C/X/B/D", false],
    ["A/B/C/D", "A/X/B/C/X/D", "A/C/X/B/X/D", false],
    ["E/B/D/E", "E/B/D", "A/B/E/D", false],
    ["A/B/X/C", "A/X/B/X/C", "A/X/B/C", false],
    ["D/A", "B/D/A", "B/A/D", false],
    // Blank lines.
    ["- one\n- two/B", "- one/- two/B", "- one\n- two/B2", false],
    ["- one\n- two/B", "- one/- two/B", "- one/- two/B2", true],
    ["- one/B", "- one\n- two/B", "- one/- two/B/C", false],
    ["- one/B", "- one\n- two/B", "- one\n- two/B/C", true],
  ])("%s, sent %s, now %s: %s", (base, sent, now, there) => {
    expect(holdsAll(md(base), md(sent), md(now))).toBe(there);
  });
});
