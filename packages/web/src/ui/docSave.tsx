/**
 * Saving a Doc's text, the same from its own page and from a section of it open in another Doc (T-1724): the unsaved
 * draft, what the server answered, and the buttons to go on from there. Both write one draft per Doc. Whoever
 * writes, saves or tries again first checks that the draft is still the one it last held; if another window or another
 * place on the page has written since, it stops, and what it shows stays to be copied.
 */

import { useCallback, useLayoutEffect, useRef, useState } from "react";

import type { DocConflict, DocConflictDetails } from "@pier/shared/protocol";
import { ALERT, DANGER_BUTTON, OUTLINE_BUTTON, PRIMARY_BUTTON, QUIET_BUTTON } from "@pier/design/bits";
import { reportFailure, toasts } from "@pier/design/kit";

import { ApiError } from "../api/client.ts";
import type { DocEditDraft } from "../docs/docEditDrafts.ts";
import { resolutionsFor, withChoices, type ConflictChoice } from "../docs/docPage.ts";
import { useEscapeLayer } from "./KeyboardShortcuts.tsx";
import { messageOf, useSession } from "./session.ts";

type Refusal =
  | { readonly kind: "conflict"; readonly details: DocConflictDetails }
  | { readonly kind: "settled"; readonly message: string }
  | { readonly kind: "other"; readonly message: string }
  /** The draft is another window's or another place's now. */
  | { readonly kind: "taken" };

interface Confirmed {
  readonly reopen?: boolean;
  readonly resolutions?: ReturnType<typeof resolutionsFor>;
}

export interface DocSaveOptions {
  readonly docRef: string;
  /** The version the editor started from. */
  readonly base: number;
  readonly initial: string;
  /** The published text of `base` when known; `undefined` when resuming an older version's draft. */
  readonly baseline: string | undefined;
  /** The draft the editor started from. */
  readonly restored: DocEditDraft | undefined;
  /** What the writer sees of the text, when that is only a part of it. */
  seen?(text: string): string;
  /** The draft comments that go with the text, by number: those the writer sees as they press `Save`. One made since stays a draft. */
  readonly publish: readonly number[];
  onSaved(version: number): Promise<void>;
  onClose(): void;
}

