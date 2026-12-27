import type { ReactNode } from "react";

import { CHART_SECTION } from "./chartSamples.tsx";
import { CONTROL_SECTIONS } from "./controlSamples.tsx";
import { SHEET_SECTION } from "./sheetSamples.tsx";
import { STATUS_SECTIONS } from "./statusSamples.tsx";

/** One shared control, by the name it is exported under, working as a page uses it. */
export interface KitSample {
  /** The export, as a page imports it. `tests/uiKitSamples.test.ts` wants one sample for each. */
  readonly name: string;
  readonly from: "@pier/design/bits" | "@pier/design/charts" | "@pier/design/kit" | "@pier/design/kitSelect" | "@pier/design/Segmented";
  /** When to reach for it. */
  readonly use: string;
  /** How a page writes it. */
  readonly code: string;
  readonly sample: ReactNode;
}

/** A need a page has, as D-239 §1 groups them. */
export interface KitSection {
  readonly id: string;
  readonly title: string;
  readonly samples: readonly KitSample[];
}

/**
 * The samples of this package, grouped by need. The public page (`site/`) and the UI Kit of whoever builds Pier
 * (`packages/web/kit.html`) both show them, so they use nothing but the package.
 */
export const KIT_SECTIONS: readonly KitSection[] = [...CONTROL_SECTIONS, SHEET_SECTION, ...STATUS_SECTIONS, CHART_SECTION];
