/**
 * A Doc's name while it is typed where it stands (T-2148). It goes once the writer goes on, or rests for a while: each
 * change of it is told in the Doc's conversation. One request at a time, and the last name wins. None goes but by what
 * the writer does on this page: one that failed waits for them, and one that a closed page left is offered.
 */

import { MAX_DOC_TITLE_LENGTH } from "@pier/shared/protocol";

/** What a Doc without a name is called. The page then asks for one. */
export const UNTITLED = "Untitled";
export const NAME_REST = 5_000;

export interface NameView {
  readonly text: string;
  /** Why the last one was not taken. */
  readonly problem: string | undefined;
  /** The Doc does not have the writer's name yet, as far as the page knows. */
  readonly unsaved: boolean;
  /** Nothing is unsaved, or the browser has it in case the page is closed. */
  readonly kept: boolean;
  /** Another one, which the Doc did not get: begun on a page that is gone, or not taken with no field to say so. */
  readonly offer: string | undefined;
  /** Why that one was not taken, when it was asked for here. */
  readonly offerProblem: string | undefined;
}

export interface DocNamer {
  readonly view: () => NameView;
  subscribe(listener: () => void): () => void;
  /** A field shows the name, and says there when one is not taken, until the writer leaves. */
  open(): void;
  /** What was said to have failed does not go again by that. */
  leave(): void;
  /** What stands in the field now. While an input method composes, that is no name yet. */
  type(text: string, composing: boolean): void;
  /**
   * The writer went on. A field left empty shows the Doc's name again. One that was not taken goes only when they ask for
   * it (`again`), not by the way.
   */
  now(again?: boolean): void;
  /**
   * Gives the Doc this name in its turn, for a dialog that waits until it has it; undefined when it has it already. When
   * it is not taken, that is said there, and what stood in the field before stands there again, also when it is the same.
   */
  rename(name: string): Promise<void> | undefined;
  /** The name the Doc has, as the page got it. */
  seen(name: string): void;
  /**
   * The page shows what is offered, until the function that this gives is called: names that the Doc did not get, one
   * after another. Each stays until the writer takes it or drops it, or the Doc has it: another name that they give the Doc
   * is no answer, as they may not have seen the offer by then.
   */
  showOffers(): () => void;
  takeOffer(): void;
  dropOffer(): void;
  /** It was not taken, and no field shows it: it is offered, after one that is being read already. */
  lost(name: string, problem: string): void;
}

export interface NamerDeps {
  send(name: string): Promise<unknown>;
  /** What the Doc is called now, as the server says. */
  called(): Promise<string>;
  /** Keeps these in the browser, and no others of this page, in case it is closed before the Doc has them. Says whether it could. */
  keep(...names: string[]): boolean;
  /** Those that pages which are gone have kept there, and those put `aside`, the latest first. `more`: another page is gone. */
  left(more: () => void): readonly string[];
  /** Tells of each change of what is kept there, also by another page. */
  watch(changed: () => void): () => void;
  aside(name: string): void;
  /** Those of this name that are there now: the function takes them away, and nobody is asked any more about them. */
  held(name: string): () => void;
  /** It was not taken, and nothing on the page says so. */
  onLost(name: string, problem: string): void;
}

/** What is typed, as a name; empty when it is none. */
export const nameOf = (typed: string): string => typed.replaceAll(/\s+/g, " ").trim().slice(0, MAX_DOC_TITLE_LENGTH).trim();

const asTyped = (name: string): string => (name === UNTITLED ? "" : name);

const known = new WeakMap<object, Map<string, DocNamer>>();

/**
 * By the Doc's number, each for as long as the sign-in (`session`): a Doc that is left and opened again while a name is on
 * its way goes on with the same one, or two names could be on their way at once and the older one arrive last.
 */
export function namersOf(session: object): Map<string, DocNamer> {
  const all = known.get(session) ?? new Map<string, DocNamer>();
  known.set(session, all);
  return all;
}

