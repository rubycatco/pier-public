/**
 * Brings a checkout of the public repository rubycatco/pier-spec up to what is here. It commits and pushes nothing:
 * look at `git diff` there, and publish only what the owner has agreed to.
 *
 *   node packages/server/spec/export.ts <checkout>
 *
 * The public README, badge and license are written there, not here.
 */

import { copyFileSync, existsSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { SCENARIOS, type Scenario } from "./checks/scenarios.ts";

const COPIED = ["SPEC.md", "CONVERSATIONS.md", "TASKS.md", "WAKING.md", "SESSIONS.md", "PROMPTS.md", "WHY.md", "checks/DRIVER.md", "checks/run.mjs"];

const checkout = process.argv[2];
const scenarios = path.join(checkout ?? "", "checks/scenarios");
if (checkout === undefined || !existsSync(path.join(checkout, ".git")) || !existsSync(scenarios)) {
  console.error("usage: node packages/server/spec/export.ts <checkout of rubycatco/pier-spec>");
  process.exit(2);
}

/** One step a line, so that a difference between two versions can be read. */
const asJson = ({ name, spec, people, agents, channels, slots, steps }: Scenario): string => {
  const facts = Object.entries({ name, spec, ...(people === undefined ? {} : { people }), agents, channels, ...(slots === undefined ? {} : { slots }) }).map(([key, value]) => `    "${key}": ${JSON.stringify(value)},\n`);
  return `  {\n${facts.join("")}    "steps": [\n${steps.map((step) => `      ${JSON.stringify(step)}`).join(",\n")}\n    ]\n  }`;
};

for (const file of COPIED) copyFileSync(fileURLToPath(new URL(file, import.meta.url)), path.join(checkout, file));
for (const file of readdirSync(scenarios)) if (file.endsWith(".json") && !(file.slice(0, -5) in SCENARIOS)) rmSync(path.join(scenarios, file));
for (const [group, list] of Object.entries(SCENARIOS)) writeFileSync(path.join(scenarios, `${group}.json`), `[\n${list.map(asJson).join(",\n")}\n]\n`);
