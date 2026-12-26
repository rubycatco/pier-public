/**
 * What the page takes from Pier itself: the painters of its sky and harbor, and the choice between light and dark.
 * They follow the work in Pier, so they are on this page and not in the package.
 */
import { useSyncExternalStore } from "react";

import { getScheme, subscribeAppearance } from "../../../web/src/appearance.ts";

export { installAppearance, setAppearance } from "../../../web/src/appearance.ts";
export { layOut, WORDS_WIDTH } from "../../../web/src/pixel/allClearLayout.ts";
export { loadPainter, loadThings, paintLight, type Painter, type Things } from "../../../web/src/pixel/allClearScene.ts";
export { grainOf, sizeCanvas } from "../../../web/src/pixel/dither.ts";
export { arrangeSky, calmSky, paintSky, SEA, type TimeOfDay } from "../../../web/src/pixel/pageSky.ts";
export { sleigh } from "../../../web/src/pixel/sleigh.ts";
export { useRepaint } from "../../../web/src/ui/useRepaint.ts";

export const SCHEMES = ["light", "dark"] as const;
export type Scheme = (typeof SCHEMES)[number];
export const useScheme = (): Scheme => useSyncExternalStore(subscribeAppearance, getScheme);
