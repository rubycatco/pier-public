/** How the page says which model did, does or is to do something, from its full name (D-385 §2). `ModelName` draws it. */

import type { TaskModelDto } from "@pier/shared/protocol";

/** What stands beside the icon of its runtime: `codex-gpt-6.3-astra-xhigh` is `gpt-6.3-astra` with the effort `xhigh`. */
export function modelWords({ name, runtime, effort }: TaskModelDto): { readonly model: string; readonly effort: string | null } {
  const ending = effort === null ? "" : `-${effort.toLowerCase()}`;
  const whole = ending !== "" && name.endsWith(ending) ? name.slice(0, -ending.length) : name;
  const rest = whole.startsWith(`${runtime}-`) ? whole.slice(runtime.length + 1) : whole;
  // A model that is named like its runtime keeps the name: `grok-4.7`, not `4.7`.
  return { model: /^[a-z]/.test(rest) ? rest : whole, effort };
}

/** The same in one line of text. */
export function modelText(model: TaskModelDto): string {
  const words = modelWords(model);
  return words.effort === null ? words.model : `${words.model} ${words.effort}`;
}
