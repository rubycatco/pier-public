/**
 * Task reviews and executors as the page shows them while they run (T-1231): how they are named and grouped. An executor is a
 * model an agent called once with `pier exec`; its name is the full name of the model, after the one that the channel's guide
 * gives it when it was called by that.
 */

import type { LivePanelRunDto, PanelKind } from "@pier/shared/protocol";

const FAMILY_NAMES: Readonly<Record<string, string>> = { claude: "Claude", codex: "Codex" };

/** The model family a panel's runtime stands for (`claude` is `Claude`); another runtime by its own name. */
export function panelRuntimeName(runtime: string): string {
  return FAMILY_NAMES[runtime] ?? (runtime === "" ? "A model" : runtime[0]!.toUpperCase() + runtime.slice(1));
}

/** Names in a sentence: `Claude`, `Claude and Codex`, `Claude, Codex and Pi`. */
export function joinNames(names: readonly string[]): string {
  if (names.length <= 1) return names[0] ?? "";
  return `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`;
}

/**
 * The models still at work in one conversation, of one kind, oldest first. Those that started at once go by name, so that
 * no line changes places when the list is read again.
 */
export function livePanelRunsIn(panels: readonly LivePanelRunDto[] | undefined, conversationId: string, kind: PanelKind): LivePanelRunDto[] {
  return (panels ?? [])
    .filter((run) => run.kind === kind && run.conversation?.id === conversationId)
    .toSorted((one, other) =>
      Date.parse(one.started_at) - Date.parse(other.started_at) ||
      nameOf(one).localeCompare(nameOf(other)) ||
      one.id.localeCompare(other.id),
    );
}

const PANEL_NAMES = { review: "Review", exec: "Executor" } as const;

export function panelRunName(run: Pick<LivePanelRunDto, "kind" | "trigger">): string {
  return run.kind === "review" && run.trigger === "pr" ? "Pull request review" : PANEL_NAMES[run.kind];
}

/** Name only the kinds actually running, once each, in a stable order. */
export function livePanelHeading(runs: readonly Pick<LivePanelRunDto, "kind">[]): string {
  const kinds = new Set(runs.map((run) => run.kind));
  const names = (["review", "exec"] as const).filter((kind) => kinds.has(kind));
  return joinNames(names.map((kind, index) => `${index === 0 ? PANEL_NAMES[kind] : PANEL_NAMES[kind].toLowerCase()}s`));
}

/** An executor by its full name, a reviewing model by its family. */
export const nameOf = (run: Pick<LivePanelRunDto, "name" | "runtime" | "called_as">): string => {
  const full = run.name ?? panelRuntimeName(run.runtime);
  return run.called_as === undefined ? full : `${run.called_as} (${full})`;
};

/** How many models are at work, by what they are there for: `1 in reviews · 2 executors`. */
export function livePanelCount(runs: readonly Pick<LivePanelRunDto, "kind">[]): string {
  const executors = runs.filter((run) => run.kind === "exec").length;
  const reviewing = runs.length - executors;
  return [
    ...(reviewing === 0 ? [] : [`${reviewing} in reviews`]),
    ...(executors === 0 ? [] : [`${executors} ${executors === 1 ? "executor" : "executors"}`]),
  ].join(" · ");
}

/** What a screen reader hears of a model at work, and of the button that stops it. */
export function panelRunLabels(run: Pick<LivePanelRunDto, "kind" | "trigger">, name: string): { readonly atWork: string; readonly stop: string } {
  if (run.kind === "exec") return { atWork: `${name} is at work as an executor`, stop: `Stop ${name}, an executor` };
  const what = panelRunName(run).toLowerCase();
  return { atWork: `${name} is at work on a ${what}`, stop: `Stop ${name} in this ${what}` };
}

/** Say whether stopping one model ends the whole panel. */
export function stopNote(run: LivePanelRunDto, live: readonly LivePanelRunDto[]): string {
  const name = nameOf(run);
  const what = PANEL_NAMES[run.kind].toLowerCase();
  const others = live.filter((each) => each.panel_id === run.panel_id && each.id !== run.id).map(nameOf);
  if (run.kind === "exec") {
    const rest = others.length === 0 ? "No other executor is at work on this call" : `${joinNames(others)} ${others.length === 1 ? "goes" : "go"} on`;
    return `This stops ${name}, which has a few seconds to hand over what it wrote. ${rest}.`;
  }
  if (others.length === 0) return `This ends the ${what} at once: no other model is at work on it, and its card says ${name} was stopped.`;
  return `This stops ${name} at once and its card says so; ${joinNames(others)} ${others.length === 1 ? "goes" : "go"} on with the ${what}.`;
}

/** Runs listed panel by panel, each panel's models together in the order they were invited, oldest panel first. */
export function byPanel<Run extends Pick<LivePanelRunDto, "panel_id" | "started_at">>(runs: readonly Run[]): Run[] {
  const first = new Map<string, number>();
  for (const run of runs) {
    const at = Date.parse(run.started_at);
    first.set(run.panel_id, Math.min(first.get(run.panel_id) ?? at, at));
  }
  return runs
    .map((run, index) => ({ run, index }))
    .toSorted((one, other) =>
      (first.get(one.run.panel_id)! - first.get(other.run.panel_id)!) ||
      one.run.panel_id.localeCompare(other.run.panel_id) ||
      one.index - other.index,
    )
    .map(({ run }) => run);
}

/** What is said of the executors called from one conversation, in one call or several, above their names. */
export function calledWords(runs: readonly Pick<LivePanelRunDto, "panel_id">[]): { readonly doing: string; readonly started: string; readonly ends: string } {
  const one = runs.length === 1;
  return {
    doing: one ? "An executor is at work." : `${runs.length} executors are at work.`,
    started: new Set(runs.map((run) => run.panel_id)).size > 1 ? "The first started" : "Started",
    ends: one ? "Its report lands here." : "Their reports land here.",
  };
}

/** A fresh key for one press of a button that starts a panel: sent twice, the server starts it once. */
export function panelRequestKey(): string {
  return crypto.randomUUID();
}
