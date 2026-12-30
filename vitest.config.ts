import { configDefaults, defineConfig } from "vitest/config";

import { CI_TIMEOUTS } from "./tests/ciTimeouts.ts";
import { localTests } from "./tests/local/plugin.ts";
import { RetriedReporter } from "./tests/retriedReporter.ts";
import { SkippedReporter } from "./tests/skippedReporter.ts";
import { TimeBudgetReporter } from "./tests/timeBudget.ts";

const WEBKIT_TESTS = "tests/web*.test.ts";

// `pnpm test`: everything that needs no running services.
// Tests that need a real Postgres server are `*.realPg.test.ts`, and an S3 server `*.realS3.test.ts`; see vitest.realpg.config.ts.
export default defineConfig({
  plugins: [localTests("test")],
  test: {
    ...CI_TIMEOUTS,
    // vitest's own, one that says which page tests were left out here, and in GitHub Actions one that names the tests
    // passed only on a retry and one that caps their time.
    reporters: [
      ...configDefaults.reporters,
      new SkippedReporter(),
      ...(process.env.GITHUB_ACTIONS === "true" ? [new RetriedReporter(), new TimeBudgetReporter()] : []),
    ],
    setupFiles: ["tests/useDatabaseSnapshot.ts"],
    globalSetup: ["tests/web/build.ts", "tests/buildDatabaseSnapshot.ts"],
    exclude: [...configDefaults.exclude, "**/*.realPg.test.ts", "**/*.realS3.test.ts"],
    projects: [
      {
        extends: true,
        test: {
          name: "unit",
          // Web date formatters intentionally follow the reader's locale; pin unit tests so assertions stay deterministic on any machine.
          env: { LC_ALL: "en_US.UTF-8" },
          include: ["tests/**/*.test.ts", "packages/*/src/**/*.test.ts", "deploy/*.test.ts"],
          exclude: [...configDefaults.exclude, "**/*.realPg.test.ts", "**/*.realS3.test.ts", WEBKIT_TESTS],
          sequence: { groupOrder: 0 },
        },
      },
      {
        // Each of these files starts a server, a database and a WebKit of its own. One per core, as vitest runs
        // files by default, leaves the pages short of CPU on CI, and tests then fail at random: over runs of check
        // on one commit, a WebKit test failed in 9 of 30 with eight files at a time and in 0 of 20 with four (T-742).
        // Five fail no more than four and take about 13% less time: in ten runs each on one commit, 3 were red with five and
        // 4 with four, mostly from the same tests (T-1603). They run after the others, so that the two groups do not add up.
        //
        // In CI a failed WebKit test runs once more, and passing then lets the run pass: a failure at random cost a
        // whole run of check again (T-1391). The reporter names each one that needed it.
        extends: true,
        test: {
          name: "webkit",
          include: [WEBKIT_TESTS],
          sequence: { groupOrder: 1 },
          // How long `expect.poll` waits for the page. vitest's own 1 s is short of what a page takes to load on a busy
          // machine: a poll right after a `reload` failed 15 times in 24 (T-1594). Like the limits in ciTimeouts.ts, it
          // is there to catch a page that never gets there, not to measure speed.
          expect: { poll: { timeout: 10_000 } },
          ...(process.env.CI ? { maxWorkers: 5, retry: 1 } : {}),
        },
      },
    ],
  },
});
