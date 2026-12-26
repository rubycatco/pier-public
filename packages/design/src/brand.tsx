/** Pier's own name and mark (`brand.css`). The public package leaves them out (`index.ts`): in another product they would say that Pier made it. */
import { useCallback, useEffect, useRef, useState } from "react";

import {
  createWordmarkMorseController,
  type MorseBeaconPhase,
  type WordmarkMorseController,
} from "./wordmarkMorse.ts";

export function PierMark({ className }: { readonly className: string }) {
  return <span aria-hidden="true" data-pier-mark="" className={`block shrink-0 ${className}`} />;
}

/** Clicking the beacon flashes `PIER` in Morse code. */
export function Wordmark({ large = false, compact = false }: { readonly large?: boolean; readonly compact?: boolean }) {
  const [beaconPhase, setBeaconPhase] = useState<MorseBeaconPhase>("idle");
  const mountedRef = useRef(true);
  const morseRef = useRef<WordmarkMorseController | undefined>(undefined);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      morseRef.current?.stop();
      morseRef.current = undefined;
    };
  }, []);

  const handleBeaconClick = useCallback(() => {
    morseRef.current ??= createWordmarkMorseController({
      onPhase: (phase) => {
        if (mountedRef.current) setBeaconPhase(phase);
      },
    });
    morseRef.current.trigger();
  }, []);

  return (
    <button
      type="button"
      aria-label="Flash Pier in Morse code"
      className={`pixel-wordmark ${compact ? "size-8" : large ? "w-[138px]" : "w-[92px]"}`}
      data-compact={compact || undefined}
      data-beacon-phase={beaconPhase}
      onClick={handleBeaconClick}
    />
  );
}
