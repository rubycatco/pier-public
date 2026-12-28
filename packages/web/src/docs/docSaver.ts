/**
 * Saves a Doc by itself while someone writes in it (T-2148). There is one of these for a Doc being written. It draws
 * nothing and outlives the editor and the page, so that the last words are still sent once the writer has left.
 *
 * What it keeps to:
 * - One save at a time, and what goes is written into the draft first: a page opened again then knows of it.
 * - A save without an answer may have arrived, or may do so yet, and sent twice it can double a paragraph without a
 *   conflict (T-2148:17). So it is never sent again by itself, however long ago it went. The Doc is only read; if that
 *   shows every word, all is well, and else whoever wrote them decides: where the Doc has gone on and it cannot be told
 *   whether that save is in it, place by place.
 * - The server merges, so what it stored can be more than what was sent. What was written meanwhile lies on what was
 *   sent, and both are brought together from there, by the server's own rule.
 */

import type { DocCommentDto, DocConflict, DocConflictResolution, DocMergeResult, SubmitDocBody, SubmitDocResponse } from "@pier/shared/protocol";

import { ApiError } from "../api/request.ts";
import type { DocEditDraft, DocEditDraftStore, SentText } from "./docEditDrafts.ts";
import { withChoices } from "./docPage.ts";
import { bringsBack, conflictsOf, hasUnsavedDocDraft, holdsAll, mergeTexts, mergeWithDoubt, wantsAll, words } from "./lateSaves.ts";

/** Sent once the writer rests this long, this far apart, and at the latest after this long without a rest. */
export const REST = 2_000;
export const APART = 10_000;
export const LONGEST = 20_000;
/** Words unsent for this long are said to be. Nothing is forced then. */
export const LATE = 30_000;
/** How long the Doc is read again after a save without an answer. */
export const LOOKING = 180_000;
const READ_AGAIN = [2_000, 4_000, 8_000, 15_000, 30_000];

export interface Stored {
  readonly version: number;
  readonly content: string;
}

/** What the saver asks of the editor while there is one. */
export interface SaverHands {
  /** An input method is composing, or its words are not in the text yet. */
  composing(): boolean;
  /** See `EditorHands.fit`. */
  fit(base: string, theirs: string): { readonly from: string; readonly next: string; lay(): void } | undefined;
  /** Puts this in place of the text, whatever undo then makes of it. */
  put(text: string): void;
}

export interface SaverDeps {
  submit(body: SubmitDocBody): Promise<SubmitDocResponse>;
  /** The Doc as it is now. */
  read(): Promise<Stored>;
  comments(): Promise<readonly Pick<DocCommentDto, "number" | "state">[]>;
  /** False while it is known that nothing gets through. */
  canSend(): boolean;
  /** The Doc has become a guide: agents read it as soon as it is stored, so that takes the writer's word each time. */
  byHand(): boolean;
  /** This version holds what was written. */
  onStored(version: number): void;
  /** It ended with the page gone. `problem` says what kept the words from being saved; `kept`: they are in the browser. */
  onEnd(problem: SaverProblem | undefined, text: string, kept: boolean): void;
}

export type SaverProblem =
  /** Both changed these places. */
  | { readonly kind: "conflict"; readonly conflicts: readonly DocConflict[] }
  | { readonly kind: "settled" }
  | { readonly kind: "refused"; readonly message: string }
  /** It waits for the writer's word: see `SaverDeps.byHand`. */
  | { readonly kind: "guide" }
  /** The save before got no answer. The conflicts are what the writer has to choose before the words can go. */
  | { readonly kind: "unsure"; readonly conflicts: readonly DocConflict[] }
  /** A new Doc was asked for without an answer (`newDoc.ts`): it may be there. */
  | { readonly kind: "unmade" }
  /** This browser does not know any more who was to see a new Doc. */
  | { readonly kind: "nowhere" }
  /** The draft is another window's now. */
  | { readonly kind: "taken" };

