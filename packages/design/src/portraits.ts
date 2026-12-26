import { AGENT_PORTRAITS, CAT_PORTRAITS, HUMAN_PORTRAITS, type CatPortrait } from "@pier/shared/protocol";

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

/** An unknown or legacy seed uses the same default as an empty choice. */
export function portraitFor(handle: string, agent: boolean, saved?: string | null) {
  const choices = agent ? AGENT_PORTRAITS : HUMAN_PORTRAITS;
  const selected = saved ? choices.find((id) => id === saved) : undefined;
  return selected ?? (agent ? defaultCat(handle) : HUMAN_PORTRAITS[0]);
}