export function createDocNamer(name: string, { send, called, keep, left, watch, aside, held, onLost }: NamerDeps): DocNamer {
  let stored = name;
  let text = asTyped(name);
  /** What stands in the field is the writer's, and goes to the Doc. Otherwise it is the Doc's name, and goes nowhere. */
  let mine = false;
  /** The one on its way. */
  let sending: string | undefined;
  /** Those of which it is not known whether one of them is the Doc's name now, such as one that failed. */
  let doubt: string[] = [];
  let [composing, hurry, open] = [false, false, false];
  let dialog: { readonly name: string; done(): void; fail(error: unknown): void } | undefined;
  let problem: string | undefined;
  let offer: string | undefined;
  /** Why those that were lost here were not taken. */
  const why = new Map<string, string>();
  /** How many places show what is offered. */
  let shows = 0;
  let asking = false;
  /** The last whole name that the Doc does not have. */
  let unsent: string | undefined;
  /** The one on its way, once the writer took an offer over it: they have not given it up when it is not taken. */
  let spare: string | undefined;
  /** What stood in the field, and the Doc does not have, for as long as a dialog's name is not taken in its place. */
  let under: string | undefined;
  /** Why that one was not taken, when it was sent. */
  let underSaid: string | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const listeners = new Set<() => void>();
  let shown: NameView = { text, problem, unsaved: false, kept: true, offer, offerProblem: undefined };

  function tell(): void {
    const going = changed() ? wanted() : sending;
    if (!composing) unsent = going;
    const stays = keep(...new Set([unsent, spare, under].filter((each) => each !== undefined)));
    // Not the one it has, or is getting.
    const offered = offer === going || has(offer) ? undefined : offer;
    const next: NameView = { text, problem, unsaved: going !== undefined, kept: going === undefined || stays, offer: offered, offerProblem: offered === undefined ? undefined : why.get(offered) };
    if ((Object.keys(next) as (keyof NameView)[]).every((part) => next[part] === shown[part])) return;
    shown = next;
    for (const listener of listeners) listener();
  }

  const wanted = (): string => nameOf(text);

  /** The Doc has it, as far as the page knows. */
  function has(asked: string | undefined): boolean {
    return asked === stored && doubt.length === 0;
  }

  function changed(): boolean {
    if (!mine || wanted() === "") return false;
    if (sending !== undefined) return wanted() !== sending;
    return doubt.length > 0 || (wanted() !== stored && text !== asTyped(stored));
  }

  /** The field shows the Doc's name again. */
  function letGo(): void {
    [text, mine, problem] = [asTyped(stored), false, undefined];
  }

  function answered(): void {
    if (offer === undefined) return;
    held(offer)();
    why.delete(offer);
    offer = undefined;
  }

  function answer(): typeof dialog {
    const waiting = dialog;
    dialog = undefined;
    return waiting;
  }

  function go(): void {
    clearTimeout(timer);
    // What was typed while one was on its way goes after it.
    if (sending !== undefined || composing || problem !== undefined || !changed()) return;
    const [next, before] = [wanted(), stored];
    [sending, hurry] = [next, false];
    why.delete(next);
    tell();
    const taken = (): void => {
      // It has that name, or another one was typed since.
      const waiting = dialog?.name === next || dialog?.name !== wanted() ? answer() : undefined;
      // When another name was seen meanwhile, nobody here knows which of the two came last.
      const alone = stored === before;
      if (alone) stored = next;
      [sending, spare, doubt] = [undefined, undefined, alone ? [] : [next]];
      if (next === under || next === wanted()) under = undefined;
      if (composing || wanted() !== next) plan();
      else if (alone) mine = false;
      // It is not sent over a name that others may have given since. The page reads after each change what it is now.
      else letGo();
      tell();
      waiting?.done();
      lookBack();
    };
    send(next).then(taken, (error: unknown) => {
      // The page has seen it there meanwhile, so only the answer was lost.
      if (stored === next && before !== next) return taken();
      const [said, spared] = [error instanceof Error ? error.message : String(error), spare !== undefined && wanted() !== next];
      if (next === under) underSaid = said;
      [sending, spare, doubt] = [undefined, undefined, [...doubt, next]];
      // An offer was taken over it, and now it is the one that is offered.
      if (spared) {
        if (dialog?.name === next) answer()?.done();
        namer.lost(next, said);
      }
      // Another name was typed since, and goes in its place.
      if (spared || (wanted() !== "" && wanted() !== next)) {
        plan();
        return tell();
      }
      const waiting = answer();
      // The dialog says it of its own, and the page of what stood in the field.
      const [failed, cause] = waiting?.name === next ? [under, underSaid ?? said] : [next, said];
      under = undefined;
      if (failed === undefined || !open) letGo();
      else {
        if (failed !== next) text = failed;
        problem = cause;
      }
      tell();
      waiting?.fail(error);
      if (failed !== undefined && !open) namer.lost(failed, cause);
    });
  }

  function lookBack(): void {
    const all = left(lookBack);
    if (all.some(has)) settle();
    const names = all.filter((each) => !has(each));
    // The one that is being read stays, and one that has come since is offered after it.
    offer = names.find((each) => each === offer) ?? names[0];
    tell();
  }

  /**
   * The Doc has one of them by now, it seems, such as one that was on its way when its page was closed. But this page may
   * not have heard yet that it is called something else, for which that name was then typed: only the Doc itself can tell.
   */
  function settle(): void {
    if (asking) return;
    asking = true;
    const [here, drop] = [stored, held(stored)];
    called().then((now) => {
      asking = false;
      if (now === here) {
        drop();
        why.delete(here);
      } else if (sending === undefined && has(here)) namer.seen(now);
      else return;
      lookBack();
    }, () => void (asking = false));
  }

  function plan(): void {
    clearTimeout(timer);
    if (composing || !changed()) return;
    if (hurry) return go();
    timer = setTimeout(go, NAME_REST);
  }

  const namer: DocNamer = {
    view: () => shown,
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    open() {
      open = true;
    },
    leave() {
      [open, composing] = [false, false];
      if (problem === undefined) return namer.now();
      const [failed, said] = [wanted(), problem];
      letGo();
      tell();
      if (failed !== "") namer.lost(failed, said);
    },
    type(next, stillComposing) {
      // What is typed after the writer went on has a rest of its own.
      [text, mine, composing, problem, hurry, under] = [next, true, stillComposing, undefined, false, undefined];
      plan();
      tell();
    },
    now(again = false) {
      [composing, hurry] = [false, true];
      if (wanted() === "") {
        if (sending === undefined) letGo();
        else text = asTyped(sending);
      } else if (again) problem = undefined;
      tell();
      go();
    },
    rename(next) {
      answer()?.done();
      composing = false;
      tell();
      if (under === undefined) [under, underSaid] = [unsent, problem];
      [text, mine, problem] = [next, true, undefined];
      namer.now();
      if (sending === undefined) {
        under = undefined;
        tell();
        return undefined;
      }
      return new Promise((done, fail) => (dialog = { name: nameOf(next), done, fail }));
    },
    seen(next) {
      if (next === stored && doubt.length === 0) return;
      // One that the writer is changing stays under their hands, as does one on its way or one that failed.
      const follows = sending === undefined && !composing && !changed() && (wanted() !== "" || stored === UNTITLED);
      [stored, doubt] = [next, []];
      if (follows) letGo();
      else if (wanted() === next) problem = undefined;
      tell();
      if (offer === next) lookBack();
    },
    showOffers() {
      shows += 1;
      lookBack();
      // Not in the middle of what this page is writing itself.
      const stop = watch(() => queueMicrotask(lookBack));
      return () => {
        shows -= 1;
        stop();
      };
    },
    takeOffer() {
      const taken = offer;
      if (taken === undefined) return;
      answered();
      // What stands in the field is offered after it, with what an input method has not finished: half a word is better than none.
      composing = false;
      tell();
      if (under !== undefined && under !== unsent) aside(under);
      if (unsent !== undefined && unsent === sending) spare = unsent;
      else if (unsent !== undefined) aside(unsent);
      namer.type(taken, false);
      namer.now();
    },
    dropOffer() {
      answered();
      tell();
      lookBack();
    },
    lost(failed, said) {
      // The field has it and says so, such as when a dialog asked for the same one.
      if (problem !== undefined && wanted() === failed) return;
      aside(failed);
      why.set(failed, said);
      const reads = shows > 0 && shown.offer !== undefined && shown.offer !== failed;
      if (!reads) offer = failed;
      tell();
      if (reads || shows === 0) onLost(failed, said);
    },
  };
  return namer;
}