export function useDocSave({ docRef, base, initial, baseline, restored, seen, publish, onSaved, onClose }: DocSaveOptions) {
  const { api, docDrafts } = useSession();
  const text = useRef(initial);
  /** The published text this one lies on. It moves when others' changes are laid in. */
  const on = useRef({ base, baseline });
  const held = useRef(restored);
  const mounted = useRef(true);
  const sending = useRef(false);
  /** Saved or discarded: nothing is left to lose. */
  const over = useRef(false);
  const [saving, setSaving] = useState(false);
  const [refusal, setRefusal] = useState<Refusal>();
  const [choices, setChoices] = useState<readonly (ConflictChoice | undefined)[]>([]);

  /** What is written here is neither published nor in the draft, so it goes when this closes. */
  const onlyHere = (): boolean =>
    !over.current && text.current !== on.current.baseline && !docDrafts.holds(docRef, { baseVersion: on.current.base, content: text.current });

  /** The browser had no room for it: it is still in the draft, but only until another window writes one or this closes. */
  const onlyInMemory = (): boolean => !over.current && text.current !== on.current.baseline && !docDrafts.persisted(docRef);

  const copy = (): void => {
    if (!navigator.clipboard?.writeText) return reportFailure("Could not copy", "Clipboard access is unavailable.");
    void navigator.clipboard.writeText(seen?.(text.current) ?? text.current).then(
      () => toasts.add({ title: "Copied the text", timeout: 2000 }),
      (error: unknown) => reportFailure("Could not copy", messageOf(error)),
    );
  };

  /** It closed without a question, as when the reader went to another page: the words can still be copied. */
  const offerCopy = (): void => {
    toasts.add({
      title: `Your edits to ${docRef} weren't saved`,
      description: `${onlyHere() ? "Your draft changed elsewhere" : "This browser cannot keep them"}. Copy them before you dismiss this.`,
      type: "error",
      priority: "high",
      timeout: 0,
      actionProps: { children: "Copy this text", onClick: copy },
    });
  };
  const leave = useRef<() => void>(undefined);
  leave.current = () => {
    if (!sending.current && (onlyHere() || onlyInMemory())) offerCopy();
  };

  useLayoutEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      leave.current?.();
    };
  }, []);

  /** Whether closing now would lose what is written. It then says so, and whoever closes asks first. */
  const wouldLose = (): boolean => {
    if (!onlyHere()) return false;
    setRefusal({ kind: "taken" });
    return true;
  };

  /** Takes the whole text as it is now; true when it differs from the published one. */
  const change = (next: string): boolean => {
    text.current = next;
    const changed = next !== on.current.baseline;
    const draft = changed ? { baseVersion: on.current.base, content: next } : undefined;
    if (docDrafts.swap(docRef, held.current, draft)) held.current = draft;
    else setRefusal({ kind: "taken" });
    return changed;
  };

  /**
   * Puts the text on a newer version: `next` is the text `from` with what others changed laid in. False, with nothing
   * changed, when it is not the time: while it is saved, or before a choice is made, or when the draft is not this one.
   */
  const rebase = ({ version, published, from, next }: { readonly version: number; readonly published: string; readonly from: string; readonly next: string }): boolean => {
    const waits = refusal !== undefined && refusal.kind !== "other";
    if (sending.current || over.current || waits || from !== text.current || version <= on.current.base) return false;
    const draft = next === published ? undefined : { baseVersion: version, content: next };
    if (!docDrafts.holds(docRef, held.current) || !docDrafts.swap(docRef, held.current, draft)) return false;
    [text.current, held.current, on.current] = [next, draft, { base: version, baseline: published }];
    return true;
  };

  /** Drops the draft, unless it is no longer this one. */
  const discard = (): void => {
    docDrafts.swap(docRef, held.current, undefined);
    held.current = undefined;
    over.current = true;
    onClose();
  };

  // What the writer has already confirmed goes with every later try: a Doc both settled and in conflict
  // is refused for one, then the other, and each answer must survive the other's retry.
  const confirmed = useRef<Confirmed>({});
  /** So do the comments that press named: an answer to the refusal says nothing of others that came since. */
  const named = useRef(publish);
  const save = (extra: Confirmed = {}): void => {
    if (saving || refusal?.kind === "taken") return;
    if (!docDrafts.holds(docRef, held.current)) return setRefusal({ kind: "taken" });
    if (refusal === undefined || refusal.kind === "other") named.current = publish;
    // Choices add up: a conflict settled by an earlier try is not shown again, but still needs its choice.
    const resolutions = withChoices(confirmed.current.resolutions ?? [], extra.resolutions ?? []);
    confirmed.current = { ...confirmed.current, ...extra, ...(resolutions.length === 0 ? {} : { resolutions }) };
    const submitted: DocEditDraft = held.current ?? { baseVersion: on.current.base, content: text.current };
    setSaving(true);
    sending.current = true;
    api
      .submitDoc(docRef, { base_version: submitted.baseVersion, content: submitted.content, publish_drafts: named.current.length > 0, drafts: named.current, ...confirmed.current })
      .then(
        ({ doc: written }) => {
          // Only what was sent: a draft written meanwhile, here or elsewhere, stays.
          docDrafts.clear(docRef, submitted);
          over.current = true;
          return onSaved(written.version).then(() => {
            if (mounted.current) onClose();
          });
        },
        (failure: unknown) => {
          if (!mounted.current) {
            reportFailure(`${docRef} was not saved`, messageOf(failure));
            if (onlyHere() || onlyInMemory()) offerCopy();
            return;
          }
          if (failure instanceof ApiError && failure.code === "DOC_CONFLICT") {
            const details = failure.body as DocConflictDetails;
            setChoices(details.conflicts.map(() => undefined));
            setRefusal({ kind: "conflict", details });
          } else if (failure instanceof ApiError && failure.code === "DOC_SETTLED") {
            setRefusal({ kind: "settled", message: failure.message });
          } else {
            setRefusal({ kind: "other", message: messageOf(failure) });
          }
        },
      )
      .finally(() => {
        sending.current = false;
        if (mounted.current) setSaving(false);
      });
  };

  const choose = useCallback((index: number, choice: ConflictChoice): void => {
    setChoices((now) => now.map((old, at) => (at === index ? choice : old)));
  }, []);

  return { docRef, saving, refusal, choices, change, rebase, discard, save, choose, copy, wouldLose, taken: refusal?.kind === "taken" };
}

export type DocSave = ReturnType<typeof useDocSave>;

/** Why the text was not saved, with the places to choose in when both sides changed them. */
export function SaveProblem({ save }: { readonly save: DocSave }) {
  const { refusal, docRef } = save;
  if (refusal === undefined) return null;
  if (refusal.kind === "conflict") {
    return <Conflicts said={(places) => `Nothing was saved. Since you started, others changed ${places} you changed too.`} docRef={docRef} conflicts={refusal.details.conflicts} choices={save.choices} choose={save.choose} />;
  }
  if (refusal.kind === "taken") {
    return (
      <div role="alert" data-doc-draft-taken="" className={`${ALERT} flex flex-wrap items-center gap-2 px-4 pt-2`}>
        <p className="min-w-0 flex-1 basis-60">
          Your draft of {docRef} changed elsewhere. Your edits here weren't saved. Copy them before closing.
        </p>
        <button type="button" className={OUTLINE_BUTTON} onClick={save.copy}>
          Copy this text
        </button>
      </div>
    );
  }
  return (
    <p role="alert" className={`${ALERT} px-4 pt-2`}>
      {refusal.kind === "settled" ? `${docRef} is settled. Save anyway to change it; it then is working again.` : refusal.message}
    </p>
  );
}

