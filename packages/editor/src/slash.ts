import { acceptCompletion, autocompletion, closeCompletion, currentCompletions, type Completion, type CompletionSource } from "@codemirror/autocomplete";
import { Prec, type EditorState, type Extension, type Line } from "@codemirror/state";
import { keymap, tooltips, type EditorView } from "@codemirror/view";

import { blockAt, docBlocks } from "./docBlocks.ts";
import { blockOf } from "./liveDoc.ts";

/** `/` alone on its line, with the letters after it. A Chinese input method types `、` or `／` with the same key. */
const SLASH = /^[/／、]([a-z ]*)$/i;

/** The blocks `/` puts in place of an empty line, with the cursor between the two halves of `text`. `shortcut` is what to type instead. */
const BLOCKS: readonly { readonly label: string; readonly shortcut: string; readonly words: string; readonly text: readonly [before: string, after?: string] }[] = [
  { label: "Heading", shortcut: "##", words: "title h2 section", text: ["## "] },
  { label: "Small heading", shortcut: "###", words: "subheading h3", text: ["### "] },
  { label: "List", shortcut: "-", words: "bullet bulleted", text: ["- "] },
  { label: "To-do list", shortcut: "[]", words: "todo checkbox", text: ["- [ ] "] },
  { label: "Numbered list", shortcut: "1.", words: "ordered", text: ["1. "] },
  { label: "Table", shortcut: "", words: "grid", text: ["| ", " |  |\n| --- | --- |\n|  |  |"] },
  { label: "Quote", shortcut: ">", words: "blockquote", text: ["> "] },
  { label: "Code", shortcut: "```", words: "block", text: ["```\n", "\n```"] },
  { label: "Line", shortcut: "", words: "divider rule", text: ["---\n\n"] },
];

/** The blocks whose name, or a word for it, begins with what is typed; those named so come first, so `/ta` is a table before it is Tasks. */
function blocksFor(typed: string) {
  const wanted = typed.toLowerCase();
  const named = ({ label }: { readonly label: string }): number => (label.toLowerCase().startsWith(wanted) ? 0 : 1);
  return BLOCKS.filter(({ label, words }) => ` ${label} ${words}`.toLowerCase().includes(` ${wanted}`)).toSorted((a, b) => named(a) - named(b));
}

export interface Choices {
  readonly from: number;
  readonly options: Completion[];
  readonly filter: false;
}

/** What `/` offers at `pos`: the blocks, then what the page adds for the letters typed after it. */
export function blockChoices(state: EditorState, pos: number, more?: (typed: string, line: Line) => readonly Completion[]): Choices | null {
  const line = state.doc.lineAt(pos);
  const typed = SLASH.exec(line.text.slice(0, pos - line.from))?.[1];
  if (typed === undefined || line.text.slice(pos - line.from).trim() !== "") return null;
  // Not in code, a list or a quote, where the block would be text or break them up.
  if (blockAt(docBlocks(state.doc.toString()), pos)?.type !== "paragraph") return null;
  const blocks = blocksFor(typed).map(({ label, shortcut, text }): Completion => ({
    label,
    detail: shortcut,
    apply: (view: EditorView) => view.dispatch(blockOf(view.state, view.state.selection.main.head, ...text)),
  }));
  const options = [...blocks, ...(more?.(typed, line) ?? [])];
  return options.length === 0 ? null : { from: line.from, options, filter: false };
}

/** The list that opens at the cursor. `bottomOf` says where the room for it ends, when something lies over the text. */
export function completion(complete: CompletionSource, bottomOf?: (dom: HTMLElement) => number | undefined): Extension {
  return [
    // For a moment after each letter it looks for something to offer, and would take an Escape meant for the page.
    Prec.highest(keymap.of([{ key: "Escape", run: (view) => currentCompletions(view.state).length === 0 && closeCompletion(view) && false }])),
    autocompletion({ override: [complete], icons: false, interactionDelay: 0, tooltipClass: () => "doc-completion" }),
    tooltips({
      tooltipSpace: ({ dom }) => {
        const { clientWidth: right, clientHeight } = dom.ownerDocument.documentElement;
        return { top: 0, left: 0, right, bottom: Math.min(clientHeight, bottomOf?.(dom) ?? clientHeight) };
      },
    }),
    Prec.high(keymap.of([{ key: "Tab", run: acceptCompletion }])),
  ];
}
