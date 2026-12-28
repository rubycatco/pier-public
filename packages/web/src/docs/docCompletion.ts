import { acceptCompletion, autocompletion, closeCompletion, currentCompletions, type Completion, type CompletionSource } from "@codemirror/autocomplete";
import { Prec, type EditorState } from "@codemirror/state";
import { keymap, tooltips, type EditorView } from "@codemirror/view";
import type { QueryClient } from "@tanstack/react-query";

import type { Api } from "../api/client.ts";
import { channelCompletionName, completionAt, matchActors, matchChannels } from "../messages/mention.ts";
import { LIVE_QUERY_STALE_TIME } from "../sync/queryRefresh.ts";
import { COMPLETION_TASKS_FETCHED, OPEN_TASKS_FETCHED } from "../tasks/board.ts";
import { blockAt, docBlocks } from "./docBlocks.ts";
import { blockOf } from "./liveDoc.ts";

type Reference = { readonly ref: string; readonly title: string };

export function referenceOptions(items: readonly Reference[], query: string): Completion[] {
  const wanted = query.toLowerCase();
  return items
    .filter(({ title, ref }) => ref.slice(2).startsWith(wanted) || title.toLowerCase().includes(wanted))
    .toSorted((a, b) => Number(b.ref.slice(2) === wanted) - Number(a.ref.slice(2) === wanted))
    .slice(0, 12)
    .map(({ ref, title }) => ({ label: ref, detail: title }));
}

/** `/` alone on its line, with the letters after it. A Chinese input method types `、` or `／` with the same key. */
const SLASH = /^[/／、]([a-z ]*)$/i;

/** The Task views `/` offers: a `pier-view` block, which `pier doc show` lists too. `home` is the Doc's channel. */
export function taskViewChoices(typed: string, home: string | undefined): { readonly label: string; readonly filter: string }[] {
  const all = [
    { label: "Waiting on you", filter: "waiting-on-me" },
    ...(home?.startsWith("#") ? [{ label: `Open in ${home}`, filter: `home=${home}` }] : []),
  ];
  // From the beginning of one of its words, so that a path or a comment typed there closes the list.
  return all.filter(({ label }) => ` tasks ${label.toLowerCase()}`.includes(` ${typed.toLowerCase()}`));
}

export function insertTaskView(state: EditorState, at: number, filter: string) {
  return blockOf(state, at, ["```pier-view", `filter: ${filter}`, "layout: list", "show: assignee", "```", "", ""].join("\n"));
}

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
export function blockChoicesFor(typed: string) {
  const wanted = typed.toLowerCase();
  const named = ({ label }: { readonly label: string }): number => (label.toLowerCase().startsWith(wanted) ? 0 : 1);
  return BLOCKS.filter(({ label, words }) => ` ${label} ${words}`.toLowerCase().includes(` ${wanted}`)).toSorted((a, b) => named(a) - named(b));
}

export function blockChoices(state: EditorState, pos: number, home: string | undefined, pickFiles: (() => void) | undefined): { from: number; options: Completion[]; filter: false } | null {
  const line = state.doc.lineAt(pos);
  const typed = SLASH.exec(line.text.slice(0, pos - line.from))?.[1];
  if (typed === undefined || line.text.slice(pos - line.from).trim() !== "") return null;
  // Not in code, a list or a quote, where the block would be text or break them up.
  if (blockAt(docBlocks(state.doc.toString()), pos)?.type !== "paragraph") return null;
  const blocks = blockChoicesFor(typed).map(({ label, shortcut, text }): Completion => ({
    label,
    detail: shortcut,
    apply: (view: EditorView) => view.dispatch(blockOf(view.state, view.state.selection.main.head, ...text)),
  }));
  const views = taskViewChoices(typed, home).map(({ label, filter }): Completion => ({
    label,
    detail: "Tasks",
    apply: (view: EditorView) => view.dispatch(insertTaskView(view.state, view.state.selection.main.head, filter)),
  }));
  const file: Completion = {
    label: "File or picture",
    detail: "",
    apply: (view) => {
      view.dispatch({ changes: { from: line.from, to: view.state.selection.main.head } });
      pickFiles?.();
    },
  };
  const files = pickFiles !== undefined && " file or picture attach upload image photo".includes(` ${typed.toLowerCase()}`) ? [file] : [];
  const options = [...blocks, ...files, ...views];
  return options.length === 0 ? null : { from: line.from, options, filter: false };
}

