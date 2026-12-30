import { defineConfig } from "vitest/config";

import { CI_TIMEOUTS } from "./tests/ciTimeouts.ts";
import { localTests } from "./tests/local/plugin.ts";
import { TimeBudgetReporter } from "./tests/timeBudget.ts";

// `pnpm test:pg`: locking and concurrency tests against a real Postgres server,
// and attachments kept in a bucket of the local S3 server.
// They use DATABASE_URL, or the servers from deploy/docker-compose.yml.
export default defineConfig({
  plugins: [localTests("test:pg")],
  test: {
    ...CI_TIMEOUTS,
    ...(process.env.GITHUB_ACTIONS === "true" ? { reporters: ["default", "github-actions", new TimeBudgetReporter({ name: "postgres" })] } : {}),
    include: ["packages/*/src/**/*.realPg.test.ts", "packages/server/spec/*.realPg.test.ts", "tests/**/*.realPg.test.ts", "packages/*/src/**/*.realS3.test.ts"],
    // The end-to-end tests run the built `pier` command; build it once for all of them.
    setupFiles: ["tests/useDatabaseSnapshot.ts"],
    globalSetup: ["tests/e2e/buildCli.ts", "tests/buildDatabaseSnapshot.ts"],
  },
});
