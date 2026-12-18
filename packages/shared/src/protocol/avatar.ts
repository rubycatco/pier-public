/** Maximum length of a user-chosen `avatar_seed`. */
export const MAX_AVATAR_SEED_LENGTH = 64;

/** True when `seed` is a trimmed, single-line string within `MAX_AVATAR_SEED_LENGTH` and free of control characters. */
export function isValidAvatarSeed(seed: string): boolean {
  if (seed.length === 0 || seed.length > MAX_AVATAR_SEED_LENGTH) return false;
  if (seed.trim() !== seed) return false;
  for (const ch of seed) {
    const code = ch.codePointAt(0) ?? 0;
    if (code <= 0x1f || (code >= 0x7f && code <= 0x9f)) return false;
  }
  return true;
}

/** The existing profile field holds a fixed portrait ID. A colon keeps IDs distinct from handles. */
export const CAT_PORTRAITS = [
  "pier:pick", "pier:bighead", "pier:tibo", "pier:scout",
  "pier:calico", "pier:bell", "pier:tuxedo", "pier:headphones",
  "pier:captain", "pier:shades", "pier:beret", "pier:diver",
] as const;
export type CatPortrait = (typeof CAT_PORTRAITS)[number];

// Only explicit choices use the full list. Default cats depend on the original order and length.
export const TIDEPOOL_PORTRAITS = [
  "pier:seal", "pier:whale", "pier:octopus", "pier:puffin",
  "pier:jelly", "pier:turtle", "pier:crab", "pier:otter",
  "pier:clownfish", "pier:gull", "pier:puffer", "pier:hermit",
] as const;
export const WORKSHOP_PORTRAITS = [
  "pier:terminal", "pier:camera", "pier:radio", "pier:handheld",
  "pier:clock", "pier:tv", "pier:tape", "pier:toaster",
  "pier:fan", "pier:typewriter", "pier:telephone", "pier:floppy",
] as const;
export const WOODLAND_POST_PORTRAITS = [
  "pier:fox", "pier:bunny", "pier:owl", "pier:frog",
  "pier:hedgehog", "pier:fawn", "pier:panda", "pier:corgi",
  "pier:chick", "pier:raccoon", "pier:bear", "pier:bat",
] as const;
export const DINER_PORTRAITS = [
  "pier:riceball", "pier:toast", "pier:float", "pier:ramen",
  "pier:bun", "pier:shortcake", "pier:burger", "pier:coffee",
  "pier:shrimp", "pier:flan", "pier:cone", "pier:dango",
] as const;
export const NIGHT_WATCH_PORTRAITS = [
  "pier:crescent", "pier:saturn", "pier:astronaut", "pier:rocket",
  "pier:sun", "pier:visitor", "pier:saucer", "pier:star",
  "pier:earth", "pier:comet", "pier:satellite", "pier:telescope",
] as const;
export const AGENT_PORTRAITS = [
  ...CAT_PORTRAITS, ...TIDEPOOL_PORTRAITS, ...WORKSHOP_PORTRAITS,
  ...WOODLAND_POST_PORTRAITS, ...DINER_PORTRAITS, ...NIGHT_WATCH_PORTRAITS,
] as const;
export type AgentPortrait = (typeof AGENT_PORTRAITS)[number];

export const HUMAN_PORTRAITS = [
  "pier:blue-cap", "pier:yellow-hat", "pier:red-knit", "pier:hibiscus",
  "pier:spectacles", "pier:skipper", "pier:topknot", "pier:sou-wester",
  "pier:lilac", "pier:teal-cap", "pier:red-beret", "pier:silver",
] as const;