/** The Save bar would cover a list that opens over it, so a list near it opens above its line. */
const clearOfSaveBar = tooltips({
  tooltipSpace: ({ dom }) => {
    const { clientWidth: right, clientHeight } = dom.ownerDocument.documentElement;
    const bar = dom.closest(".doc-reader")?.querySelector("[data-save-bar]")?.getBoundingClientRect();
    return { top: 0, left: 0, right, bottom: Math.min(clientHeight, bar?.top ?? clientHeight) };
  },
});

/** Match only the line up to the caret. A picked suggestion is ordinary Markdown. */
export function docCompletion(api: Api, queries: QueryClient, home: () => string | undefined, pickFiles: () => (() => void) | undefined) {
  const complete: CompletionSource = async ({ state, pos }) => {
    if (state.readOnly || !state.selection.main.empty) return null;
    const views = blockChoices(state, pos, home(), pickFiles());
    if (views !== null) return views;
    const line = state.doc.lineAt(pos);
    const prefix = line.text.slice(0, pos - line.from);
    const token = completionAt(prefix, prefix.length);
    const ref = /(?<![A-Za-z0-9_-])([DT])-([\p{L}\p{N}_-]{0,64})$/u.exec(prefix);
    if (!ref && !token) return null;
    const from = line.from + (token?.start ?? ref!.index);
    const staleTime = LIVE_QUERY_STALE_TIME;
    let options: Completion[];
    try {
      if (token?.kind === "mention") {
        const { actors } = await queries.fetchQuery({ queryKey: ["actors"], queryFn: () => api.actors(), staleTime });
        options = matchActors(actors, token.query, 12).map((actor) => ({ label: "@" + actor.handle, detail: actor.display_name }));
      } else if (token?.kind === "channel") {
        // Channel creation does not emit `channels:updated`, so inherit `PAGE_QUERY_DEFAULTS`'s bounded staleTime.
        const { channels } = await queries.fetchQuery({ queryKey: ["channels"], queryFn: () => api.channels() });
        options = matchChannels(channels, token.query, 12).map((channel) => ({ label: "#" + channelCompletionName(channel) }));
      } else if (ref?.[1] === "D") {
        const { docs } = await queries.fetchQuery({ queryKey: ["docs", "list"], queryFn: () => api.docs(), staleTime });
        options = referenceOptions(docs, ref[2]!);
      } else {
        const [open, closed] = await Promise.all([
          queries.fetchQuery({ queryKey: ["tasks", "open"], queryFn: () => api.tasks("open", OPEN_TASKS_FETCHED), staleTime }),
          queries.fetchQuery({ queryKey: ["tasks", "closed", "completion"], queryFn: () => api.tasks("closed", COMPLETION_TASKS_FETCHED), staleTime }),
        ]);
        options = referenceOptions([...open.tasks, ...closed.tasks], ref![2]!);
      }
    } catch {
      // A missing suggestion list must never interrupt writing offline.
      return null;
    }
    return options.length ? { from, options, filter: false } : null;
  };
  return [
    // For a moment after each letter it looks for something to offer, and would take an Escape meant for the page.
    Prec.highest(keymap.of([{ key: "Escape", run: (view) => currentCompletions(view.state).length === 0 && closeCompletion(view) && false }])),
    autocompletion({ override: [complete], icons: false, interactionDelay: 0, tooltipClass: () => "doc-completion" }),
    clearOfSaveBar,
    Prec.high(keymap.of([{ key: "Tab", run: acceptCompletion }])),
  ];
}
