import { PANEL_MODEL_PATTERN, RUNTIME_CATALOG_LIMITS, type IsolatedPanelRuntime, type RunnerDto, type RuntimeModelDto } from "@pier/shared/protocol";

import type { Choice, Choices } from "../agents/modelChoices.ts";

type Computer = Pick<RunnerDto, "accepts_work" | "runtimes" | "disabled_runtimes">;
const modelName = new RegExp(PANEL_MODEL_PATTERN);

export function isolatedCatalogs(computers: readonly Computer[], runtime: IsolatedPanelRuntime) {
  return computers.flatMap((computer) => {
    const catalog = computer.runtimes?.[runtime];
    return computer.accepts_work && !computer.disabled_runtimes?.includes(runtime) && catalog?.status === "ok" && catalog.isolated_panel === true ? [catalog.models] : [];
  });
}

export type IsolatedCatalogs = readonly (readonly RuntimeModelDto[])[];

/**
 * The server picks the computer at dispatch time. Offer each reported ID once, name a default only if the
 * computers agree and keep the reader's choice visible if a catalog refresh changes what is offered.
 */
export function panelModelChoices(catalogs: IsolatedCatalogs, selected: string | null): Choices {
  const defaults = new Set(catalogs.map((models) => models.find((model) => model.default)?.id));
  const [usual] = defaults;
  const labels = new Map<string, string>();
  const counts = new Map<string, number>();
  for (const models of catalogs) {
    for (const { id, display_name } of models) {
      if (id === "default" || id.length > RUNTIME_CATALOG_LIMITS.id || !modelName.test(id) || labels.has(id)) continue;
      const label = display_name?.trim() || id;
      labels.set(id, label);
      counts.set(label, (counts.get(label) ?? 0) + 1);
    }
  }
  const named = defaults.size === 1 && usual !== undefined ? labels.get(usual) : undefined;
  const options: Choice[] = [
    { value: null, label: named === undefined ? "Computer default" : `Computer default (${named})` },
  ];
  for (const [value, name] of labels) {
    const ambiguous = counts.get(name) !== 1 || name === options[0]!.label;
    options.push({ value, label: ambiguous ? `${name} (${value})` : name });
  }
  if (selected !== null && !labels.has(selected)) options.push({ value: selected, label: selected });
  if (selected !== null && (catalogs.length === 0 || catalogs.some((models) => !models.some(({ id }) => id === selected)))) {
    return { options, note: "The computer Pier picks may not support this model." };
  }
  return { options };
}
