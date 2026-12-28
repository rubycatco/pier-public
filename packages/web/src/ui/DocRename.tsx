/**
 * A Doc's name on its page (T-1759). The name is what lists, links and the top bar show. The text may open with a
 * heading of its own, and neither changes the other: where the two differ, a line above the text says the name.
 */
import { useEffect, useLayoutEffect, useRef, useState, type FormEvent } from "react";

import { MAX_DOC_TITLE_LENGTH, type DocDto } from "@pier/shared/protocol";
import { ALERT, FIELD, FIELD_HELP, FIELD_LABEL, INLINE_QUIET_BUTTON, LINK_BUTTON, PRIMARY_BUTTON, QUIET_BUTTON } from "@pier/design/bits";
import { ModalDialog } from "@pier/design/kit";

import { nameOf } from "../docs/docName.ts";
import { useDocNamer } from "./DocTitle.tsx";
import { useCompositionTracker } from "./KeyboardShortcuts.tsx";
import { messageOf } from "./session.ts";

/** The name, small beside the heading under it, so the page has one large title. */
export function DocNameLine({ name, onRename }: { readonly name: string; readonly onRename: ((opener: HTMLElement) => void) | undefined }) {
  return (
    <p data-doc-name className="mt-3 text-[13px] leading-5 break-words text-ink-600 dark:text-ink-300">
      Doc name: <span className="font-medium text-ink-950 dark:text-ink-50">{name}</span>
      {onRename !== undefined && (
        <button type="button" className={`${INLINE_QUIET_BUTTON} ml-1 print:hidden`} onClick={(event) => onRename(event.currentTarget)}>
          Rename
        </button>
      )}
    </p>
  );
}

export function RenameDocDialog({
  info,
  heading,
  finalFocus,
  onClose,
  onRenamed,
}: {
  readonly info: DocDto;
  /** The heading the text opens with, when it is not the name. */
  readonly heading: string | undefined;
  finalFocus(): HTMLElement | null;
  onClose(): void;
  onRenamed(): Promise<void>;
}) {
  const [draft, setDraft] = useState(info.title);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | undefined>();
  const inputRef = useRef<HTMLInputElement>(null);
  const ime = useCompositionTracker();
  const wanted = nameOf(draft);
  const namer = useDocNamer(info);
  // As the writer has named it last, also where that is still on its way.
  useLayoutEffect(() => setDraft((before) => namer.view().text.trim() || before), [namer]);
  const here = useRef(false);
  useEffect(() => {
    here.current = true;
    return () => { here.current = false; };
  }, []);

  const stop = (): void => {
    if (!busy) onClose();
  };
  const save = (event: FormEvent): void => {
    event.preventDefault();
    if (busy || wanted === "") return;
    const renamed = namer.rename(draft);
    if (renamed === undefined) return stop();
    setBusy(true);
    setProblem(undefined);
    renamed.then(onRenamed).then(onClose, (failure: unknown) => {
      if (!here.current) return namer.lost(wanted, messageOf(failure));
      setBusy(false);
      setProblem(messageOf(failure));
    });
  };

  return (
    <ModalDialog open title={`Rename ${info.ref}`} onClose={stop} initialFocus={inputRef} finalFocus={finalFocus}>
      <form onSubmit={save} className="space-y-4 p-4">
        <div>
          <label htmlFor="doc-name" className={FIELD_LABEL}>Doc name</label>
          <input
            ref={inputRef}
            id="doc-name"
            className={`${FIELD} mt-1 block w-full`}
            value={draft}
            maxLength={MAX_DOC_TITLE_LENGTH}
            autoComplete="off"
            readOnly={busy}
            onChange={(event) => setDraft(event.target.value)}
            onCompositionStart={ime.onCompositionStart}
            onCompositionEnd={ime.onCompositionEnd}
            onKeyUp={ime.onKeyUp}
            onBlur={ime.onBlur}
            onKeyDown={(event) => {
              if (event.key === "Enter" && ime.isComposingKey(event.nativeEvent)) event.preventDefault();
            }}
          />
          <p className={FIELD_HELP}>Lists and links show the new name. The text stays as it is.</p>
          {heading !== undefined && heading !== wanted && heading.length <= MAX_DOC_TITLE_LENGTH && (
            <p className={FIELD_HELP}>
              The text opens with “<span className="wrap-anywhere">{heading}</span>”.{" "}
              <button
                type="button"
                className={LINK_BUTTON}
                disabled={busy}
                onClick={() => {
                  setDraft(heading);
                  inputRef.current?.focus();
                }}
              >
                Use it as the name
              </button>
            </p>
          )}
        </div>
        {problem !== undefined && <p role="alert" className={ALERT}>{problem}</p>}
        <div className="flex justify-end gap-2">
          <button type="button" className={QUIET_BUTTON} disabled={busy} onClick={stop}>Cancel</button>
          <button type="submit" className={PRIMARY_BUTTON} disabled={busy || wanted === ""}>
            {busy ? "Renaming…" : "Rename"}
          </button>
        </div>
      </form>
    </ModalDialog>
  );
}
