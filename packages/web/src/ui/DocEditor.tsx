import { markdown } from "@codemirror/lang-markdown";
import { Compartment, EditorState } from "@codemirror/state";
import { EditorView, basicSetup } from "codemirror";
import { useEffect, useRef, type MutableRefObject } from "react";

export interface DocEditorProps {
  /** The text to start from. Mount it with a new key to start from other text. */
  readonly initial: string;
  onChange(text: string): void;
  readonly label: string;
  /** Files pasted or dropped into the editor. */
  onFiles(files: File[]): void;
  /** Set to a function that puts text at the cursor, on lines of its own. */
  readonly inserter: MutableRefObject<((text: string) => void) | undefined>;
  /** While true, the text cannot change: what is being saved is what the editor shows. */
  readonly readOnly?: boolean;
}

/** A Markdown editor. The text is the page's to keep: the editor reports every change. */
export function DocEditor({ initial, onChange, label, onFiles, inserter, readOnly = false }: DocEditorProps) {
  const host = useRef<HTMLDivElement>(null);
  const view = useRef<EditorView>(undefined);
  const locking = useRef(new Compartment());
  const changed = useRef(onChange);
  changed.current = onChange;
  const filesCame = useRef(onFiles);
  filesCame.current = onFiles;

  useEffect(() => {
    if (host.current === null) return undefined;
    const editor = new EditorView({
      doc: initial,
      parent: host.current,
      extensions: [
        basicSetup,
        markdown(),
        EditorView.lineWrapping,
        locking.current.of(EditorState.readOnly.of(readOnly)),
        EditorView.contentAttributes.of({ "aria-label": label }),
        EditorView.updateListener.of((update) => {
          if (update.docChanged) changed.current(update.state.doc.toString());
        }),
        EditorView.domEventHandlers({
          paste: (event) => taken(event.clipboardData?.files),
          drop: (event) => taken(event.dataTransfer?.files),
        }),
      ],
    });
    /** Hands files over instead of letting the editor paste them as text; true when there were some. */
    function taken(files: FileList | undefined): boolean {
      const list = [...(files ?? [])];
      if (list.length === 0) return false;
      filesCame.current(list);
      return true;
    }
    inserter.current = (text) => {
      if (editor.state.readOnly) return;
      const at = editor.state.selection.main.head;
      const line = editor.state.doc.lineAt(at);
      const before = at === line.from ? "" : "\n";
      const after = at === line.to ? "" : "\n";
      editor.dispatch({ changes: { from: at, insert: `${before}${text}${after}` }, selection: { anchor: at + before.length + text.length } });
      editor.focus();
    };
    view.current = editor;
    editor.focus();
    return () => {
      inserter.current = undefined;
      view.current = undefined;
      editor.destroy();
    };
    // The editor holds its own text from here on; a new `initial` comes with a new key.
  }, []);

  useEffect(() => {
    view.current?.dispatch({ effects: locking.current.reconfigure(EditorState.readOnly.of(readOnly)) });
  }, [readOnly]);

  return <div ref={host} className="doc-editor min-h-0 flex-1 overflow-auto border-y border-ink-200 dark:border-ink-800" />;
}
