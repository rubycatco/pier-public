import { useLayoutEffect, useRef, type Ref } from "react";

import { addSkyStrip } from "../windowSky.ts";

/** The part of the window's sky behind this end of a header or sidebar. Goes last in it (UI_KIT.md, One look). */
export function SkyStrip({ ref }: { readonly ref?: Ref<HTMLDivElement> }) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  useLayoutEffect(() => addSkyStrip(canvasRef.current!), []);
  return <div ref={ref} aria-hidden="true" className="sky-strip"><canvas ref={canvasRef} /></div>;
}
