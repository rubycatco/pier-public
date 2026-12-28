/**
 * A Doc that is written before it is there (T-2148). It is made once there are words and the writer rests, and exactly
 * once: an unknown answer is left to them, since another request could make a second Doc. The words typed meanwhile, and
 * all that follow, are then saved as in any other Doc (`docSaver.ts`), with the same editor over them.
 */

import type { CreateDocBody, DocDto } from "@pier/shared/protocol";

import type { DocEditDraftStore } from "./docEditDrafts.ts";
import { createDocNamer, nameOf, UNTITLED, type DocNamer } from "./docName.ts";
import { createDocSaver, LATE, NO_NOTE, notSaved, refusal, REST, type DocSaver, type SaverDeps, type SaverHands, type SaverProblem, type SaverView } from "./docSaver.ts";
import { nameKeeper } from "./nameKeeper.ts";
import { homeName, sameHome, samePlace, type NewDocDraft, type NewDocDraftStore, type NewDocPlace } from "./newDocDrafts.ts";
import type { Pages } from "./pageLocks.ts";

/** After the server had too much to do. */
const LATER = 10_000;

export interface NewDocDeps {
  create(body: CreateDocBody): Promise<DocDto>;
  /**
   * Whether this window is the first to take this turn (`NewDocDraft.turn`): only that one may ask for the Doc. `holds`
   * says whether the draft is still this window's, for a browser that has nothing better to tell by.
   */
  first(turn: string, holds: () => boolean): Promise<boolean>;
  /** It is there, with this text in it. */
  onMade(doc: DocDto, content: string): void;
  rename(ref: string, name: string): Promise<unknown>;
  /** See `NamerDeps.called`. */
  called(ref: string): Promise<string>;
  readonly pages: Pages;
  /** See `NamerDeps.onLost`. */
  onNameLost(ref: string, name: string, problem: string): void;
}

export interface NewDoc extends DocSaver {
  /** Its number, once it is made. */
  readonly ref: () => string | undefined;
  /** Under which its words are kept in the browser until then. */
  readonly key: () => string;
  readonly namer: DocNamer;
  readonly place: () => NewDocPlace;
  put(place: NewDocPlace): void;
  /** Nothing is written, nor was. */
  readonly blank: () => boolean;
  /** The place can still be changed: nobody was asked to make it. */
  readonly open: () => boolean;
  /** The writer is about to choose who sees it: it is not made for anyone else a moment before. */
  choosing(now: boolean): void;
  /** Goes on with words from another time. */
  resume(key: string, draft: NewDocDraft): void;
  /** Its number, for which it is made now if it has to be, also without a word in it. */
  make(): Promise<string>;
}

/** Why nobody there can be shown the Doc, when that is what is wrong: it is never made for more people than the writer chose. */
function closed({ code }: { readonly code: string }, { home }: NewDocPlace): string | undefined {
  if (!home || (code !== "CONVERSATION_NOT_FOUND" && code !== "CONVERSATION_ARCHIVED")) return undefined;
  return `${home.kind === "dm" ? `Your conversation with ${home.target}` : homeName(home)} ${code === "CONVERSATION_ARCHIVED" ? "is archived" : "is not there any more, or you cannot see it"}.`;
}

const NOWHERE: SaverProblem = { kind: "nowhere" };

