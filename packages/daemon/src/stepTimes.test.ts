import { expect, it } from "vitest";

import { stepTimes } from "./stepTimes.ts";

it("says how long all the steps took, and each from the end of the one before", () => {
  let now = 5_000;
  const steps = stepTimes(() => now);
  now += 400;
  steps.done("background processes");
  now += 10_100;
  steps.done("35 Runs taken over");
  now += 60_000;
  expect(steps.all()).toBe("10.5 s (background processes 0.4 s, 35 Runs taken over 10.1 s)");
});
