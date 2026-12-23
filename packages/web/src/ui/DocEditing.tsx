import { useCallback, useLayoutEffect, useRef, useState } from "react";

import type { DocConflictDetails, DocContentResponse } from "@pier/shared/protocol";

import { ApiError } from "../api/client.ts";
import type { DocEditDraft } from "../docs/docEditDrafts.ts";
import { resolutionsFor, withChoices, type ConflictChoice } from "../docs/docPage.ts";
import { AttachButton, useAttach } from "./Attachments.tsx";
import { ALERT, DANGER_BUTTON, OUTLINE_BUTTON, PRIMARY_BUTTON, QUIET_BUTTON } from "./bits.tsx";
import type { LiveDocProps } from "./DocEditor.tsx";
import { useEscapeLayer } from "./KeyboardShortcuts.tsx";
import { reportFailure, toasts } from "./kit.tsx";
import { createLazyComponent, LazySlot } from "./LazySlot.tsx";
import { messageOf, useSession } from "./session.ts";

const DocEditor = createLazyComponent(async () => (await import("./DocEditor.tsx")).DocEditor);

export const prepareDocEditor = DocEditor.preload;

type Refusal =
  | { readonly kind: "conflict"; readonly details: DocConflictDetails }
  | { readonly kind: "settled"; readonly message: string }
  | { readonly kind: "other"; readonly message: string };

interface EditingProps {
  readonly live: LiveDocProps;
  readonly dirty: boolean;
  onDirty(dirty: boolean): void;
  readonly doc: DocContentResponse;
  /** The version the editor started from. */
  readonly base: number;
  readonly initial: string;
  /** The published text of `base` when known; `undefined` when resuming an older version's draft. */
  readonly baseline: string | undefined;
  readonly restoredDraft: DocEditDraft | undefined;
  /** How many draft comments of the user's are saved with the text. */
  readonly drafts: number;
  onClose(): void;
  onSaved(version: number): Promise<void>;
}

