import { useLayoutEffect, useRef, useState } from "react";

import type { DocContentResponse } from "@pier/shared/protocol";
import { ALERT } from "@pier/design/bits";
import { toasts } from "@pier/design/kit";

import type { DocEditDraft } from "../docs/docEditDrafts.ts";
import { AttachButton, useAttach } from "./Attachments.tsx";
import type { EditorHands, LiveDocProps } from "./DocEditor.tsx";
import { DocEditorsLine } from "./DocNews.tsx";
import { CancelButton, SaveButton, SaveProblem, useDocSave } from "./docSave.tsx";
import { useEscapeLayer } from "./KeyboardShortcuts.tsx";
import { createLazyComponent, LazySlot } from "./LazySlot.tsx";

export const DocEditor = createLazyComponent(async () => (await import("./DocEditor.tsx")).DocEditor);

export const prepareDocEditor = DocEditor.preload;

interface EditingProps {
  readonly live: LiveDocProps;
  readonly dirty: boolean;
  onDirty(dirty: boolean): void;
  readonly doc: DocContentResponse;
  /** The version the text lies on. */
  readonly base: number;
  readonly initial: string;
  /** The published text of `base` when known; `undefined` when resuming an older version's draft. */
  readonly baseline: string | undefined;
  readonly restoredDraft: DocEditDraft | undefined;
  /** The numbers of the user's draft comments, as the page shows them. They are saved with the text. */
  readonly drafts: readonly number[];
  /** The channels whose agents read this text as their guide, which is why it is saved by hand. */
  readonly guideOf: readonly string[];
  onClose(): void;
  onSaved(version: number): Promise<void>;
  /** What others saved as `version` is in the text now, which lies on that. */
  onLaidOn(version: number, published: string): void;
  /** Who else is editing the Doc now. */
  readonly editors: readonly string[];
}

/**
 * The editor, and what came of saving. What others save meanwhile comes into the text at once where it can (T-1726);
 * else saving merges it, or says where it could not.
 */
export function Editing({ live, dirty, onDirty, doc, base, initial, baseline, restoredDraft, drafts, guideOf, onClose, onSaved, onLaidOn, editors }: EditingProps) {
  const ref = doc.doc.ref;
  const inserter = useRef<((markdown: string) => void) | undefined>(undefined);
  const files = useAttach(ref);
  const [confirmingCancel, setConfirmingCancel] = useState(false);
  const save = useDocSave({ docRef: ref, base, initial, baseline, restored: restoredDraft, publish: drafts, onSaved, onClose });
  const { saving, refusal } = save;
  const hands = useRef<EditorHands | undefined>(undefined);
  const [settled, setSettled] = useState(0);
  const { version } = doc.doc;

  // Before the page is painted, so that no notice comes and goes. Tried again when `settled` moves, and with each version.
  useLayoutEffect(() => {
    const fitted = version > base && baseline !== undefined ? hands.current?.fit(baseline, doc.content) : undefined;
    if (fitted === undefined || !save.rebase({ version, published: doc.content, from: fitted.from, next: fitted.next })) return;
    fitted.lay();
    onDirty(fitted.next !== doc.content);
    onLaidOn(version, doc.content);
  }, [version, doc.content, base, baseline, saving, refusal, settled]);

  useEscapeLayer(!dirty && !saving && !files.busy, onClose, "pane");

  // So the two never overlap: no attaching while saving, no saving while a file is uploading. A link that
  // arrived after the text was sent would be dropped, its file uploaded but in no Doc.
  const attach = async (picked: File[]): Promise<void> => {
    if (saving) return;
    const markdown = await files.attach(picked);
    if (markdown !== undefined) inserter.current?.(markdown);
  };

  return (
    <div data-save-bar className="sticky bottom-0 z-20 mt-auto flex max-h-[50%] shrink-0 flex-col overflow-auto border-t border-hairline bg-paper dark:bg-ink-900">
      <DocEditorsLine editors={editors} />
      {version > base && (
        <p role="status" className="bg-amber-100 px-4 py-1.5 text-sm text-amber-900 dark:bg-amber-950 dark:text-amber-200">
          {ref} changed while you were editing (it is at version {version}). Saving merges your changes with those.
        </p>
      )}
      <LazySlot resetKey={`doc-editor:${ref}`} label="the editor" loadingLabel="Loading the editor…">
        <DocEditor
          {...live}
          initial={initial}
          label={`Text of ${ref}`}
          home={doc.doc.home?.target}
          onSave={() => {
            if (saving || files.busy || confirmingCancel || (refusal !== undefined && refusal.kind !== "other")) return;
            if (drafts.length > 0) {
              toasts.add({ title: "Use the Save and publish button to include your draft comments." });
              return;
            }
            if (dirty) save.save();
          }}
          onChange={(next) => {
            onDirty(save.change(next));
            setConfirmingCancel(false);
          }}
          onSettled={() => {
            if (version > base) setSettled((times) => times + 1);
          }}
          hands={hands}
          onFiles={(picked) => void attach(picked)}
          inserter={inserter}
          readOnly={saving || save.taken}
        />
      </LazySlot>
      <SaveProblem save={save} />
      <div className="flex flex-wrap items-center gap-2 px-4 py-2">
        <span aria-live="polite" className="mr-auto text-xs font-medium text-ink-600 dark:text-ink-300">{dirty ? "Unsaved changes" : "Editing"}</span>
        {guideOf.length > 0 && <span className="basis-full text-xs text-ink-500 sm:order-first dark:text-ink-400">The guide of {guideOf.join(", ")}: agents see your changes once you save.</span>}
        <SaveButton
          save={save}
          label={drafts.length === 0 ? "Save" : `Save and publish ${drafts.length} ${drafts.length === 1 ? "comment" : "comments"}`}
          shortcut={drafts.length === 0}
          disabled={files.busy}
        />
        <CancelButton save={save} dirty={dirty} confirming={confirmingCancel} onConfirming={setConfirmingCancel} onClose={onClose} />
        <AttachButton busy={files.busy} disabled={saving || save.taken} onFiles={(picked) => void attach(picked)} />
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