/** Save, or what stands for it once the server refused: with the choices made, or anyway. */
export function SaveButton({ save, label, shortcut, disabled }: {
  readonly save: DocSave;
  readonly label: string;
  /** ⌘S saves too. */
  readonly shortcut: boolean;
  readonly disabled: boolean;
}) {
  const { refusal, choices, taken } = save;
  const waiting = disabled || save.saving;
  if (taken) return null;
  if (refusal?.kind === "conflict") {
    return (
      <button
        type="button"
        className={PRIMARY_BUTTON}
        disabled={waiting || choices.some((choice) => choice === undefined)}
        onClick={() => save.save({ resolutions: resolutionsFor(refusal.details.conflicts, choices) })}
      >
        Save with these choices
      </button>
    );
  }
  if (refusal?.kind === "settled") {
    return (
      <button type="button" className={PRIMARY_BUTTON} disabled={waiting} onClick={() => save.save({ reopen: true })}>
        Save anyway
      </button>
    );
  }
  return (
    <button type="button" className={PRIMARY_BUTTON} aria-keyshortcuts={shortcut ? "Meta+S Control+S" : undefined} disabled={waiting} onClick={() => save.save()}>
      {label}
    </button>
  );
}

/** Closes the editor; text that is not saved is dropped only after a second click. */
export function CancelButton({ save, dirty, confirming, onConfirming, onClose }: {
  readonly save: DocSave;
  readonly dirty: boolean;
  readonly confirming: boolean;
  onConfirming(confirming: boolean): void;
  onClose(): void;
}) {
  const button = useRef<HTMLButtonElement>(null);
  const refocus = useRef(false);
  const keepEditing = useCallback(() => {
    refocus.current = true;
    onConfirming(false);
  }, [onConfirming]);
  useEscapeLayer(confirming && !save.saving, keepEditing, "overlay");
  useLayoutEffect(() => {
    if (confirming || !refocus.current) return;
    refocus.current = false;
    button.current?.focus({ preventScroll: true });
  }, [confirming]);
  if (!confirming) {
    return (
      <button ref={button} type="button" className={QUIET_BUTTON} disabled={save.saving} onClick={() => (dirty ? onConfirming(true) : onClose())}>
        {save.taken ? "Close" : "Cancel"}
      </button>
    );
  }
  return (
    <div role="group" aria-label="Confirm discarding changes" className="flex flex-wrap items-center gap-2">
      <span className="text-sm text-ink-700 dark:text-ink-200">Discard unsaved changes?</span>
      <button type="button" className={DANGER_BUTTON} disabled={save.saving} onClick={save.discard}>
        Discard changes
      </button>
      <button type="button" className={OUTLINE_BUTTON} disabled={save.saving} onClick={keepEditing}>
        {save.taken ? "Keep open" : "Keep editing"}
      </button>
    </div>
  );
}

/** Each place both sides changed, theirs beside the user's, to keep one of. */
export function Conflicts({ said, docRef, conflicts, choices, choose }: {
  /** What there is to choose, given how many places as words. */
  said(places: string): string;
  readonly docRef: string;
  readonly conflicts: readonly DocConflict[];
  readonly choices: readonly (ConflictChoice | undefined)[];
  choose(index: number, choice: ConflictChoice): void;
}) {
  return (
    <section aria-label="Conflicts" className="max-h-[50%] overflow-y-auto border-b border-hairline px-4 py-3">
      <p role="alert" className="text-sm font-medium">
        {said(conflicts.length === 1 ? "one place" : `${conflicts.length} places`)} Choose which to keep in each; the rest of both is kept.
      </p>
      <ol className="mt-3 space-y-4">
        {conflicts.map((conflict, index) => (
          <li key={`${index}:${conflict.theirs}`}>
            <p className="text-xs break-words text-ink-500">It was: {conflict.base === "" ? "(nothing)" : conflict.base}</p>
            <div className="mt-1.5 grid gap-2 sm:grid-cols-2">
              {(
                [
                  ["theirs", `Keep theirs${conflict.their_authors.length === 0 ? "" : ` (${conflict.their_authors.map((handle) => `@${handle}`).join(", ")})`}`, conflict.theirs],
                  ["yours", "Keep yours", conflict.yours],
                ] as const
              ).map(([side, label, text]) => (
                <label
                  key={side}
                  className={`flex cursor-pointer flex-col gap-1 border p-2 text-sm ${
                    choices[index] === side ? "border-line bg-ink-100 dark:bg-ink-800" : "border-line hover:bg-ink-50 dark:hover:bg-ink-900"
                  }`}
                >
                  <span className="flex items-center gap-1.5 text-xs font-medium text-ink-600 dark:text-ink-300">
                    <input type="radio" name={`conflict-${docRef}-${index}`} checked={choices[index] === side} onChange={() => choose(index, side)} />
                    {label}
                  </span>
                  <span className="font-mono text-xs break-words whitespace-pre-wrap">{text === "" ? "(removed)" : text}</span>
                </label>
              ))}
            </div>
          </li>
        ))}
      </ol>
    </section>
  );
}
