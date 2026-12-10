import { defineConfig } from "drizzle-kit";

// Used only by `pnpm db:generate`, which diffs the schema against the snapshot in
// ./drizzle and writes the next SQL migration. It never connects to a database.
export default defineConfig({
  dialect: "postgresql",
  schema: "./src/db/schema.ts",
  out: "./drizzle",
});
