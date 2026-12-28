import { memo, useContext, useLayoutEffect, useReducer, useRef, useState, useSyncExternalStore, type ComponentProps } from "react";

import { HEADER } from "@pier/design/bits";

import { getScheme, subscribeAppearance } from "../appearance.ts";
import type { TimeOfDay } from "../pixel/pageSky.ts";
import { createRetryableLoader } from "../pwa/lazyChunk.ts";
import { topBar } from "../topBar.ts";
import { isPhone, setWindowSky, skyHeight } from "../windowSky.ts";
import { InsidePane } from "./PaneContext.ts";
import { SkyStrip } from "./SkyStrip.tsx";
import { useRepaint } from "./useRepaint.ts";

/** What paints it is fetched at once but is no part of the first load. Until then the strips have the plain colors of a calm sky. */
const painter = createRetryableLoader(async () => (await import("../pixel/pageSky.ts")).skyOf);
painter.load().catch(() => undefined);

/**
 * Gives the whole window the sky of this page: goes last in the part of its header whose lower edge is the horizon.
 * `count` is how many Tasks are under way in the morning, and how many decisions wait at sunset.
 */
export function PageSky({ time, count = 0 }: { readonly time: TimeOfDay; readonly count?: number }) {
  const stripRef = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => topBar(stripRef.current!.parentElement!), []);
  const scheme = useSyncExternalStore(subscribeAppearance, getScheme);
  const [, arrived] = useReducer((times: number) => times + 1, 0);
  const paint = () => setWindowSky({ strip: stripRef.current!, arrange: painter.getLoaded()?.(time, count, scheme) ?? (() => () => true) });
  // Its strip and the others tell when they change size.
  useRepaint(paint, scheme, () => []);
  // The words of the header can move without a change in its size. It paints only what is new.
  useLayoutEffect(paint);
  useLayoutEffect(() => {
    if (painter.getLoaded() === undefined) painter.load().then(arrived, () => undefined);
    return () => setWindowSky(undefined);
  }, []);
  return <SkyStrip ref={stripRef} />;
}

/** The sky of every page without a time of day of its own. No word on it matters to it, so it is not drawn again with the page. */
export const CalmSky = memo(() => <PageSky time="calm" />);

/** The header of a page: its title and what goes beside it, with the calm sky behind them. In a pane it lies under the pane's own. */
export function PageHeader({ className = "", children, ...rest }: ComponentProps<"header">) {
  const inside = useContext(InsidePane);
  return <header {...rest} className={`${HEADER} ${className}`}>{children}{!inside && <CalmSky />}</header>;
}

/**
 * The empty header of a page on its way, with the calm sky. A page with `views` can have more lines on a phone. How many
 * shows once it is there: until then the header stays as high as the one before it.
 */
export function PageSkyAhead({ views = false }: { readonly views?: boolean }) {
  const [height] = useState(() => (views && isPhone() ? skyHeight() : undefined));
  return <div className="relative isolate h-11 shrink-0 sm:h-13" style={{ height }}><CalmSky /></div>;
}
