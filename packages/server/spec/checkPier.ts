/** Runs the public spec's checks against Pier itself, so that no rule changes here while the spec still says the old one. */

import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { afterAll, beforeAll, describe, it } from "vitest";

import { createRealPgDatabase, type RealPgDatabase } from "../src/db/testing.ts";
import { SCENARIOS, type Scenario, type Step } from "./checks/scenarios.ts";
import { openPierDriver } from "./pierDriver.ts";

interface Driver {
  /** What it said beside its answers. */
  readonly stderr: string;
  call(request: Step): Promise<Readonly<Record<string, unknown>>>;
  /** Dies between two requests and comes back on what it kept. */
  crash(): Promise<void>;
  stop(): Promise<void>;
}
/** The step that failed, counted from 1, and why. */
interface Failure {
  readonly at: number;
  readonly step: Step | undefined;
  readonly why: string;
  readonly stderr: string;
}
// A limit is there to catch what hangs: on a busy Mac the server alone has taken 33 s to start.
process.env.CHECK_TIMEOUT_MS ??= "90000";
// The runner is published as it is, for whoever builds from the spec, and has no types.
const { DriverProcess, runScenario } = (await import(new URL("./checks/run.mjs", import.meta.url).href)) as {
  readonly DriverProcess: new (command: readonly string[], stateDir: string) => Driver;
  readonly runScenario: (scenario: Scenario, start: (stateDir: string) => Driver) => Promise<Failure | undefined>;
};

/** One file runs on one worker: partN.realPg.test.ts has every Nth scenario, so that a new one is in some part by itself. */
const PARTS = 3;

/** Whether it kills the server. Starting a process to kill makes it take far longer than the others. */
const kills = (scenario: Scenario): boolean => scenario.steps.some((step) => step.crash === true);

/** Rules that Pier does not keep yet, each with the Task that mends it. Its check has to fail, so that nobody forgets to take it off this list. */
const NOT_YET: Readonly<Record<string, string>> = {};

/** `TASKS 4` → `4. Waiting for an answer`, as TASKS.md has it. */
function sectionOf(scenario: Scenario): { readonly file: string; readonly heading: string } {
  const [part = "", number] = scenario.spec.split(" ");
  const file = `${part}.md`;
  const heading = readFileSync(new URL(`./${file}`, import.meta.url), "utf8")
    .split("\n")
    .find((line) => /^#{2,3} /.test(line) && line.replace(/^#+ /, "").split(" ")[0]?.replace(/\.$/, "") === number);
  if (heading === undefined) throw new Error(`The scenario "${scenario.name}" checks ${scenario.spec}, which ${file} does not have.`);
  return { file, heading: heading.replace(/^#+ /, "") };
}

function advice(scenario: Scenario, { at, step, why, stderr }: Failure): string {
  const { file, heading } = sectionOf(scenario);
  // The runner's own words for a server that did not start, died or hung.
  const unanswered = /^(?:no response in|the driver) /.test(why);
  return `${unanswered ? "A check of Pier's public spec could not be carried out." : "Pier no longer does what its public spec says."}
    rule: ${heading} (packages/server/spec/${file})
    scenario: ${scenario.name} (packages/server/spec/checks/*.ts)
    step ${at}: ${JSON.stringify(step) ?? "setup"}
    ${why}
${stderr.trim() === "" ? "" : `    stderr: ${stderr.trim().split("\n").slice(-6).join("\n            ")}\n`}
${
  unanswered
    ? "This says nothing about the rule: the server under test did not start, stopped or took too long (packages/server/spec/pierDriver.ts)."
    : `If this change was not meant to alter the rule, fix the code. If it was, change that section of ${file} and this scenario
in the same pull request, and WHY.md and PROMPTS.md beside them where they say otherwise.`
}
`;
}

/** In this process, but for a scenario that kills the server: that one gets a process to kill. */
function start(scenario: Scenario, databaseUrl: string, stateDir: string): Driver {
  if (kills(scenario)) {
    process.env.SPEC_DATABASE_URL = databaseUrl;
    return new DriverProcess([process.execPath, fileURLToPath(new URL("./pierDriver.ts", import.meta.url))], stateDir);
  }
  const pier = openPierDriver(databaseUrl);
  return {
    stderr: "",
    call: (request) => pier.call(request),
    crash: () => Promise.reject(new Error("Only a process can be killed")),
    stop: () => pier.close(),
  };
}

export function checkPart(part: number): void {
  let database: RealPgDatabase;
  beforeAll(async () => {
    database = await createRealPgDatabase();
  }, 90_000);
  afterAll(() => database.drop());

  // Those that kill the server come last, next to each other, so that each part gets its share of them.
  const mine = Object.values(SCENARIOS)
    .flat()
    .toSorted((a, b) => Number(kills(a)) - Number(kills(b)))
    .filter((_, index) => index % PARTS === part - 1);
  describe("Pier does what its public spec says", () => {
    for (const scenario of mine) {
      it(`${scenario.name} (${scenario.spec} ${sectionOf(scenario).heading})`, { timeout: 240_000, fails: scenario.name in NOT_YET }, async () => {
        const failure = await runScenario(scenario, (stateDir) => start(scenario, database.url, stateDir));
        if (failure !== undefined) throw new Error(advice(scenario, failure));
      });
    }
  });
}
