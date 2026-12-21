import {
  ADVISOR_NAME_PATTERN,
  PANEL_LIMITS,
  type ChannelAdvisorDto,
  type ChannelAdvisorInput,
} from "@pier/shared/protocol";

import { effortOptions } from "../agents/modelChoices.ts";
import type { Api } from "../api/client.ts";
import type { IsolatedCatalogs } from "../panels/isolatedModels.ts";

/** Match the model each computer would run, including its first model if it names no default. */
export function advisorEfforts(catalogs: IsolatedCatalogs, model: string | null, effort: string | null) {
  const entries = catalogs.flatMap((models) => {
    const entry = model === null ? models.find((each) => each.default) ?? models[0] : models.find((each) => each.id === model);
    if (!entry) return [];
    // The runner can report free-form levels. Only offer values accepted by the advisor settings endpoint.
    return [{ ...entry, effort_levels: entry.effort_levels?.filter((level) => /^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(level)) }];
  });
  return effortOptions(entries, effort);
}

export type AdvisorChange =
  | { readonly save: ChannelAdvisorInput }
  | { readonly remove: string }
  | { readonly makeDefault: string };

function nextList(current: readonly ChannelAdvisorDto[], change: AdvisorChange): readonly ChannelAdvisorInput[] {
  if ("remove" in change) return current.filter((each) => each.id !== change.remove);
  if ("makeDefault" in change) {
    return current.toSorted((a, b) => Number(b.id === change.makeDefault) - Number(a.id === change.makeDefault));
  }
  const { name: raw, ...settings } = change.save;
  const name = raw?.trim();
  if (name && !new RegExp(ADVISOR_NAME_PATTERN).test(name)) {
    throw new Error("Use 1–24 lowercase letters, digits or hyphens. Start with a letter or digit.");
  }
  if (name && current.some((each) => each.id !== settings.id && each.name === name)) {
    throw new Error(`This channel already has an advisor named ${name}.`);
  }
  const advisor = name ? { ...settings, name } : settings;
  if (settings.id !== undefined) return current.map((each) => each.id === settings.id ? advisor : each);
  if (current.length >= PANEL_LIMITS.maxAdvisors) throw new Error(`A channel can have up to ${PANEL_LIMITS.maxAdvisors} advisors.`);
  return [...current, advisor];
}

/**
 * PATCH replaces the ordered list. Resolve the channel by immutable id and refuse a stale edit, including a retry
 * after an add whose reply was lost. An id the server no longer knows would silently create a new advisor.
 */
export async function changeAdvisors(
  api: Pick<Api, "channels" | "setChannelAdvisors">,
  channelId: string,
  before: readonly ChannelAdvisorDto[],
  change: AdvisorChange,
) {
  const advisors = nextList(before, change);
  const { channels } = await api.channels();
  const channel = channels.find((each) => each.id === channelId);
  if (channel?.name == null || channel.archived_at != null || channel.advisors === undefined) {
    throw new Error("This channel’s advisors are no longer available.");
  }
  const current = channel.advisors;
  if (before.length !== current.length || before.some((old, index) => {
    const now = current[index]!;
    return old.id !== now.id || old.name !== now.name || old.runtime !== now.runtime || old.model !== now.model || old.effort !== now.effort;
  })) {
    throw new Error("The advisors changed. Check the latest list and start your edit again.");
  }
  return api.setChannelAdvisors(channel.name, { advisors });
}
