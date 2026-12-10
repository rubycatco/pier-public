/**
 * International Morse Code schedule and timer controller for the `Pier` wordmark beacon easter egg.
 *
 * Clicking the signal-orange beacon dot flashes `P · I · E · R` (`.--. .. . .-.`) in standard
 * ITU timing (`dit = 1`, `dah = 3`, intra-letter gap = `1`, inter-letter gap = `3`), or displays
 * a single calm acknowledgement state when `prefers-reduced-motion: reduce` is enabled.
 */

export type MorseBeaconPhase = "idle" | "on" | "off" | "acknowledged";

export const PIER_MORSE_CODE = ".--. .. . .-.";
export const MORSE_UNIT_MS = 110;
export const MORSE_REDUCED_MOTION_MS = 1_200;

export interface MorseTimelineStep {
  readonly phase: Exclude<MorseBeaconPhase, "idle">;
  readonly durationMs: number;
}

export interface MorseScheduleOptions {
  readonly unitMs?: number | undefined;
  readonly reducedMotion?: boolean | undefined;
  readonly reducedMotionMs?: number | undefined;
}

/** Builds the step-by-step phase timeline for an International Morse Code sequence. */
export function buildMorseSchedule(
  code: string = PIER_MORSE_CODE,
  options: MorseScheduleOptions = {},
): readonly MorseTimelineStep[] {
  const unitMs = Math.max(10, options.unitMs ?? MORSE_UNIT_MS);
  const reducedMotionMs = Math.max(50, options.reducedMotionMs ?? MORSE_REDUCED_MOTION_MS);
  if (options.reducedMotion === true) {
    return [{ phase: "acknowledged", durationMs: reducedMotionMs }];
  }

  const letters = code
    .trim()
    .split(/\s+/)
    .filter((letter) => letter.length > 0);
  if (letters.length === 0) return [];

  const steps: MorseTimelineStep[] = [{ phase: "off", durationMs: unitMs }];
  for (let letterIndex = 0; letterIndex < letters.length; letterIndex += 1) {
    const letter = letters[letterIndex]!;
    let emittedInLetter = false;
    for (const symbol of letter) {
      if (symbol !== "." && symbol !== "-") continue;
      if (emittedInLetter) {
        steps.push({ phase: "off", durationMs: unitMs });
      }
      steps.push({ phase: "on", durationMs: symbol === "-" ? unitMs * 3 : unitMs });
      emittedInLetter = true;
    }
    if (emittedInLetter && letterIndex < letters.length - 1) {
      steps.push({ phase: "off", durationMs: unitMs * 3 });
    }
  }
  if (steps.length === 1) return [];
  steps.push({ phase: "off", durationMs: unitMs * 2 });
  return steps;
}

export interface ReducedMotionWindowLike {
  matchMedia?(query: string): { readonly matches: boolean };
}

/** True when the browser requests reduced motion (`prefers-reduced-motion: reduce`). */
export function prefersReducedMotion(
  win: ReducedMotionWindowLike | undefined = typeof window === "undefined" ? undefined : window,
): boolean {
  try {
    return win?.matchMedia?.("(prefers-reduced-motion: reduce)").matches === true;
  } catch {
    return false;
  }
}

export interface WordmarkMorseControllerOptions {
  readonly code?: string | undefined;
  readonly unitMs?: number | undefined;
  readonly reducedMotionMs?: number | undefined;
  readonly reducedMotion?: (() => boolean) | undefined;
  onPhase(phase: MorseBeaconPhase): void;
}

export interface WordmarkMorseController {
  /** Starts (or cleanly restarts) the Morse beacon sequence. */
  trigger(): void;
  /** Cancels any pending timer and returns the beacon to `"idle"`. */
  stop(): void;
}

/** Drives timed phase transitions for the wordmark beacon while preventing overlapping timers. */
export function createWordmarkMorseController(
  options: WordmarkMorseControllerOptions,
): WordmarkMorseController {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let active = false;

  const clearPending = (): void => {
    if (timer !== undefined) {
      clearTimeout(timer);
      timer = undefined;
    }
  };

  return {
    trigger() {
      clearPending();
      const steps = buildMorseSchedule(options.code ?? PIER_MORSE_CODE, {
        unitMs: options.unitMs,
        reducedMotion: options.reducedMotion?.() ?? prefersReducedMotion(),
        reducedMotionMs: options.reducedMotionMs,
      });
      if (steps.length === 0) {
        active = false;
        options.onPhase("idle");
        return;
      }
      active = true;
      const runStep = (index: number): void => {
        if (!active) return;
        const step = steps[index];
        if (step === undefined) {
          active = false;
          options.onPhase("idle");
          return;
        }
        options.onPhase(step.phase);
        timer = setTimeout(() => {
          timer = undefined;
          runStep(index + 1);
        }, step.durationMs);
      };
      runStep(0);
    },
    stop() {
      clearPending();
      if (active) {
        active = false;
        options.onPhase("idle");
      }
    },
  };
}
