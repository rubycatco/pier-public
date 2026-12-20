import { useEffect, useState } from "react";

import { HEADER, PAGE_TITLE } from "../ui/bits.tsx";
import { Segmented } from "../ui/Segmented.tsx";

const SCHEMES = ["light", "dark", "both"] as const;
type Scheme = (typeof SCHEMES)[number];
const SCHEME_LABELS: Readonly<Record<Scheme, string>> = { light: "Light", dark: "Dark", both: "Both" };

/** Fill the window, or a desktop, tablet or phone of that many CSS pixels. */
const WIDTHS = ["fill", "1280", "768", "390"] as const;
type Width = (typeof WIDTHS)[number];
const WIDTH_LABELS: Readonly<Record<Width, string>> = { fill: "Fill", "1280": "1280", "768": "768", "390": "390" };

function choice<T extends string>(key: string, options: readonly T[], fallback: T): T {
  const value = new URLSearchParams(location.search).get(key);
  return options.find((option) => option === value) ?? fallback;
}

/**
 * The samples in a frame per color scheme, at the chosen width: a frame's `color-scheme` is what `prefers-color-scheme`
 * answers inside it, and its width is what the breakpoints see, so both modes and a phone show side by side. Its outline
 * is a ring, which takes none of that width. Filling a narrow window, each frame keeps the window's width and the row
 * scrolls sideways. The choice stays in the address, and `#NAME` opens the frames at that sample.
 */
export function KitFrames() {
  const [scheme, setScheme] = useState<Scheme>(() => choice("scheme", SCHEMES, "both"));
  const [width, setWidth] = useState<Width>(() => choice("width", WIDTHS, "fill"));
  const [hash] = useState(() => location.hash);
  useEffect(() => {
    const url = new URL(location.href);
    url.searchParams.set("scheme", scheme);
    url.searchParams.set("width", width);
    history.replaceState(null, "", url);
  }, [scheme, width]);
  const shown = scheme === "both" ? (["light", "dark"] as const) : [scheme];
  return (
    <main className="flex h-full flex-col">
      <header className={HEADER}>
        <h1 className={PAGE_TITLE}>Pier UI Kit</h1>
        <span className="text-xs text-ink-600 max-md:hidden dark:text-ink-300">Real components from src/ui, on the dev server only</span>
        <div className="ml-auto flex flex-wrap items-center gap-2">
          <Segmented label="Color scheme" options={SCHEMES} labels={SCHEME_LABELS} value={scheme} onChange={setScheme} />
          <Segmented label="Frame width in CSS pixels" options={WIDTHS} labels={WIDTH_LABELS} value={width} onChange={setWidth} />
        </div>
      </header>
      <div className="flex min-h-0 flex-1 gap-4 overflow-x-auto p-4">
        {shown.map((mode) => {
          const what = `${mode === "light" ? "Light" : "Dark"}, ${width === "fill" ? "filling the window" : `${width} px wide`}`;
          return (
            <figure key={mode} className="flex min-h-0 flex-col gap-1" style={width === "fill" ? { flex: "1 0 0", minWidth: "min(100%, 390px)" } : { flex: "none" }}>
              <figcaption className="text-xs font-medium text-ink-600 dark:text-ink-300">{what}</figcaption>
              <iframe
                title={`UI Kit samples: ${what}`}
                src={`/kit.html?frame${hash}`}
                data-kit-frame={mode}
                className="min-h-0 flex-1 rounded-xl ring-1 ring-ink-200 dark:ring-ink-700/70"
                style={{ colorScheme: mode, width: width === "fill" ? "100%" : `${width}px` }}
              />
            </figure>
          );
        })}
      </div>
    </main>
  );
}
