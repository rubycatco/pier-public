import { configDefaults, defineConfig } from "vitest/config";

// `pnpm test`: everything that needs no running services.
// Tests that need a real Postgres server are `*.realPg.test.ts`, and an S3 server `*.realS3.test.ts`; see vitest.realpg.config.ts.
export default defineConfig({
  test: {
    globalSetup: ["tests/web/build.ts"],
    include: ["tests/**/*.test.ts", "packages/*/src/**/*.test.ts", "deploy/*.test.ts"],
    exclude: [...configDefaults.exclude, "**/*.realPg.test.ts", "**/*.realS3.test.ts"],
  },
});
