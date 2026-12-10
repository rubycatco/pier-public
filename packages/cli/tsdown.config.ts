import { defineConfig } from "tsdown";

// One file with no dependencies: an agent starts `pier` many times in a turn, so
// its start-up cost is Node's own and nothing more. The shared protocol module is bundled in.
export default defineConfig({
  entry: { pier: "src/pier.ts" },
  format: "esm",
  platform: "node",
  target: "node24",
  outExtensions: () => ({ js: ".js" }),
  dts: false,
});