export interface SaverView {
  /** The version the text lies on, and its published text when known. */
  readonly base: number;
  readonly baseline: string | undefined;
  /** The words, while no editor holds them. */
  readonly text: string | undefined;
  /** Some words are not known to be stored. */
  readonly unsaved: boolean;
  /** Something was stored since it began. */
  readonly saved: boolean;
  readonly late: boolean;
  /** The unsaved words are in the browser. */
  readonly kept: boolean;
  /** Others changed the Doc, and that could not come into the text yet. */
  readonly theirs: boolean;
  readonly problem: SaverProblem | undefined;
}

export interface SaverStart {
  readonly base: number;
  readonly baseline: string | undefined;
  readonly text: string;
  /** The draft it goes on from. */
  readonly draft: DocEditDraft | undefined;
  /** The text was stored a moment ago, by the writer. */
  readonly saved?: boolean;
}

/**
 * What writing goes on from: the draft, or the Doc as it is when it has every word of that. A save that may still
 * arrive goes along either way.
 */
export function startFrom(kept: DocEditDraft | undefined, { version, content }: Stored): SaverStart {
  const unsaved: boolean = hasUnsavedDocDraft(kept, version, content);
  const draft = unsaved || (kept?.sent !== undefined && kept.sent.version === undefined) ? kept : undefined;
  return !unsaved || draft === undefined
    ? { base: version, baseline: content, text: content, draft }
    : { base: draft.baseVersion, baseline: draft.baseVersion === version ? content : undefined, text: draft.content, draft };
}

export interface DocSaver {
  readonly view: () => SaverView;
  subscribe(listener: () => void): () => void;
  /** The whole text as it is now. */
  readonly text: () => string;
  /** All that would be lost here, for the writer to copy: with it, the name of a Doc that is not there yet. */
  readonly words: () => string;
  change(text: string): void;
  /** The writer has the words sent as they are now. */
  now(): void;
  /** The Doc others see, as the page got it. */
  seen(stored: Stored): void;
  /** The cursor went elsewhere, an input method is done, or the server can be reached again. */
  again(): void;
  attach(hands: SaverHands): void;
  detach(): void;
  /** The page is there, or gone: without it, the saver ends as soon as nothing is left to do. */
  setDeps(deps: SaverDeps): void;
  leave(): void;
  /** The writer's answers to a problem. */
  goOn(): void;
  choose(choices: readonly DocConflictResolution[]): void;
  /** Lets go of what is written here and shows the Doc as it is. */
  discard(): void;
  /** Brings what others changed into the text now, though undo may then not fit it any more. */
  bringIn(): void;
  /** The next save puts a settled Doc back to work. */
  reopen(): void;
  /** Sends these draft comments, with the words that are not saved yet. */
  publish(comments: readonly number[]): Promise<void>;
  /** Once every word is stored. It fails when that takes the writer. */
  clean(): Promise<void>;
  /** The drafts in the browser changed. Not to be called while one is being written. */
  check(): void;
  /** The draft in the browser is this one's, or there is none and nothing is unsaved. */
  holds(): boolean;
}

const GUIDE: SaverProblem = { kind: "guide" };

export const NO_NOTE = {
  kind: "refused",
  message: "This browser cannot note that your words were sent, so they could be put in twice later. Make room in the browser and try again, or copy them.",
} satisfies SaverProblem;

export const notSaved = (): Error => new Error("Your text is not saved yet.");

/** Whether the server said no, so that nothing was stored. Anything else may have been. */
export const refusal = (error: unknown): ApiError | undefined =>
  error instanceof ApiError && error.status >= 400 && error.status < 500 && error.status !== 408 ? error : undefined;

