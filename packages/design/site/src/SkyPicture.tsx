import { useRef } from "react";

import { arrangeSky, calmSky, grainOf, paintSky, SEA, sizeCanvas, sleigh, useRepaint, useScheme, type TimeOfDay } from "./pier.ts";

export type SkyTime = TimeOfDay | "december";

/** The sky of Pier's headers, larger: the same painter with a bigger pixel. */
export function SkyPicture({ time, count, size, className = "" }: { readonly time: SkyTime; readonly count: number; readonly size: number; readonly className?: string }) {
  const paneRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const scheme = useScheme();
  const paint = () => {
    const box = paneRef.current!.getBoundingClientRect();
    const grain = grainOf(box.width < 640 ? Math.max(2, size - 2) : size);
    const width = Math.ceil(box.width / grain);
    const height = Math.ceil(box.height / grain);
    const horizon = height - SEA;
    const sky = time === "december"
      ? calmSky(horizon, width, sleigh({ working: Math.min(count, width < 130 ? 4 : 12), waiting: Math.min(6, count) }, horizon, [0, width]))
      : time === "calm" ? calmSky(horizon, width) : arrangeSky(time, count, horizon, 0, width, []);
    sizeCanvas(canvasRef.current!, width, height, grain);
    canvasRef.current!.getContext("2d")!.putImageData(new ImageData(paintSky(sky, scheme, 0, width, height), width, height), 0, 0);
  };
  useRepaint(paint, `${scheme} ${time} ${count}`, () => [paneRef.current!]);
  return <div ref={paneRef} aria-hidden="true" className={`site-sky ${className}`}><canvas ref={canvasRef} /></div>;
}
