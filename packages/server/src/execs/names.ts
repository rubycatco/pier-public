/**
 * The full names models are called by (`pier exec`, D-385 §2) and chosen by for a Task (tasks/taskModel.ts): runtime, model
 * and effort in one word, such as `codex-gpt-6.3-astra-xhigh`. They are made from what a computer says its runtimes offer,
 * and one that is asked for is compared with them whole, never taken apart: a name nobody offers calls nothing, however
 * close it comes. How a name is spelled is one matter, here; what may be done with the model is another.
 */

import type { RuntimeCatalogDto, RuntimeModelDto } from "@pier/shared/protocol";

export interface NamedModel {
  readonly name: string;
  readonly runtime: string;
  /** As the runtime is asked for it. */
  readonly model: string;
  readonly effort: string | null;
  /** The model as its runtime shows it, without the effort. */
  readonly shown: string;
}

/** As the page shows it, in lower case, with a dash for whatever is no letter, digit or dot. */
const slug = (text: string): string =>
  text
    .toLowerCase()
    .replace(/[^a-z0-9.]+/g, "-")
    .replace(/^-+|-+$/g, "");

/** A model named like its runtime names it once (`grok-4.7`); one without efforts to choose from ends there. */
function namesOf(runtime: string, model: RuntimeModelDto): NamedModel[] {
  const own = slug(model.display_name ?? model.id) || slug(model.id);
  const shown = model.display_name ?? model.id;
  const base = own === runtime || own.startsWith(`${runtime}-`) ? own : `${runtime}-${own}`;
  const efforts = model.effort_levels ?? [];
  if (efforts.length === 0) return [{ name: base, runtime, model: model.id, effort: null, shown }];
  return efforts.map((effort) => ({ name: `${base}-${slug(effort)}`, runtime, model: model.id, effort, shown }));
}

/** Every model of one runtime's catalog, by name; of two models shown alike, the first. */
export function modelsNamed(runtime: string, catalog: RuntimeCatalogDto | undefined): ReadonlyMap<string, NamedModel> {
  const named = new Map<string, NamedModel>();
  if (catalog?.status !== "ok") return named;
  for (const each of catalog.models.flatMap((model) => namesOf(runtime, model))) if (!named.has(each.name)) named.set(each.name, each);
  return named;
}

/** Of those, what `pier exec` can call: nothing where the daemon does not run the runtime for it (`exec`). */
export const namedModels = (runtime: string, catalog: RuntimeCatalogDto | undefined): ReadonlyMap<string, NamedModel> =>
  catalog?.status === "ok" && catalog.exec !== undefined ? modelsNamed(runtime, catalog) : new Map();

/** The full name of a model asked for with `effort`, as a runtime that shows it as `shown` has it. */
export const fullName = (runtime: string, { id, shown }: { readonly id: string; readonly shown: string | null }, effort: string | null): string =>
  namesOf(runtime, { id, ...(shown === null ? {} : { display_name: shown }), ...(effort === null ? {} : { effort_levels: [effort] }) })[0]!.name;
