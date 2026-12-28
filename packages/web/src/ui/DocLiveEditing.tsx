import { useLayoutEffect, useRef, useState, type MutableRefObject } from "react";

import type { DocContentResponse } from "@pier/shared/protocol";
import { ALERT, Icon, QUIET_BUTTON, TEXT_BUTTON } from "@pier/design/bits";

import type { DocSaver, SaverView } from "../docs/docSaver.ts";
import type { NewDoc } from "../docs/newDoc.ts";
import { useAttach } from "./Attachments.tsx";
import { DocEditor } from "./DocEditing.tsx";
import type { EditorHands, LiveDocProps } from "./DocEditor.tsx";
import { DocEditorsLine } from "./DocNews.tsx";
import { DocSaverBar } from "./DocSaverBar.tsx";
import { useEscapeLayer } from "./KeyboardShortcuts.tsx";
import { LazySlot } from "./LazySlot.tsx";

interface Props {
  readonly live: LiveDocProps;
  readonly doc: DocContentResponse;
  readonly saver: DocSaver;
  readonly view: SaverView;
  readonly hands: MutableRefObject<EditorHands | undefined>;
  readonly phone: boolean;
  /** The Doc begun on this page. */
  readonly fresh: NewDoc | undefined;
  onClose(): void;
}

/** Under the text of a Doc that saves itself: nothing, but for who else edits it, what the writer has to know, and a phone's buttons. */
export function LiveBar({ editor, editors, ...rest }: Omit<Props, "live"> & {
  /** While the text is written in. */
  readonly editor: LiveDocProps | undefined;
  readonly editors: readonly string[];
}) {
  const { doc: { doc: { ref } }, saver, view } = rest;
  return (
    <div data-save-bar className="sticky bottom-0 z-20 mt-auto flex max-h-[50%] shrink-0 flex-col overflow-auto bg-paper *:shrink-0 [&>section]:max-h-none [&>section]:min-h-24 [&>section]:shrink *:border-t *:border-hairline dark:bg-ink-900">
      {editor && <DocEditorsLine editors={editors} />}
      <DocSaverBar docRef={ref} saver={saver} view={editor ? view : { ...view, theirs: false }} />
      {editor && <LiveEditing {...rest} live={editor} />}
    </div>
  );
}

/** A Doc without a word: where it begins to be written. */
export function EmptyDoc({ canWrite, onWrite }: { readonly canWrite: boolean; onWrite(): void }) {
  if (!canWrite) return <p className="text-sm text-ink-500">The Doc is empty.</p>;
  return (
    <button type="button" className={`${TEXT_BUTTON} mx-auto block w-full max-w-[43rem]`} onClick={onWrite}>
      <span className="text-ink-500 dark:text-ink-400">Write, or type / for headings, lists and tables</span>
    </button>
  );
}

/** The editor with nothing around it: what is written saves itself (T-2148). On a phone, a row of what its keyboard has no keys for. */
function LiveEditing({ live, doc: { doc }, saver, view, hands, phone, fresh, onClose }: Props) {
  const { ref } = doc;
  const [initial] = useState(saver.text);
  const inserter = useRef<((markdown: string) => void) | undefined>(undefined);
  const picker = useRef<HTMLInputElement>(null);
  // A file is kept in a Doc: one that is not there yet is made for it.
  const files = useAttach(fresh?.make ?? ref);
  useLayoutEffect(() => {
    saver.attach({
      composing: () => hands.current?.composing() ?? false,
      fit: (base, theirs) => hands.current?.fit(base, theirs),
      put: (text) => hands.current?.put(text),
    });
    return () => saver.detach();
  }, [saver, hands]);
  // A link that comes once the editor is gone has no place to go: its file would be uploaded and in no Doc.
  useEscapeLayer(!files.busy, onClose, "pane");
  const attach = async (picked: File[]): Promise<void> => {
    const markdown = await files.attach(picked);
    if (markdown !== undefined) inserter.current?.(markdown);
  };
  const keys = [
    { label: "Add a block", face: <Icon name="plus" className="size-4" />, run: () => hands.current?.offerBlocks() },
    { label: "Heading", face: <span className="font-semibold">H</span>, run: () => live.format.current?.("heading") },
    { label: "List", face: <span>•&thinsp;—</span>, run: () => live.format.current?.("bullet") },
    { label: "To-do", face: <span className="size-3.5 border border-current" />, run: () => live.format.current?.("todo") },
    { label: "Bold", face: <b>B</b>, run: () => live.format.current?.("bold") },
    { label: "Undo", face: <span>↩︎</span>, run: () => hands.current?.undo() },
  ];
  return (
    <>
      <LazySlot resetKey="doc-editor" label="the editor" loadingLabel="Loading the editor…">
        <DocEditor
          {...live}
          initial={initial}
          label={ref === "" ? "Text of the new Doc" : `Text of ${ref}`}
          home={doc.home?.target}
          onSave={saver.now}
          onChange={saver.change}
          onSettled={saver.again}
          hands={hands}
          onFiles={(picked) => void attach(picked)}
          onPickFiles={() => picker.current?.click()}
          inserter={inserter}
          readOnly={view.problem?.kind === "taken"}
        />
      </LazySlot>
      <input
        ref={picker}
        type="file"
        multiple
        hidden
        onChange={(event) => {
          void attach([...(event.target.files ?? [])]);
          event.target.value = "";
        }}
      />
      {(files.busy || files.problem !== undefined) && (
        <p role="status" className={files.busy ? "px-4 py-2 text-sm text-ink-600 dark:text-ink-300" : `${ALERT} px-4 py-2`}>{files.busy ? "Attaching…" : files.problem}</p>
      )}
      {phone && (
        <div role="toolbar" aria-label="Formatting" className="flex items-center px-1">
          <span className="flex min-w-0 flex-1 overflow-x-auto">
            {keys.map(({ label, face, run }) => (
              // Pressed, they leave the keyboard where it is.
              <button key={label} type="button" aria-label={label} className={`${QUIET_BUTTON} min-h-11 min-w-11`} onPointerDown={(event) => event.preventDefault()} onMouseDown={(event) => event.preventDefault()} onClick={run}>
                {face}
              </button>
            ))}
          </span>
          <button type="button" className={`${QUIET_BUTTON} min-h-11`} disabled={files.busy} onClick={onClose}>Done</button>
        </div>
      )}
    </>
  );
}
