import { acceptCompletion, autocompletion, type Completion, type CompletionSource } from "@codemirror/autocomplete";
import { Prec } from "@codemirror/state";
import { keymap } from "@codemirror/view";
import type { QueryClient } from "@tanstack/react-query";

import type { Api } from "../api/client.ts";
import { channelCompletionName, completionAt, matchActors, matchChannels } from "../messages/mention.ts";
import { OPEN_TASKS_FETCHED } from "../tasks/board.ts";

type Reference = { readonly ref: string; readonly title: string };

export function referenceOptions(items: readonly Reference[], query: string): Completion[] {
  const wanted = query.toLowerCase();
  return items
    .filter(({ title, ref }) => ref.slice(2).startsWith(wanted) || title.toLowerCase().includes(wanted))
    .toSorted((a, b) => Number(b.ref.slice(2) === wanted) - Number(a.ref.slice(2) === wanted))
    .slice(0, 12)
    .map(({ ref, title }) => ({ label: ref, detail: title }));
}

/** Match only the line up to the caret. A picked suggestion is ordinary Markdown. */
export function docCompletion(api: Api, queries: QueryClient) {
  const complete: CompletionSource = async ({ state, pos }) => {
    if (state.readOnly || !state.selection.main.empty) return null;
    const line = state.doc.lineAt(pos);
    const prefix = line.text.slice(0, pos - line.from);
    const token = completionAt(prefix, prefix.length);
    const ref = /(?<![A-Za-z0-9_-])([DT])-([\p{L}\p{N}_-]{0,64})$/u.exec(prefix);
    if (!ref && !token) return null;
    const from = line.from + (token?.start ?? ref!.index);
    const staleTime = 30_000;
    let options: Completion[];
    try {
      if (token?.kind === "mention") {
        const { actors } = await queries.fetchQuery({ queryKey: ["actors"], queryFn: () => api.actors(), staleTime });
        options = matchActors(actors, token.query, 12).map((actor) => ({ label: "@" + actor.handle, detail: actor.display_name }));
      } else if (token?.kind === "channel") {
        const { channels } = await queries.fetchQuery({ queryKey: ["channels"], queryFn: () => api.channels(), staleTime });
        options = matchChannels(channels, token.query, 12).map((channel) => ({ label: "#" + channelCompletionName(channel) }));
      } else if (ref?.[1] === "D") {
        const { docs } = await queries.fetchQuery({ queryKey: ["docs", "list"], queryFn: () => api.docs(), staleTime });
        options = referenceOptions(docs, ref[2]!);
      } else {
        const [open, closed] = await Promise.all([
          queries.fetchQuery({ queryKey: ["tasks", "open"], queryFn: () => api.tasks("open", OPEN_TASKS_FETCHED), staleTime }),
          queries.fetchQuery({ queryKey: ["tasks", "closed", "completion"], queryFn: () => api.tasks("closed", 200), staleTime }),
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
    autocompletion({ override: [complete], icons: false, interactionDelay: 0, tooltipClass: () => "doc-completion" }),
    Prec.high(keymap.of([{ key: "Tab", run: acceptCompletion }])),
  ];
}
