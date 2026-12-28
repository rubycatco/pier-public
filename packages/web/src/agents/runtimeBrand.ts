/**
 * Offline runtime brand icons for the browser, encoded as standalone `data:image/svg+xml` URLs.
 *
 * The SVGs under `./brands/` and their upstream attribution and license terms in `./brands/NOTICE.md`
 * are vendored verbatim from the daemon's runtime harness package and checked against it by
 * `tests/runtimeBrands.test.ts`.
 */

import type { AGENT_RUNTIMES } from "@pier/shared/protocol";

import antigravitySvg from "./brands/antigravity.svg?raw";
import claudeSvg from "./brands/claude.svg?raw";
import codexDarkSvg from "./brands/codex-on-dark.svg?raw";
import codexLightSvg from "./brands/codex-on-light.svg?raw";
import dshDarkSvg from "./brands/dsh-on-dark.svg?raw";
import dshLightSvg from "./brands/dsh-on-light.svg?raw";
import grokDarkSvg from "./brands/grok-on-dark.svg?raw";
import grokLightSvg from "./brands/grok-on-light.svg?raw";
import kimiDarkSvg from "./brands/kimi-on-dark.svg?raw";
import kimiLightSvg from "./brands/kimi-on-light.svg?raw";
import minimaxCodeSvg from "./brands/minimax-code.svg?raw";
import piSvg from "./brands/pi.svg?raw";

type KnownRuntime = (typeof AGENT_RUNTIMES)[number];

/** Standalone SVG data URLs selected for a light or dark host surface. */
export interface RuntimeBrandIcons {
  readonly light: string;
  readonly dark: string;
}

const toSvgDataUri = (svg: string): string => `data:image/svg+xml,${encodeURIComponent(svg)}`;

const claudeUri = toSvgDataUri(claudeSvg);
const antigravityUri = toSvgDataUri(antigravitySvg);
const piUri = toSvgDataUri(piSvg);
// Its own blue reads on light and dark backgrounds (OAR), so one asset serves both modes.
const minimaxCodeUri = toSvgDataUri(minimaxCodeSvg);

const RUNTIME_BRAND_ICONS = {
  claude: { light: claudeUri, dark: claudeUri },
  codex: { light: toSvgDataUri(codexLightSvg), dark: toSvgDataUri(codexDarkSvg) },
  antigravity: { light: antigravityUri, dark: antigravityUri },
  pi: { light: piUri, dark: piUri },
  kimi: { light: toSvgDataUri(kimiLightSvg), dark: toSvgDataUri(kimiDarkSvg) },
  dsh: { light: toSvgDataUri(dshLightSvg), dark: toSvgDataUri(dshDarkSvg) },
  "minimax-code": { light: minimaxCodeUri, dark: minimaxCodeUri },
  grok: { light: toSvgDataUri(grokLightSvg), dark: toSvgDataUri(grokDarkSvg) },
} as const satisfies Readonly<Record<KnownRuntime, RuntimeBrandIcons>>;

/** Returns light and dark standalone SVG data URLs for a known runtime, or `null` for an unknown one. */
export function runtimeBrandIcons(runtime: string): RuntimeBrandIcons | null {
  if (!Object.hasOwn(RUNTIME_BRAND_ICONS, runtime)) return null;
  return RUNTIME_BRAND_ICONS[runtime as KnownRuntime];
}
