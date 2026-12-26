import { afterEach, describe, expect, it, vi } from "vitest";

import {
  buildMorseSchedule,
  createWordmarkMorseController,
  MORSE_REDUCED_MOTION_MS,
  MORSE_UNIT_MS,
  PIER_MORSE_CODE,
  prefersReducedMotion,
  type MorseBeaconPhase,
} from "./wordmarkMorse.ts";

afterEach(() => {
  vi.useRealTimers();
});

describe("wordmark Morse code beacon", () => {
  it("encodes P · I · E · R (.--. .. . .-.) with International Morse Code unit ratios", () => {
    const unit = 100;
    const steps = buildMorseSchedule(PIER_MORSE_CODE, { unitMs: unit, reducedMotion: false });
    // Lead-in off (1) + P (.--.) + gap (3) + I (..) + gap (3) + E (.) + gap (3) + R (.-.) + trail-out off (2)
    expect(steps).toEqual([
      { phase: "off", durationMs: 100 },
      // P: .--.
      { phase: "on", durationMs: 100 },
      { phase: "off", durationMs: 100 },
      { phase: "on", durationMs: 300 },
      { phase: "off", durationMs: 100 },
      { phase: "on", durationMs: 300 },
      { phase: "off", durationMs: 100 },
      { phase: "on", durationMs: 100 },
      // Inter-character gap (3 units)
      { phase: "off", durationMs: 300 },
      // I: ..
      { phase: "on", durationMs: 100 },
      { phase: "off", durationMs: 100 },
      { phase: "on", durationMs: 100 },
      // Inter-character gap (3 units)
      { phase: "off", durationMs: 300 },
      // E: .
      { phase: "on", durationMs: 100 },
      // Inter-character gap (3 units)
      { phase: "off", durationMs: 300 },
      // R: .-.
      { phase: "on", durationMs: 100 },
      { phase: "off", durationMs: 100 },
      { phase: "on", durationMs: 300 },
      { phase: "off", durationMs: 100 },
      { phase: "on", durationMs: 100 },
      // Trail-out off (2 units)
      { phase: "off", durationMs: 200 },
    ]);

    const totalDefaultMs = buildMorseSchedule().reduce((sum, step) => sum + step.durationMs, 0);
    expect(totalDefaultMs).toBe(34 * MORSE_UNIT_MS);
  });

  it("replaces rapid flashing with a single gentle acknowledgement state under prefers-reduced-motion", () => {
    vi.useFakeTimers();
    const phases: MorseBeaconPhase[] = [];
    const controller = createWordmarkMorseController({
      reducedMotion: () => true,
      onPhase: (phase) => phases.push(phase),
    });

    controller.trigger();
    expect(phases).toEqual(["acknowledged"]);

    vi.advanceTimersByTime(MORSE_REDUCED_MOTION_MS - 1);
    expect(phases).toEqual(["acknowledged"]);

    vi.advanceTimersByTime(1);
    expect(phases).toEqual(["acknowledged", "idle"]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("restarts cleanly on repeat clicks and cancels pending timers on stop", () => {
    vi.useFakeTimers();
    const phases: MorseBeaconPhase[] = [];
    const controller = createWordmarkMorseController({
      code: ".-",
      unitMs: 50,
      reducedMotion: () => false,
      onPhase: (phase) => phases.push(phase),
    });

    controller.trigger();
    expect(phases).toEqual(["off"]);
    vi.advanceTimersByTime(50);
    expect(phases).toEqual(["off", "on"]);

    // Clicking mid-sequence cancels the old timer and restarts cleanly from the lead-in.
    controller.trigger();
    expect(phases).toEqual(["off", "on", "off"]);
    expect(vi.getTimerCount()).toBe(1);

    controller.stop();
    expect(phases).toEqual(["off", "on", "off", "idle"]);
    expect(vi.getTimerCount()).toBe(0);

    // Stopping again after already idle does not emit spurious callbacks.
    controller.stop();
    expect(phases).toEqual(["off", "on", "off", "idle"]);
  });

  it("checks prefers-reduced-motion media query safely", () => {
    expect(prefersReducedMotion(undefined)).toBe(false);
    expect(prefersReducedMotion({})).toBe(false);
    expect(prefersReducedMotion({ matchMedia: () => ({ matches: false }) })).toBe(false);
    expect(prefersReducedMotion({ matchMedia: () => ({ matches: true }) })).toBe(true);
  });
});