/** The editor, and what came of saving: the server merges what others changed meanwhile, or says where it could not. */
export function Editing({ live, dirty, onDirty, doc, base, initial, baseline, restoredDraft, drafts, onClose, onSaved }: EditingProps) {
  const { api, docDrafts } = useSession();
  const text = useRef(initial);
  const lastRecorded = useRef<DocEditDraft | undefined>(restoredDraft);
  const mountedRef = useRef(true);
  const cancelButtonRef = useRef<HTMLButtonElement>(null);
  const pendingFocusCancelRef = useRef(false);
  const inserter = useRef<((markdown: string) => void) | undefined>(undefined);
  const files = useAttach(doc.doc.ref);
  const [saving, setSaving] = useState(false);
  const [confirmingCancel, setConfirmingCancel] = useState(false);

  useLayoutEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const keepEditing = useCallback(() => {
    pendingFocusCancelRef.current = true;
    setConfirmingCancel(false);
  }, []);

  useEscapeLayer(!dirty && !saving && !files.busy, onClose, "pane");
  useEscapeLayer(confirmingCancel && !saving, keepEditing, "overlay");

  useLayoutEffect(() => {
    if (confirmingCancel || !pendingFocusCancelRef.current) return;
    pendingFocusCancelRef.current = false;
    cancelButtonRef.current?.focus({ preventScroll: true });
  }, [confirmingCancel]);

  // So the two never overlap: no attaching while saving, no saving while a file is uploading. A link that
  // arrived after the text was sent would be dropped, its file uploaded but in no Doc.
  const attach = async (picked: File[]): Promise<void> => {
    if (saving) return;
    const markdown = await files.attach(picked);
    if (markdown !== undefined) inserter.current?.(markdown);
  };
  const waiting = saving || files.busy;
  const [refusal, setRefusal] = useState<Refusal | undefined>();
  const [choices, setChoices] = useState<(ConflictChoice | undefined)[]>([]);

  const handleChange = (next: string): void => {
    text.current = next;
    const nextDirty = baseline === undefined || next !== baseline;
    if (nextDirty) {
      const entry: DocEditDraft = { baseVersion: base, content: next };
      docDrafts.set(doc.doc.ref, entry);
      lastRecorded.current = entry;
    } else if (lastRecorded.current !== undefined) {
      docDrafts.clear(doc.doc.ref, lastRecorded.current);
      lastRecorded.current = undefined;
    }
    onDirty(nextDirty);
    setConfirmingCancel(false);
  };

  const discardChanges = (): void => {
    docDrafts.clear(doc.doc.ref, { baseVersion: base, content: text.current });
    lastRecorded.current = undefined;
    onClose();
  };

  // What the writer has already confirmed goes with every later try: a Doc both settled and in conflict
  // is refused for one, then the other, and each answer must survive the other's retry.
  const confirmed = useRef<{ reopen?: boolean; resolutions?: ReturnType<typeof resolutionsFor> }>({});
  const save = (extra: { reopen?: boolean; resolutions?: ReturnType<typeof resolutionsFor> } = {}, publish = true): void => {
    if (waiting) return;
    // Choices add up: a conflict settled by an earlier try is not shown again, but still needs its choice.
    const resolutions = withChoices(confirmed.current.resolutions ?? [], extra.resolutions ?? []);
    confirmed.current = { ...confirmed.current, ...extra, ...(resolutions.length === 0 ? {} : { resolutions }) };
    const submitted: DocEditDraft = { baseVersion: base, content: text.current };
    setConfirmingCancel(false);
    setSaving(true);
    api
      .submitDoc(doc.doc.ref, { base_version: base, content: submitted.content, publish_drafts: publish, ...confirmed.current })
      .then(
        ({ doc: written }) => {
          docDrafts.clear(doc.doc.ref, submitted);
          return onSaved(written.version).then(() => {
            if (mountedRef.current) onClose();
          });
        },
        (failure: unknown) => {
          if (!mountedRef.current) {
            reportFailure(`${doc.doc.ref} was not saved`, messageOf(failure));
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
        if (mountedRef.current) setSaving(false);
      });
  };

  return (
    <div data-save-bar className="sticky bottom-0 z-20 mt-auto flex max-h-[50%] shrink-0 flex-col overflow-auto border-t border-ink-200 bg-white dark:border-ink-700 dark:bg-ink-900">
      {doc.doc.version > base && (
        <p role="status" className="bg-amber-100 px-4 py-1.5 text-sm text-amber-900 dark:bg-amber-950 dark:text-amber-200">
          {doc.doc.ref} changed while you were editing (it is at version {doc.doc.version}). Saving merges your changes with those.
        </p>
      )}
      <LazySlot resetKey={`doc-editor:${doc.doc.ref}`} label="the editor" loadingLabel="Loading the editor…">
        <DocEditor
          {...live}
          initial={initial}
          label={`Text of ${doc.doc.ref}`}
          onSave={() => {
            if (waiting || confirmingCancel || refusal?.kind === "conflict" || refusal?.kind === "settled") return;
            if (drafts > 0) {
              toasts.add({ title: "Use the Save and publish button to include your draft comments." });
              return;
            }
            // Even if a draft arrived in another tab since our last read, a shortcut never sends it.
            if (dirty) save({}, false);
          }}
          onChange={handleChange}
          onFiles={(picked) => void attach(picked)}
          inserter={inserter}
          readOnly={saving}
        />
      </LazySlot>
      {refusal?.kind === "conflict" && (
        <Conflicts
          details={refusal.details}
          choices={choices}
          onChoose={(index, choice) => setChoices((now) => now.map((old, at) => (at === index ? choice : old)))}
        />
      )}
      {refusal?.kind === "settled" && (
        <p role="alert" className={`${ALERT} px-4 pt-2`}>
          {doc.doc.ref} is settled. Save anyway to change it; it then is working again.
        </p>
      )}
      {refusal?.kind === "other" && (
        <p role="alert" className={`${ALERT} px-4 pt-2`}>
          {refusal.message}
        </p>
      )}
      <div className="flex flex-wrap items-center gap-2 px-4 py-2">
        <span aria-live="polite" className="mr-auto text-xs font-medium text-ink-600 dark:text-ink-300">{dirty ? "Unsaved changes" : "Editing"}</span>
        {refusal?.kind === "conflict" ? (
          <button
            type="button"
            className={PRIMARY_BUTTON}
            disabled={waiting || choices.some((choice) => choice === undefined)}
            onClick={() => save({ resolutions: resolutionsFor(refusal.details.conflicts, choices) })}
          >
            Save with these choices
          </button>
        ) : refusal?.kind === "settled" ? (
          <button type="button" className={PRIMARY_BUTTON} disabled={waiting} onClick={() => save({ reopen: true })}>
            Save anyway
          </button>
        ) : (
          <button type="button" className={PRIMARY_BUTTON} aria-keyshortcuts={drafts ? undefined : "Meta+S Control+S"} disabled={waiting} onClick={() => save()}>
            {drafts === 0 ? "Save" : `Save and publish ${drafts} ${drafts === 1 ? "comment" : "comments"}`}
          </button>
        )}
        {confirmingCancel ? (
          <div role="group" aria-label="Confirm discarding changes" className="flex flex-wrap items-center gap-2">
            <span className="text-sm text-ink-700 dark:text-ink-200">Discard unsaved changes?</span>
            <button type="button" className={DANGER_BUTTON} disabled={saving} onClick={discardChanges}>
              Discard changes
            </button>
            <button type="button" className={OUTLINE_BUTTON} disabled={saving} onClick={keepEditing}>
              Keep editing
            </button>
          </div>
        ) : (
          <button
            ref={cancelButtonRef}
            type="button"
            className={QUIET_BUTTON}
            disabled={saving}
            onClick={() => {
              if (!dirty) {
                onClose();
                return;
              }
              setConfirmingCancel(true);
            }}
          >
            Cancel
          </button>
        )}
        <AttachButton busy={files.busy} disabled={saving} onFiles={(picked) => void attach(picked)} />
        {saving && <span className="text-sm text-ink-500">Saving…</span>}
        {files.problem !== undefined && (
          <span role="alert" className={ALERT}>
            {files.problem}
          </span>
        )}
      </div>
    </div>
  );
}

interface ConflictsProps {
  readonly details: DocConflictDetails;
  readonly choices: readonly (ConflictChoice | undefined)[];
  onChoose(index: number, choice: ConflictChoice): void;
}

/** Each place both sides changed, theirs beside the user's, to keep one of. */
function Conflicts({ details, choices, onChoose }: ConflictsProps) {
  return (
    <section aria-label="Conflicts" className="max-h-[50%] overflow-y-auto border-b border-ink-200 px-4 py-3 dark:border-ink-800">
      <p role="alert" className="text-sm font-medium">
        Nothing was saved. Since you started, others changed {details.conflicts.length === 1 ? "a place" : `${details.conflicts.length} places`} you changed too.
        Choose which to keep in each; the rest of both is kept.
      </p>
      <ol className="mt-3 space-y-4">
        {details.conflicts.map((conflict, index) => (
          <li key={`${index}:${conflict.theirs}`}>
            <p className="text-xs break-words text-ink-500">It was: {conflict.base === "" ? "(nothing)" : conflict.base}</p>
            <div className="mt-1.5 grid gap-2 sm:grid-cols-2">
              {(
                [
                  ["theirs", `Keep theirs (${conflict.their_authors.map((handle) => `@${handle}`).join(", ")})`, conflict.theirs],
                  ["yours", "Keep yours", conflict.yours],
                ] as const
              ).map(([side, label, text]) => (
                <label
                  key={side}
                  className={`flex cursor-pointer flex-col gap-1 rounded-md border p-2 text-sm ${
                    choices[index] === side ? "border-signal-600 ring-1 ring-signal-600" : "border-ink-300 dark:border-ink-700"
                  }`}
                >
                  <span className="flex items-center gap-1.5 text-xs font-medium text-ink-600 dark:text-ink-300">
                    <input type="radio" name={`conflict-${index}`} checked={choices[index] === side} onChange={() => onChoose(index, side)} />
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
