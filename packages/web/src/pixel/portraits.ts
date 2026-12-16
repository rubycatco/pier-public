import { AGENT_PORTRAITS, CAT_PORTRAITS, HUMAN_PORTRAITS, type CatPortrait } from "@pier/shared/protocol";

import type { Theme } from "../theme.ts";

function isCatPortrait(value: string): value is CatPortrait {
  return CAT_PORTRAITS.some((id) => id === value);
}

/** Named cats match the demo. Assign other handles a fixed slot independent of roster order. */
function defaultCat(handle: string): CatPortrait {
  const named = `pier:${handle}`;
  if (isCatPortrait(named)) return named;
  let hash = 0;
  for (const ch of handle) hash = (Math.imul(hash, 31) + ch.charCodeAt(0)) >>> 0;
  // Mix in higher bits before taking a slot so similar endings do not all land together.
  const slot = (hash ^ (hash >>> 4)) >>> 0;
  return CAT_PORTRAITS[slot % CAT_PORTRAITS.length] ?? CAT_PORTRAITS[0];
}

/** Explicit choices travel across themes. Only Letterpress still draws legacy portraits. */
export function portraitFor(theme: Theme, handle: string, agent: boolean, saved?: string | null) {
  const choices = agent ? AGENT_PORTRAITS : HUMAN_PORTRAITS;
  const selected = saved ? choices.find((id) => id === saved) : undefined;
  if (selected !== undefined || theme === "letterpress") return selected;
  return agent ? defaultCat(handle) : HUMAN_PORTRAITS[0];
}
