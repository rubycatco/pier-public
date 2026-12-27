// CI=1 is also the local opt-in to longer timeouts. Keep local reports and queueing in that case.
export const inCI = process.env.GITHUB_ACTIONS === "true" || process.env.CI === "true";

/**
 * Longer limits for a test, and for its hooks, on CI than vitest's 5 s and 10 s. A limit is there to catch a test
 * that hangs, not to measure speed: CI machines run some days 25–60% slower than others (T-712:59), and tests
 * that finished in 2 s then went past 5 s. Locally the defaults stay, so a hang still shows quickly.
 */
export const CI_TIMEOUTS = process.env.CI ? { testTimeout: 20_000, hookTimeout: 30_000 } : {};
