import { configDefaults, defineConfig } from "vitest/config";

import { CI_TIMEOUTS } from "./tests/ciTimeouts.ts";
import { RetriedReporter } from "./tests/retriedReporter.ts";

const WEBKIT_TESTS = "tests/web*.test.ts";

// `pnpm test`: everything that needs no running services.
// Tests that need a real Postgres server are `*.realPg.test.ts`, and an S3 server `*.realS3.test.ts`; see vitest.realpg.config.ts.
export default defineConfig({
  test: {
    ...CI_TIMEOUTS,
    // vitest's own two for GitHub Actions, and one that names the tests passed only on a retry.
    ...(process.env.GITHUB_ACTIONS === "true" ? { reporters: ["default", "github-actions", new RetriedReporter()] } : {}),
    globalSetup: ["tests/web/build.ts"],
    exclude: [...configDefaults.exclude, "**/*.realPg.test.ts", "**/*.realS3.test.ts"],
    projects: [
      {
        extends: true,
        test: {
          name: "unit",
          include: ["tests/**/*.test.ts", "packages/*/src/**/*.test.ts", "deploy/*.test.ts"],
          exclude: [...configDefaults.exclude, "**/*.realPg.test.ts", "**/*.realS3.test.ts", WEBKIT_TESTS],
          sequence: { groupOrder: 0 },
        },
      },
      {
        // Each of these files starts a server, a database and a WebKit of its own. One per core, as vitest runs
        // files by default, leaves the pages short of CPU on CI, and tests then fail at random: over runs of check
        // on one commit, a WebKit test failed in 9 of 30 with eight files at a time and in 0 of 20 with four (T-742). They run
        // after the other tests, so that the two groups do not add up.
        //
        // In CI a failed WebKit test runs once more, and passing then lets the run pass: a failure at random cost a
        // whole run of check again (T-1391). The reporter names each one that needed it.
        extends: true,
        test: {
          name: "webkit",
          include: [WEBKIT_TESTS],
          sequence: { groupOrder: 1 },
          ...(process.env.CI ? { maxWorkers: 4, retry: 1 } : {}),
        },
      },
    ],
  },
});
