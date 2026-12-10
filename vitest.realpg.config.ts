import { defineConfig } from "vitest/config";

// `pnpm test:pg`: locking and concurrency tests against a real Postgres server,
// and attachments kept in a bucket of the local S3 server.
// They use DATABASE_URL, or the servers from deploy/docker-compose.yml.
export default defineConfig({
  test: {
    include: ["packages/*/src/**/*.realPg.test.ts", "tests/**/*.realPg.test.ts", "packages/*/src/**/*.realS3.test.ts"],
    // The end-to-end tests run the built `pier` command; build it once for all of them.
    globalSetup: ["tests/e2e/buildCli.ts"],
  },
});
