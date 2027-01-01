/**
 * Brings a checkout of the public repository rubycatco/pier-spec up to what is here, and prints what differs, as a
 * commit message. It commits and pushes nothing.
 *
 *   node packages/server/spec/export.ts <checkout>
 *
 * The public README, badge and license are written there, not here, but for one passage of the README: which version of
 * Pier the texts came with. A release writes its version into the public tree, so only an export from there can say it.
 */

import { existsSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";

import { SCENARIOS, type Scenario } from "./checks/scenarios.ts";
import { NOT_YET } from "./notYet.ts";

const COPIED = ["SPEC.md", "CONVERSATIONS.md", "TASKS.md", "DOCUMENTS.md", "REFERENCES.md", "WAKING.md", "SESSIONS.md", "PROMPTS.md", "WHY.md", "checks/DRIVER.md", "checks/run.mjs"];
const PASSAGE = /(<!-- export\.ts writes this -->\n).*?(\n<!-- up to here -->)/s;
const PUBLIC = "https://github.com/rubycatco/pier-public";

const checkout = process.argv[2];
const scenarios = path.join(checkout ?? "", "checks/scenarios");
if (checkout === undefined || !existsSync(path.join(checkout, ".git")) || !existsSync(scenarios)) {
  console.error("usage: node packages/server/spec/export.ts <checkout of rubycatco/pier-spec>");
  process.exit(2);
}

/** One step a line, so that a difference between two versions can be read. */
const asJson = ({ name, spec, people, agents, channels, slots, talks, accounts, models, steps }: Scenario): string => {
  const facts = Object.entries({ name, spec, ...(people === undefined ? {} : { people }), agents, channels, ...(slots === undefined ? {} : { slots }), ...(talks === undefined ? {} : { talks }), ...(accounts === undefined ? {} : { accounts }), ...(models === undefined ? {} : { models }) }).map(([key, value]) => `    "${key}": ${JSON.stringify(value)},\n`);
  return `  {\n${facts.join("")}    "steps": [\n${steps.map((step) => `      ${JSON.stringify(step)}`).join(",\n")}\n    ]\n  }`;
};

const here = (file: string): string => readFileSync(new URL(file, import.meta.url), "utf8");
const there = (file: string): string => {
  const at = path.join(checkout, file);
  return existsSync(at) ? readFileSync(at, "utf8") : "";
};

const unversioned = (text: string): string => text.replaceAll(/v\d+\.\d+\.\d+/g, "v");

type Parts = ReadonlyMap<string, string>;
/** A text by its headings, `4. Waiting for an answer`. */
function sections(text: string): Parts {
  const parts = new Map<string, string>();
  let heading = "the beginning";
  for (const line of text.split("\n")) {
    if (/^#{2,3} /.test(line)) heading = line.replace(/^#+ /, "");
    parts.set(heading, `${parts.get(heading) ?? ""}${line}\n`);
  }
  return parts;
}
const differing = (before: Parts, after: Parts): string[] => [...new Set([...after.keys(), ...before.keys()])].filter((key) => before.get(key) !== after.get(key));

const files = COPIED.filter((file) => there(file) !== here(file));
const said = files.flatMap((file) => (file.endsWith(".md") ? differing(sections(there(file)), sections(here(file))).map((heading) => `- ${file}: ${heading}`) : [`- ${file}`]));

const all = Object.values(SCENARIOS).flat();
const before = new Map(
  readdirSync(scenarios)
    .filter((file) => file.endsWith(".json"))
    .flatMap((file) => JSON.parse(there(`checks/scenarios/${file}`)) as Scenario[])
    .map((scenario) => [scenario.name, asJson(scenario)] as const),
);
const after = new Map(all.map((scenario) => [scenario.name, asJson(scenario)] as const));
for (const name of differing(before, after)) said.push(`- ${after.has(name) ? (before.has(name) ? "Changed" : "New") : "Dropped"} check: ${name}`);

for (const file of files) writeFileSync(path.join(checkout, file), here(file));
for (const file of readdirSync(scenarios)) if (file.endsWith(".json") && !(file.slice(0, -5) in SCENARIOS)) rmSync(path.join(scenarios, file));
for (const [group, list] of Object.entries(SCENARIOS)) writeFileSync(path.join(scenarios, `${group}.json`), `[\n${list.map(asJson).join(",\n")}\n]\n`);

const manifest = new URL("../../../release/manifest.json", import.meta.url);
const version = existsSync(manifest) ? (JSON.parse(readFileSync(manifest, "utf8")) as { readonly build: { readonly version: string } }).build.version : undefined;
if (version !== undefined) {
  const readme = there("README.md");
  if (!PASSAGE.test(readme)) throw new Error("README.md has no place for the version: keep the two comments around it.");
  const missed = Object.keys(NOT_YET).length;
  const passes = missed === 0 ? `all ${all.length} checks` : `${all.length - missed} of the ${all.length} checks, and is still to follow the rest`;
  const passage = `The texts and checks last changed with [Pier ${version}](${PUBLIC}/releases/tag/${version}). Its own server passes ${passes}: [the code that runs them](${PUBLIC}/tree/${version}/packages/server/spec).`;
  const next = readme.replace(PASSAGE, `$1${passage}$2`);
  // A later version of Pier with the same rules is no news here.
  if (said.length > 0 || unversioned(next) !== unversioned(readme)) {
    writeFileSync(path.join(checkout, "README.md"), next);
    if (said.length === 0) said.push("- README.md: how many of the checks Pier passes");
  }
}
if (said.length > 0) console.log(`${version === undefined ? "Bring the texts up to date" : `Follow Pier ${version}`}\n\n${said.join("\n")}`);