export function createDocSaver(drafts: DocEditDraftStore, ref: string, start: SaverStart, initialDeps: SaverDeps): DocSaver {
  let deps = initialDeps;
  let hands: SaverHands | undefined;
  let { base, baseline, text, draft: held } = start;
  /**
   * - `sending`: a save is on its way.
   * - `reading`: it was stored, merged with what others wrote, and that is still to be read.
   * - `laying`: that is to come into the text, once it can.
   * - `looking`: it got no answer, and the Doc has not been read since.
   */
  let phase: "idle" | "sending" | "reading" | "laying" | "looking" = "idle";
  /** The save under way, until the text lies on what became of it. */
  let flight: SentText | undefined;
  let landing: Stored | undefined;
  /** A save without an answer: it may still arrive. */
  let doubt: SentText | undefined;
  /** The Doc has not been seen to hold what is written here since that save. */
  let unclear = false;
  let latest: Stored | undefined;
  let problem: SaverProblem | undefined;
  let resolutions: readonly DocConflictResolution[] = [];
  let reopening = false;
  /** The writer had the words sent as they are now. */
  let told = false;
  /** The server said that the Doc is a guide, though the page does not know of it. */
  let guide = false;
  let publishing: { readonly comments: readonly number[]; done(error?: unknown): void } | undefined;
  const waiters: ((error?: Error) => void)[] = [];
  /** Since when some words are not stored: those on their way, and those written since. */
  let since: { sent?: number | undefined; now?: number | undefined } = {};
  let [lastInput, lastSent, reads] = [0, -Infinity, 0];
  let [hurry, away, over, saved] = [false, false, false, start.saved === true];
  const timers: { due?: ReturnType<typeof setTimeout>; read?: ReturnType<typeof setTimeout>; late?: ReturnType<typeof setTimeout> } = {};
  const listeners = new Set<() => void>();
  let shown = look();

  function unsaved(): boolean {
    return unclear || baseline === undefined || words(text) !== words(baseline);
  }

  /** The draft in the browser says what is written here. Not `held` alone: words that found no way into it leave it as it was. */
  function kept(): boolean {
    return problem?.kind !== "taken" && held?.content === text && drafts.persisted(ref) && drafts.holds(ref, held);
  }

  function look(): SaverView {
    const waiting = Math.min(since.sent ?? Infinity, since.now ?? Infinity);
    const open = unsaved() || flight !== undefined;
    return {
      base,
      baseline,
      text: hands === undefined ? text : undefined,
      unsaved: open,
      saved,
      late: open && Date.now() - waiting >= LATE,
      kept: !open || kept(),
      theirs: phase === "laying" || (latest !== undefined && latest.version > base && phase === "idle"),
      problem,
    };
  }

  function tell(): void {
    if (over) return;
    // Another window wrote the draft: what is written here goes nowhere any more, and waits for no next word to say so.
    if ((phase === "idle" || problem?.kind === "conflict") && problem?.kind !== "taken" && unsaved() && !drafts.holds(ref, held)) return taken();
    if (problem !== undefined && publishing !== undefined) finish(publishing, notSaved());
    const next = look();
    clearTimeout(timers.late);
    const waiting = Math.min(since.sent ?? Infinity, since.now ?? Infinity);
    if (next.unsaved && !next.late && waiting !== Infinity) timers.late = setTimeout(tell, waiting + LATE - Date.now());
    const same = (Object.keys(next) as (keyof SaverView)[]).every((key) => next[key] === shown[key]);
    if (!same) {
      shown = next;
      for (const listener of listeners) listener();
    }
    const done = phase === "idle" && !unsaved();
    if (done || problem !== undefined) for (const waiter of waiters.splice(0)) waiter(done ? undefined : notSaved());
    // Comments may wait to be published after the save that brought the last words.
    if (away && ((done && publishing === undefined) || problem !== undefined)) end();
  }

  function end(): void {
    if (over) return;
    over = true;
    for (const timer of Object.values(timers)) clearTimeout(timer);
    publishing?.done(notSaved());
    for (const waiter of waiters.splice(0)) waiter(notSaved());
    deps.onEnd(unsaved() ? problem : undefined, text, kept());
  }

  /** Puts the words, and the save that may not be over, in the browser. False when another window wrote the draft since. */
  function keep(): boolean {
    const sent = flight ?? (doubt && !unsaved() ? { ...doubt, there: true } : doubt);
    const next = sent === undefined && !unsaved() ? undefined : { baseVersion: base, content: text, ...(sent === undefined ? {} : { sent }) };
    if (!drafts.swap(ref, held, next)) return false;
    held = next;
    return true;
  }

  function taken(): void {
    problem = { kind: "taken" };
    clearTimeout(timers.due);
    clearTimeout(timers.read);
    tell();
  }

  function waitsForWord(): boolean {
    return unsaved() && !told && (guide || deps.byHand());
  }

  /** Whether the Doc surely holds the save without an answer, on which the text then lies. */
  function arrived(asked: SentText, now: Stored): boolean {
    if (base !== asked.baseVersion || now.version <= base || asked.undone === true) return false;
    return baseline === undefined ? now.content === asked.content : holdsAll(baseline, asked.content, now.content);
  }

  /**
   * The Doc and the text together when the Doc has gone on and may hold that save or not, with nothing decided for the
   * writer: to merge the text again could double what came through. Undefined when there is no such doubt.
   */
  function apart(asked: SentText, now: Stored): DocMergeResult | undefined {
    if ((base !== asked.baseVersion && asked.undone !== true) || now.version <= base || arrived(asked, now)) return undefined;
    return baseline === undefined ? mergeTexts("", now.content, text, resolutions, true) : mergeWithDoubt(asked, base, baseline, text, now.content, resolutions);
  }

  /** The Doc has what `text` says, by the writer's hand or word. Should that save still come, they may not want it any more. */
  function weigh(): void {
    if (doubt !== undefined) doubt = { ...doubt, undone: wantsAll(doubt, text) ? undefined : true };
  }

  function unsure(): SaverProblem {
    const both = doubt && latest && apart(doubt, latest);
    return { kind: "unsure", conflicts: both === undefined ? [] : conflictsOf(both) };
  }

  /** Sets when the words written since the last save go. */
  function plan(): void {
    clearTimeout(timers.due);
    if (problem === GUIDE && !waitsForWord()) problem = undefined;
    if (over || (problem !== undefined && problem.kind !== "unsure")) return;
    if (phase === "laying") {
      timers.due = setTimeout(land, REST);
      return;
    }
    if (phase !== "idle" || (!unsaved() && publishing === undefined)) return;
    if (doubt !== undefined) {
      if (problem === undefined) problem = unsure();
      else {
        // The writer goes on: what there is to choose is worked out again once they rest.
        timers.due = setTimeout(() => {
          if (problem?.kind !== "unsure") return;
          problem = unsure();
          tell();
        }, REST);
      }
      return;
    }
    if (waitsForWord()) {
      problem = GUIDE;
      return;
    }
    if (!deps.canSend()) return;
    const rested = Math.min(lastInput + REST, (since.now ?? Infinity) + LONGEST);
    timers.due = setTimeout(send, hurry || publishing !== undefined ? 0 : Math.max(rested, lastSent + APART) - Date.now());
  }

  function send(): void {
    if (over || phase !== "idle" || problem !== undefined || !drafts.inUse() || !deps.canSend()) return;
    if (hands?.composing() === true) {
      timers.due = setTimeout(send, 300);
      return;
    }
    // It may have become a guide since this was planned.
    if (waitsForWord()) {
      plan();
      return tell();
    }
    const body = {
      base_version: base,
      content: text,
      ...(told ? {} : { by_itself: true }),
      ...(reopening ? { reopen: true } : {}),
      ...(resolutions.length === 0 ? {} : { resolutions: [...resolutions] }),
    };
    [hurry, told] = [false, false];
    const mine: SentText = { baseVersion: base, content: text, at: Date.now(), ...(baseline === undefined ? {} : { base: baseline }) };
    flight = mine;
    if (!keep()) {
      flight = undefined;
      return taken();
    }
    // Opened again, the Doc would take them for words that never went.
    if (drafts.misleads(ref)) {
      [flight, problem] = [undefined, NO_NOTE];
      keep();
      return tell();
    }
    phase = "sending";
    lastSent = mine.at;
    since = { sent: since.now };
    const published = publishing;
    tell();
    deps
      .submit({ ...body, publish_drafts: published !== undefined, ...(published === undefined ? {} : { drafts: [...published.comments] }) })
      .then(
        ({ doc, changed, merged }) => {
          if (published !== undefined) finish(published);
          [reopening, resolutions, saved] = [false, [], true];
          if (over) return;
          deps.onStored(doc.version);
          // Without a new version, what is stored is what others wrote, also when nothing says it was merged.
          if ((changed && !merged) || doc.version === mine.baseVersion) {
            landing = { version: doc.version, content: mine.content };
            return land();
          }
          flight = { baseVersion: mine.baseVersion, content: mine.content, at: mine.at, version: doc.version };
          phase = "reading";
          if (!keep()) return taken();
          readStored();
        },
        (error: unknown) => {
          const said = refusal(error);
          if (said === undefined) {
            // What the writer agreed to went with that save, and does not go with another.
            [reopening, resolutions] = [false, []];
            if (published !== undefined) void confirm(published, mine.at);
          } else if (published !== undefined) finish(published, error);
          if (over) return;
          since = { now: since.sent ?? since.now };
          flight = undefined;
          if (said === undefined) {
            [doubt, unclear, phase] = [mine, true, "looking"];
            reads = 0;
            timers.read = setTimeout(lookAgain, READ_AGAIN[0]);
          } else {
            phase = "idle";
            if (said.code === "DOC_IS_GUIDE") guide = true;
            // Nothing was stored, and nothing is to be when the writer took those words back meanwhile.
            if (!unsaved()) problem = undefined;
            else if (said.code === "DOC_CONFLICT") problem = { kind: "conflict", conflicts: (said.body as { conflicts: readonly DocConflict[] }).conflicts };
            else if (said.code === "DOC_SETTLED") problem = { kind: "settled" };
            else if (said.code === "DOC_IS_GUIDE") problem = GUIDE;
            else if (said.status !== 429) problem = { kind: "refused", message: said.message };
          }
          if (!keep()) return taken();
          plan();
          tell();
        },
      );
  }

  function finish(which: NonNullable<typeof publishing>, error?: unknown): void {
    if (publishing === which) publishing = undefined;
    which.done(error);
  }

  /** Comments went with a save that got no answer: they count as published only when each of them is. */
  async function confirm(which: NonNullable<typeof publishing>, at: number): Promise<void> {
    publishing = undefined;
    for (const wait of READ_AGAIN) {
      await new Promise((resolve) => setTimeout(resolve, wait));
      const states = await deps.comments().then((all) => new Map(all.map((comment) => [comment.number, comment.state])), () => undefined);
      if (states !== undefined && which.comments.every((number) => states.get(number) === "published")) return which.done();
      if (Date.now() - at >= LOOKING) break;
    }
    which.done(new Error("Pier did not hear whether your comments were published. Look at them before you publish again."));
  }

  /** The newest of what was read: an answer may come after a later version did. */
  function newest(now: Stored): Stored {
    if (latest === undefined || latest.version < now.version) latest = now;
    return latest;
  }

  function readStored(): void {
    const { version = 0 } = flight ?? {};
    deps.read().then(
      // Any later version does as well: it was written on what this save became.
      (now) => (now.version >= version ? now : Promise.reject(new Error("The Doc is not that far yet."))),
    ).then(
      (now) => {
        if (over || phase !== "reading") return;
        reads = 0;
        landing = newest(now);
        land();
      },
      () => {
        if (over || phase !== "reading") return;
        timers.read = setTimeout(readStored, READ_AGAIN[Math.min(reads, READ_AGAIN.length - 1)]);
        reads += 1;
      },
    );
  }

  /** The text lies on `stored` now, and reads `next`. */
  function settle(stored: Stored, next: string, lay?: () => void): void {
    const mine = drafts.holds(ref, held);
    if (!mine && words(next) !== words(stored.content)) {
      [phase, flight, landing] = ["idle", undefined, undefined];
      return taken();
    }
    [base, baseline, text, phase, flight, landing, problem, unclear] = [stored.version, stored.content, next, "idle", undefined, undefined, undefined, false];
    since = { now: unsaved() ? (since.now ?? Date.now()) : undefined };
    if (mine) keep();
    else held = undefined;
    lay?.();
    // Others may have written since.
    if (latest !== undefined && latest.version > base) return meet();
    plan();
    tell();
  }

  /** Brings what was stored and what was written since together. */
  function land(force = false): void {
    if (over || flight === undefined || landing === undefined) return;
    const sent = flight.content;
    if (landing.content === sent || landing.content === text) return settle(landing, text);
    phase = "laying";
    const both = hands?.composing() === true ? undefined : mergeTexts(sent, landing.content, text, resolutions);
    if (both?.outcome === "conflict") {
      const conflicts = conflictsOf(both);
      if (problem?.kind !== "conflict" || JSON.stringify(problem.conflicts) !== JSON.stringify(conflicts)) problem = { kind: "conflict", conflicts };
    } else if (both?.outcome === "merged") {
      problem = undefined;
      const { content } = both;
      if (hands === undefined) return settle(landing, content);
      if (force || resolutions.length > 0) {
        const put = hands.put.bind(hands);
        resolutions = [];
        return settle(landing, content, () => put(content));
      }
      const fitted = hands.fit(sent, landing.content);
      if (fitted !== undefined && fitted.from === text) return settle(landing, fitted.next, fitted.lay);
    }
    plan();
    tell();
  }

  /** Brings in what others wrote while nothing is on its way. What does not fit waits; the next save merges it anyway. */
  function meet(force = false): void {
    // Not what the writer took back of a save without an answer: that is theirs to say.
    if (doubt?.undone === true && latest !== undefined && latest.version > base && phase === "idle" && !unsaved() && bringsBack(doubt, base, text, latest.content)) {
      [unclear, since] = [true, { now: Date.now() }];
      if (!keep()) return taken();
    }
    if (latest !== undefined && latest.version > base && phase === "idle" && hands === undefined && !unsaved()) return settle(latest, latest.content);
    if (latest !== undefined && latest.version > base && phase === "idle" && (problem === undefined || problem === GUIDE) && baseline !== undefined && hands !== undefined && (doubt === undefined || !unsaved())) {
      const fitted = force ? undefined : hands.fit(baseline, latest.content);
      if (fitted !== undefined && fitted.from === text) return settle(latest, fitted.next, fitted.lay);
      const both = force ? mergeTexts(baseline, latest.content, text) : undefined;
      if (both?.outcome === "merged") {
        const put = hands.put.bind(hands);
        return settle(latest, both.content, () => put(both.content));
      }
      if (force) hurry = true;
    }
    plan();
    tell();
  }

  /** Reads the Doc after a save without an answer. When it holds every word written here, there is nothing left to do. */
  function lookAgain(): void {
    const asked = doubt;
    if (over || asked === undefined) return;
    const next = (): void => {
      if (over || doubt !== asked) return;
      reads += 1;
      if (Date.now() - asked.at < LOOKING) timers.read = setTimeout(lookAgain, READ_AGAIN[Math.min(reads, READ_AGAIN.length - 1)]);
      else if (phase === "looking") {
        phase = "idle";
        plan();
        tell();
      }
    };
    deps.read().then((now) => {
      if (over || doubt !== asked) return;
      see(now);
      if (unsaved()) next();
    }, next);
  }

  function see(now: Stored): void {
    if (latest !== undefined && now.version < latest.version) return;
    latest = now;
    if (doubt === undefined || !unsaved()) return meet();
    if ((phase !== "looking" && phase !== "idle") || problem?.kind === "taken") return;
    phase = "idle";
    if (problem?.kind === "unsure") problem = undefined;
    if (words(now.content) === words(text)) {
      [base, baseline, since, unclear, saved] = [now.version, now.content, {}, false, true];
      weigh();
      if (!keep()) return taken();
    } else if (text === doubt.content && arrived(doubt, now)) {
      // Others wrote besides, which only has to come in: nothing is sent.
      [flight, landing, saved] = [doubt, now, true];
      return land();
    }
    plan();
    tell();
  }

  /** The writer goes on after a save without an answer, knowing it may still arrive. */
  function goOnFrom(asked: SentText): void {
    phase = "reading";
    tell();
    deps.read().then(
      (read) => {
        if (over || doubt !== asked) return;
        const now = newest(read);
        phase = "idle";
        const both = apart(asked, now);
        if (both?.outcome === "conflict") {
          problem = { kind: "unsure", conflicts: conflictsOf(both) };
          return tell();
        }
        const came = arrived(asked, now);
        [doubt, unclear, hurry] = [undefined, false, true];
        if (both?.outcome === "merged") {
          resolutions = [];
          return settle(now, both.content, () => hands?.put(both.content));
        }
        if (came) {
          [flight, landing] = [asked, now];
          return land();
        }
        plan();
        tell();
      },
      () => {
        if (over || doubt !== asked) return;
        phase = "idle";
        plan();
        tell();
      },
    );
  }

  const saver: DocSaver = {
    view: () => shown,
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    text: () => text,
    words: () => text,
    change(next) {
      if (over || next === text) return;
      // Only the words from before the writer left the text were in a hurry.
      if (!unsaved()) hurry = false;
      text = next;
      lastInput = Date.now();
      told = false;
      if (problem?.kind === "taken") return;
      since.now = unsaved() ? (since.now ?? lastInput) : undefined;
      if (problem?.kind === "refused") problem = undefined;
      if (!keep()) return taken();
      plan();
      tell();
    },
    now() {
      [hurry, told] = [true, true];
      plan();
      tell();
    },
    seen: see,
    again() {
      if (over) return;
      if (phase === "laying") return land();
      if (doubt !== undefined && unclear && phase !== "reading") {
        clearTimeout(timers.read);
        return lookAgain();
      }
      meet();
    },
    attach(next) {
      hands = next;
      shown = look();
    },
    detach() {
      if (hands === undefined) return;
      hands = undefined;
      hurry = true;
      // Whoever only looked did not put the Doc back to work, nor will what they write another time.
      if (!unsaved()) reopening = false;
      // What others changed under the cursor waited for it, and no longer has to.
      if (phase === "laying") land();
      else meet();
      tell();
    },
    setDeps(next) {
      deps = next;
      [away, over] = [false, false];
    },
    leave() {
      away = true;
      saver.detach();
      tell();
    },
    goOn() {
      if (problem === undefined || problem.kind === "taken" || problem.kind === "conflict") return;
      if (problem.kind === "unsure") return saver.choose([]);
      if (problem.kind === "settled") reopening = true;
      problem = undefined;
      told = true;
      hurry = true;
      plan();
      tell();
    },
    choose(choices) {
      if (problem?.kind !== "conflict" && problem?.kind !== "unsure") return;
      const asked = problem.kind === "unsure" ? doubt : undefined;
      resolutions = withChoices(resolutions, choices);
      problem = undefined;
      told = true;
      if (asked !== undefined) return goOnFrom(asked);
      if (phase === "laying") return land();
      hurry = true;
      plan();
      tell();
    },
    discard() {
      if (problem?.kind === "taken") {
        [problem, unclear, baseline] = [undefined, false, text];
        return end();
      }
      const to = landing ?? latest ?? (baseline === undefined ? undefined : { version: base, content: baseline });
      if (to === undefined || phase === "sending") return;
      [resolutions, text] = [[], to.content];
      weigh();
      settle(to, text, () => hands?.put(to.content));
    },
    bringIn: () => (phase === "laying" ? land(true) : meet(true)),
    reopen() {
      reopening = true;
    },
    publish: (comments) =>
      new Promise((resolve, reject) => {
        if (!deps.canSend()) return reject(new Error("You are offline."));
        if (publishing !== undefined || problem !== undefined || phase === "looking") return reject(notSaved());
        publishing = { comments, done: (error) => (error === undefined ? resolve() : reject(error)) };
        plan();
        tell();
      }),
    clean: () =>
      new Promise((resolve, reject) => {
        if (phase === "idle" && !unsaved()) return resolve();
        if (problem !== undefined || over || !deps.canSend()) return reject(notSaved());
        waiters.push((error) => (error === undefined ? resolve() : reject(error)));
        hurry = true;
        plan();
        tell();
      }),
    check: tell,
    holds: () => drafts.holds(ref, held),
  };

  const { sent } = start.draft ?? {};
  // Every word was seen in the Doc. Without its text here, it has something since that the writer took back.
  const settled = sent?.there === true && baseline !== undefined;
  if (sent?.there === true) baseline ??= text;
  else if (sent?.baseVersion === base) baseline ??= sent.base;
  if (sent?.version !== undefined) {
    [flight, phase, since] = [sent, "reading", { now: words(text) === words(sent.content) ? undefined : Date.now() }];
    readStored();
  } else if (sent !== undefined) {
    doubt = { ...sent, there: undefined };
    // Once seen in the Doc, only what is written from now on is in question.
    if (!settled) {
      [unclear, phase, since] = [true, "looking", { now: Date.now() }];
      lookAgain();
    }
  } else if (unsaved()) {
    since = { now: Date.now() };
    lastInput = Date.now();
    plan();
  }
  shown = look();
  return saver;
}