export function createNewDoc(drafts: NewDocDraftStore, docDrafts: DocEditDraftStore, newKey: () => string, start: NewDocPlace, initialDeps: SaverDeps, deps: NewDocDeps): NewDoc {
  let saverDeps = initialDeps;
  /** Once it is made. */
  let saver: DocSaver | undefined;
  let made: string | undefined;
  let hands: SaverHands | undefined;
  let key = newKey();
  let turn = newKey();
  let [text, title, place] = ["", "", start];
  let held: NewDocDraft | undefined;
  let problem: SaverProblem | undefined;
  /** It was asked for: `making` until there is an answer. Without one, `unsure` until the writer has it made again. */
  let [making, unsure] = [false, false];
  let [composing, hurry, wanted, away, over] = [false, false, false, false, false];
  /** The writer has left the name's field; it is shown; they are at the Doc's place. */
  let [named, titled, placing] = [false, false, false];
  /** The place was refused, and more words do not change that. */
  let elsewhere = false;
  let [lastInput, notBefore] = [0, 0];
  let since: number | undefined;
  const timers: { due?: ReturnType<typeof setTimeout>; late?: ReturnType<typeof setTimeout> } = {};
  const waiters: ((error?: Error) => void)[] = [];
  const listeners = new Set<() => void>();
  let [shown, stood] = [look(), "open"];

  function stands(): string {
    return saver !== undefined ? "made" : open() ? "open" : "closed";
  }

  /** Nobody was asked to make it. */
  function open(): boolean {
    return saver === undefined && !making && !unsure && problem?.kind !== "taken";
  }

  function written(): boolean {
    return title.trim() !== "" || text.trim() !== "";
  }

  function busy(): boolean {
    return written() || making || unsure || wanted;
  }

  /** What the writer takes along: the name is nowhere else before it is made. */
  function words(): string {
    return saver?.words() ?? [title.trim(), text].filter((part) => part.trim() !== "").join("\n\n");
  }

  function look(): SaverView {
    if (saver !== undefined) return saver.view();
    const unsaved = busy();
    return {
      base: 1,
      baseline: "",
      text: hands === undefined ? text : undefined,
      unsaved,
      saved: false,
      late: unsaved && since !== undefined && Date.now() - since >= LATE,
      kept: !unsaved || kept(),
      theirs: false,
      problem,
    };
  }

  function kept(): boolean {
    return problem?.kind !== "taken" && (held === undefined ? !written() : held.content === text && held.title === title) && drafts.persisted(key) && drafts.holds(key, held);
  }

  function tell(): void {
    if (over) return;
    if (saver === undefined && !making && problem?.kind !== "taken" && !drafts.holds(key, held)) return taken();
    const next = look();
    clearTimeout(timers.late);
    if (saver === undefined && next.unsaved && !next.late && since !== undefined) timers.late = setTimeout(tell, since + LATE - Date.now());
    if (stands() !== stood || (Object.keys(next) as (keyof SaverView)[]).some((name) => next[name] !== shown[name])) {
      [shown, stood] = [next, stands()];
      for (const listener of listeners) listener();
    }
    if (saver !== undefined) return;
    if (problem !== undefined) for (const waiter of waiters.splice(0)) waiter(notSaved());
    if (away && (problem !== undefined || !busy())) end();
  }

  function end(): void {
    over = true;
    clearTimeout(timers.due);
    clearTimeout(timers.late);
    for (const waiter of waiters.splice(0)) waiter(notSaved());
    saverDeps.onEnd(written() ? problem : undefined, words(), kept());
  }

  function keep(): boolean {
    const next = written() ? { title, content: text, ...place, at: lastInput, sent: making || unsure, turn } : undefined;
    if (!drafts.swap(key, held, next)) return false;
    held = next;
    return true;
  }

  function taken(): void {
    problem = { kind: "taken" };
    clearTimeout(timers.due);
    tell();
  }

  function touched(): void {
    if (over) return;
    lastInput = Date.now();
    if (problem?.kind === "taken") return tell();
    if (problem?.kind === "refused" && !elsewhere) problem = undefined;
    since = written() ? (since ?? lastInput) : undefined;
    hurry &&= written();
    // While it is being made, another window may have the draft: once it is there, it takes every word.
    if (!keep() && !making) return taken();
    plan();
    tell();
  }

  /** It is to be made, and nothing is in the way. */
  function ready(): boolean {
    return !over && saver === undefined && !making && problem === undefined && (written() || wanted);
  }

  function plan(): void {
    clearTimeout(timers.due);
    if (!ready()) return;
    if (place.home === undefined) problem = NOWHERE;
    else if (saverDeps.canSend()) timers.due = setTimeout(send, Math.max(hurry || wanted ? 0 : lastInput + REST, notBefore) - Date.now());
  }

  /** The writer is done for now. Without a word that hurries nothing: what comes later has a rest of its own. */
  function soon(): void {
    hurry = written();
    plan();
  }

  function send(): void {
    if (!ready() || !saverDeps.canSend() || !drafts.inUse()) return;
    if (composing || placing || hands?.composing() === true) {
      timers.due = setTimeout(send, 300);
      return;
    }
    void ask();
  }

  async function ask(): Promise<void> {
    const [asked, mine] = [{ title: nameOf(title) || UNTITLED, content: text, ...place, words: written() }, turn];
    [making, hurry, turn] = [true, false, newKey()];
    if (!keep()) return lost();
    // Opened again, the page would offer words for a second Doc, or show them to others.
    if (drafts.misleads(key)) return stop(NO_NOTE, NO_NOTE.message);
    tell();
    if (!(await deps.first(mine, () => drafts.holds(key, held)))) return lost();
    if (!drafts.inUse()) return void (making = false);
    await deps.create({ title: asked.title, content: asked.content, home: asked.home?.id ?? null, ...(asked.folder === null ? {} : { folder: asked.folder }) }).then(
      (doc) => isThere(doc, asked),
      (error: unknown) => {
        const said = refusal(error);
        if (said === undefined) return stop({ kind: "unmade" }, "Pier did not answer, so a Doc without this file may be there already. Look for it in Docs before you attach it again.", asked.words);
        if (said.status === 429) {
          [making, notBefore] = [false, Date.now() + LATER];
          if (!keep()) return taken();
          plan();
          return tell();
        }
        const why = closed(said, asked);
        elsewhere = why !== undefined && written();
        stop({ kind: "refused", message: why === undefined ? said.message : `${why} Choose who can see this Doc, and it is made.` }, why === undefined ? said.message : `${why} Choose who can see this Doc, and attach the file again.`);
      },
    );
  }

  /** Another window has the draft, or has asked for the Doc already. */
  function lost(): void {
    making = false;
    taken();
  }

  /**
   * It was not made, or nobody knows. Without a word there is nothing to go on with: only a file asked for it, and `why` is
   * said there. But a Doc with words the writer took back since (`took`) may be there, and more words must not make another.
   */
  function stop(next: SaverProblem, why: string, took = false): void {
    making = false;
    if (written() || took) [problem, unsure] = [next, next.kind === "unmade"];
    else {
      wanted = false;
      for (const waiter of waiters.splice(0)) waiter(new Error(why));
    }
    if (!keep()) return taken();
    tell();
  }

  function isThere(doc: DocDto, asked: { readonly title: string; readonly content: string }): void {
    [making, unsure, wanted, made] = [false, false, false, doc.ref];
    clearTimeout(timers.late);
    if (held !== undefined) drafts.clear(key, held);
    held = undefined;
    const next = createDocSaver(docDrafts, doc.ref, { base: doc.version, baseline: asked.content, text: asked.content, draft: undefined, saved: true }, saverDeps);
    saver = next;
    deps.onMade(doc, asked.content);
    next.subscribe(tell);
    if (hands !== undefined) next.attach(hands);
    if (text !== asked.content) next.change(text);
    // What was typed over the name meanwhile goes after it.
    namer.seen(asked.title);
    namer.type(title, composing);
    if (!titled) namer.leave();
    else if (named) namer.now();
    for (const waiter of waiters.splice(0)) waiter();
    if (away) next.leave();
    tell();
  }

  const names = nameKeeper(drafts, () => made!, deps.pages);
  const namer = createDocNamer(UNTITLED, {
    // Without a Doc there is no name to change: it goes along when that is made.
    send: (name) => (made === undefined ? Promise.resolve() : deps.rename(made, name)),
    called: () => deps.called(made!),
    keep: (...all) => made === undefined || names.keep(...all),
    left: (more) => (made === undefined ? [] : names.left(more)),
    watch: names.watch,
    aside: names.aside,
    held: names.held,
    onLost: (name, why) => deps.onNameLost(made ?? "", name, why),
  });

  const whenMade = (): Promise<void> =>
    new Promise((resolve, reject) => {
      if (problem !== undefined || over || !saverDeps.canSend()) return reject(saverDeps.canSend() ? notSaved() : new Error("You are offline."));
      waiters.push((error) => (error === undefined ? resolve() : reject(error)));
      soon();
      tell();
    });

  const doc: NewDoc = {
    ref: () => made,
    key: () => key,
    namer: {
      ...namer,
      type(next, stillComposing) {
        if (saver !== undefined) return namer.type(next, stillComposing);
        [title, composing, named] = [next, stillComposing, false];
        namer.type(next, true);
        touched();
      },
      now(again) {
        [composing, named] = [false, true];
        if (saver !== undefined) namer.now(again);
      },
      open() {
        titled = true;
        namer.open();
      },
      leave() {
        [composing, named, titled] = [false, true, false];
        if (saver !== undefined) namer.leave();
      },
    },
    place: () => place,
    put(next) {
      if (!open() || samePlace(next, place)) return;
      // Another folder does not change who can be shown it.
      if (!sameHome(next.home, place.home) || (!elsewhere && problem !== NOWHERE)) [problem, elsewhere] = [undefined, false];
      place = next;
      if (held !== undefined && !keep()) return taken();
      plan();
      for (const listener of listeners) listener();
      tell();
    },
    blank: () => saver === undefined && !busy() && problem === undefined,
    open,
    choosing(now) {
      placing = now;
    },
    resume(from, draft) {
      if (!doc.blank()) return;
      [key, held, turn, text, title, place] = [from, draft, draft.turn, draft.content, draft.title, { home: draft.home, folder: draft.folder }];
      namer.type(title, true);
      [lastInput, since] = [Date.now(), Date.now()];
      if (draft.sent) [unsure, problem] = [true, { kind: "unmade" }];
      hands?.put(text);
      plan();
      tell();
    },
    make() {
      if (made !== undefined) return Promise.resolve(made);
      wanted = true;
      return whenMade().then(() => made!, (error: unknown) => {
        wanted = false;
        tell();
        throw error;
      });
    },
    view: () => shown,
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    text: () => saver?.text() ?? text,
    words,
    change(next) {
      if (saver !== undefined) {
        saver.change(next);
        return;
      }
      if (over || next === text) return;
      text = next;
      touched();
    },
    now() {
      if (saver !== undefined) return saver.now();
      soon();
    },
    seen: (stored) => saver?.seen(stored),
    again() {
      if (saver !== undefined) return saver.again();
      plan();
      tell();
    },
    attach(next) {
      hands = next;
      saver?.attach(next);
      shown = look();
    },
    detach() {
      if (hands === undefined) return;
      hands = undefined;
      if (saver !== undefined) return saver.detach();
      soon();
      tell();
    },
    setDeps(next) {
      saverDeps = next;
      [away, over] = [false, false];
      saver?.setDeps(next);
    },
    leave() {
      away = true;
      doc.namer.leave();
      [hands, placing] = [undefined, false];
      if (saver !== undefined) return saver.leave();
      soon();
      tell();
    },
    goOn() {
      if (saver !== undefined) return saver.goOn();
      if (problem === undefined || problem.kind === "taken") return;
      [problem, unsure, elsewhere] = [undefined, false, false];
      if (!keep()) return taken();
      soon();
      tell();
    },
    choose: (choices) => saver?.choose(choices),
    discard() {
      if (saver !== undefined) return saver.discard();
      if (making) return;
      if (problem?.kind !== "taken" && held !== undefined) drafts.clear(key, held);
      [key, turn, held, text, title, problem, unsure, since, hurry, elsewhere] = [newKey(), newKey(), undefined, "", "", undefined, false, undefined, false, false];
      namer.type("", true);
      hands?.put("");
      tell();
    },
    bringIn: () => saver?.bringIn(),
    reopen: () => saver?.reopen(),
    publish: (comments) => (saver === undefined ? Promise.reject(notSaved()) : saver.publish(comments)),
    clean: () => (saver !== undefined ? saver.clean() : busy() ? whenMade().then(() => saver!.clean()) : Promise.resolve()),
    check() {
      if (saver !== undefined) saver.check();
      else tell();
    },
    holds: () => saver?.holds() ?? true,
  };
  return doc;
}
