/**
 * The models and efforts an agent may be set to, from what the runtimes on its computer said they offer
 * (`RunnerDto.runtimes`). The first choice is always the runtime's own default; a value the agent has that is no
 * longer offered stays a choice, so that opening the form never changes it.
 */

import { OWN_CLAUDE_ACCOUNT, type RunnerDto, type RuntimeModelDto } from "@pier/shared/protocol";

import { accountName, CLAUDE } from "./claudeAccounts.ts";

interface Choice {
  /** Null: the runtime's default. */
  readonly value: string | null;
  readonly label: string;
}

interface Choices {
  readonly options: readonly Choice[];
  /** Why there is nothing to choose from beyond the default, when there is a reason to say. */
  readonly note?: string;
}

/** The runtime's own default, named when the runtime says which it is. */
const DEFAULT = "Default";
const defaultNamed = (name: string | undefined): string => (name === undefined ? DEFAULT : `${DEFAULT} (${name})`);

/**
 * What the runtime offers on the computer, or why that is not known. `account` is the Claude account the agent uses
 * first, as its plan may offer other models than the computer's own sign-in.
 */
function offered(runner: RunnerDto | undefined, runtime: string, account?: string): { readonly models: readonly RuntimeModelDto[] } | { readonly note: string } {
  if (runner === undefined) return { note: "Pick a computer to see its models." };
  if (runner.disabled_runtimes?.includes(runtime)) {
    return { note: `This runtime is off on ${runner.name}. The agent will wait until you turn it on in Computers or choose another computer or runtime.` };
  }
  if (runtime === CLAUDE && account !== undefined && account !== OWN_CLAUDE_ACCOUNT) {
    const catalog = runner.claude_accounts?.accounts.find(({ name }) => name === account)?.catalog;
    if (catalog === undefined) return { note: `${runner.name} did not say what ${accountName(account)} offers.` };
    return catalog.status === "ok" ? { models: catalog.models } : { note: catalog.reason };
  }
  const catalog = runner.runtimes?.[runtime];
  if (catalog === undefined) {
    return { note: runner.runtimes === null ? `Its models are listed once the daemon on ${runner.name} connects.` : `${runner.name} did not say.` };
  }
  return catalog.status === "ok" ? { models: catalog.models } : { note: catalog.reason };
}

const keeping = (options: Choice[], current: string | null): Choice[] =>
  current === null || options.some((option) => option.value === current) ? options : [...options, { value: current, label: `${current} (not offered)` }];

export function modelChoices(runner: RunnerDto | undefined, runtime: string, current: string | null, account?: string): Choices {
  const found = offered(runner, runtime, account);
  if ("note" in found) return { options: keeping([{ value: null, label: DEFAULT }], current), note: found.note };
  const usual = found.models.find((model) => model.default === true);
  return {
    options: keeping(
      [
        { value: null, label: defaultNamed(usual?.display_name ?? usual?.id) },
        ...found.models.map((model) => ({ value: model.id, label: model.display_name ?? model.id })),
      ],
      current,
    ),
  };
}

/** The efforts the chosen model takes; with no model chosen, those of the one the runtime would use, when it says. */
export function effortChoices(runner: RunnerDto | undefined, runtime: string, model: string | null, current: string | null, account?: string): Choices {
  const found = offered(runner, runtime, account);
  if ("note" in found) return { options: keeping([{ value: null, label: DEFAULT }], current) };
  const entry = model === null ? found.models.find((m) => m.default === true) : found.models.find((m) => m.id === model);
  const levels = [...new Set(entry?.effort_levels)];
  const usual = entry?.default_effort;
  return {
    options: keeping([{ value: null, label: defaultNamed(usual) }, ...levels.map((level) => ({ value: level, label: level }))], current),
    ...(levels.length > 0
      ? {}
      : { note: entry === undefined ? "Pick a model to see the efforts it takes." : "The runtime lists no efforts for this model." }),
  };
}

/** The effort to keep once the model changes: the same one when the new model takes it, else the default. */
export function effortAfterModelChange(runner: RunnerDto | undefined, runtime: string, model: string | null, effort: string | null, account?: string): string | null {
  return effortChoices(runner, runtime, model, null, account).options.some((option) => option.value === effort) ? effort : null;
}

/**
 * An agent's model by the name its edit form gives it (`Fable 5.2`, `Default (Fable 5.2)`), so the list and the form
 * agree; the id when the computer does not list it.
 */
export function modelLabel(runner: RunnerDto | undefined, runtime: string, model: string | null, account?: string): string {
  const found = offered(runner, runtime, account);
  if (model === null) {
    const usual = "note" in found ? undefined : found.models.find((entry) => entry.default === true);
    const named = defaultNamed(usual?.display_name ?? usual?.id);
    return named === DEFAULT ? "Default model" : named;
  }
  if ("note" in found) return model;
  return found.models.find((entry) => entry.id === model)?.display_name ?? model;
}
