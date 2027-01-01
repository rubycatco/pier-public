#!/usr/bin/env node
// Runs the scenarios in checks/scenarios against your implementation. No dependencies; Node 20 or later.
//
//   node checks/run.mjs [--only <text>] [--jobs <n>] [--verbose] -- <command that starts your driver>
//
// DRIVER.md says what the command has to speak. Each scenario gets a process of its own and an empty STATE_DIR.

import { spawn } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";

const RESPONSE_TIMEOUT_MS = Number(process.env.CHECK_TIMEOUT_MS ?? 15_000);

/** The driver process of one scenario. `crash` kills it without a word and starts it again on the same state. */
export class DriverProcess {
  constructor(command, stateDir) {
    this.command = command;
    this.stateDir = stateDir;
    this.stderr = "";
    this.start();
  }
  start() {
    this.child = spawn(this.command[0], this.command.slice(1), { env: { ...process.env, STATE_DIR: this.stateDir }, stdio: ["pipe", "pipe", "pipe"] });
    this.waiting = undefined;
    this.exited = new Promise((resolve) => this.child.once("close", resolve));
    this.child.once("error", (error) => this.fail(`the driver did not start: ${error.message}`));
    this.child.once("close", (code) => this.fail(`the driver exited (${code})`));
    this.child.stdin.on("error", () => {});
    this.child.stderr.on("data", (chunk) => (this.stderr = (this.stderr + chunk).slice(-4_000)));
    createInterface({ input: this.child.stdout }).on("line", (line) => {
      if (line.trim() === "") return;
      const waiting = this.waiting;
      this.waiting = undefined;
      if (waiting === undefined) return;
      try {
        waiting.resolve(JSON.parse(line));
      } catch {
        waiting.reject(new Error(`the driver wrote a line that is not JSON: ${line.slice(0, 200)}`));
      }
    });
  }
  fail(why) {
    this.waiting?.reject(new Error(why));
    this.waiting = undefined;
  }
  call(request) {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => this.fail(`no response in ${RESPONSE_TIMEOUT_MS} ms to ${JSON.stringify(request)}`), RESPONSE_TIMEOUT_MS);
      this.waiting = {
        resolve: (value) => (clearTimeout(timer), resolve(value)),
        reject: (error) => (clearTimeout(timer), reject(error)),
      };
      if (this.child.exitCode !== null || this.child.signalCode !== null) return this.fail("the driver is not running");
      this.child.stdin.write(`${JSON.stringify(request)}\n`);
    });
  }
  async stop() {
    this.child.kill("SIGKILL");
    await this.exited;
  }
  async crash() {
    await this.stop();
    this.start();
  }
}

const sorted = (list) => [...new Set(list ?? [])].toSorted();
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
/** Key order apart: `{"thread":"m1"}`. */
const place = (value) => (value === undefined ? undefined : Object.entries(value).map(([kind, name]) => `${kind} ${name}`).join());

/** Replaces `$name` by the id it was saved under, in every string that is nothing else, and `{{name}}` inside a text. */
function resolved(value, saved) {
  const of = (name) => {
    if (!(name in saved)) throw new Error(`the scenario uses ${name} before it is set`);
    return saved[name];
  };
  if (typeof value === "string") return /^\$[a-z]\w*$/i.test(value) ? of(value.slice(1)) : value.replaceAll(/\{\{(\w+)\}\}/g, (_, name) => of(name));
  if (Array.isArray(value)) return value.map((each) => resolved(each, saved));
  if (typeof value === "object" && value !== null) return Object.fromEntries(Object.entries(value).map(([key, each]) => [key, resolved(each, saved)]));
  return value;
}

const describeTurn = (turn, names) =>
  `${turn.agent} in ${place(turn.in) ?? "?"} at hop ${turn.hop}, for ${sorted(turn.why).join(" + ") || "nothing"}${
    (turn.messages ?? []).length === 0 ? "" : ` (${turn.messages.map((id) => names.get(id) ?? id).join(", ")})`
  }`;

/** What is wrong with the text a turn was given, or undefined. `tells`: it contains these. `lacks`: it contains none of these. */
function misgiven({ tells = [], lacks = [] }, turn) {
  if (typeof turn.input !== "string") return 'has no "input"';
  const text = turn.input.toLowerCase();
  const missing = tells.find((words) => !text.includes(words.toLowerCase()));
  if (missing !== undefined) return `is not given ${JSON.stringify(missing)}`;
  const extra = lacks.find((words) => text.includes(words.toLowerCase()));
  return extra === undefined ? undefined : `is given ${JSON.stringify(extra)}`;
}

/**
 * Judges the session a turn is in and what it was given, as far as the scenario says. `sessions` has the session of each
 * turn so far. `apart`: turns whose session this must not be. `ifNew` and `ifOn` hold for a session that begins with this
 * turn, and for one that goes on.
 */
function judgeSession(want, turn, sessions) {
  const { apart = [], tells, lacks, ifNew, ifOn } = want;
  if (apart.length === 0 && [tells, lacks, ifNew, ifOn].every((each) => each === undefined)) return undefined;
  if (typeof turn.session !== "string") return 'has no "session"';
  if (apart.some((other) => sessions.get(other) === turn.session)) return `is in session ${turn.session}, which is not for it`;
  const isNew = ![...sessions].some(([other, session]) => other !== turn.turn && session === turn.session);
  const problem = misgiven({ tells, lacks }, turn) ?? misgiven((isNew ? ifNew : ifOn) ?? {}, turn);
  return problem === undefined ? undefined : `${problem} (in a session that ${isNew ? "begins" : "goes on"})`;
}

/** Compares what the driver started with what the scenario expects. Order does not matter. */
function compareTurns(expected, actual, saved, sessions) {
  const names = new Map(Object.entries(saved).map(([name, id]) => [id, name]));
  const left = [...actual];
  const missing = [];
  let misjudged;
  for (const want of expected) {
    const at = left.findIndex(
      (turn) =>
        turn.agent === want.agent &&
        place(turn.in) === place(want.in) &&
        turn.hop === want.hop &&
        same(sorted(turn.why), sorted(want.why)) &&
        same(sorted(turn.messages), sorted(want.messages)) &&
        (want.turn === undefined || turn.turn === want.turn),
    );
    if (at === -1) missing.push(want);
    else {
      const [found] = left.splice(at, 1);
      if (want.as !== undefined) saved[want.as] = found.turn;
      const problem = want.account === undefined || want.account === found.account ? judgeSession(want, found, sessions) : `uses the account ${found.account}, and not ${want.account}`;
      if (problem !== undefined) misjudged ??= `${describeTurn(found, names)}: ${problem}\n    its input: ${JSON.stringify(found.input)?.slice(0, 1_500)}`;
    }
  }
  if (missing.length === 0 && left.length === 0) return misjudged;
  const list = (turns) => (turns.length === 0 ? "      nobody" : turns.map((turn) => `      ${describeTurn(turn, names)}`).join("\n"));
  return `expected to be woken:\n${list(expected)}\n    were woken:\n${list(actual)}`;
}

/** Whether `actual` has everything `want` says. A `text` need only be contained; a list has to have as many entries. */
function agrees(want, actual, key) {
  if (key === "text" || key === "result" || key === "note") return want === null ? actual === null || actual === undefined : typeof actual === "string" && actual.includes(want);
  if (Array.isArray(want)) return Array.isArray(actual) && actual.length === want.length && want.every((each, i) => agrees(each, actual[i]));
  if (typeof want === "object" && want !== null) return typeof actual === "object" && actual !== null && Object.entries(want).every(([name, each]) => agrees(each, actual[name], name));
  return want === null ? actual === null || actual === undefined : want === actual;
}

/**
 * What a scenario can say of an answer, each with how it is judged: undefined when it holds, or what was wrong.
 * `shows`: the messages and reports there, all of them and in order, but for reports that a Task was made.
 * `events`: these are among the events, in this order. `has`: at least these ids. `is`: the whole text of a Doc, but for
 * what follows its last word. `in_line`: one line of it has all of these.
 */
const JUDGED = {
  held: (want, answer) => (same(sorted(answer.held), sorted(want)) && answer.id === undefined ? undefined : "expected it to be held back for " + JSON.stringify(want)),
  shows: (want, answer) => (agrees(want, (answer.items ?? []).filter((item) => item.kind !== "event" && !(item.kind === "report" && item.state === "created"))) ? undefined : "expected the messages and reports " + JSON.stringify(want)),
  events: (want, answer) => {
    let at = 0;
    for (const item of answer.items ?? []) if (at < want.length && item.kind === "event" && agrees(want[at], item)) at += 1;
    return at === want.length ? undefined : "expected an event like " + JSON.stringify(want[at]);
  },
  has: (want, answer) => (want.every((id) => (answer.ids ?? []).includes(id)) ? undefined : "expected at least " + JSON.stringify(want)),
  ids: (want, answer) => (same(sorted(answer.ids), sorted(want)) ? undefined : "expected the ids " + JSON.stringify(want)),
  tasks: (want, answer) => (same(sorted(answer.tasks), sorted(want)) ? undefined : "expected the Tasks " + JSON.stringify(want)),
  stands: (want, answer) => (agrees(want, answer) ? undefined : "expected " + JSON.stringify(want)),
  holds: (want, answer) => (want.every((words) => typeof answer.text === "string" && answer.text.includes(words)) ? undefined : "expected a file with " + JSON.stringify(want)),
  versions: (want, answer) => (want.every((each) => (answer.versions ?? []).some((version) => agrees(each, version))) ? undefined : "expected versions like " + JSON.stringify(want)),
  is: (want, answer) => (typeof answer.text === "string" && answer.text.trimEnd() === want.trimEnd() ? undefined : "expected the text to be " + JSON.stringify(want)),
  in_line: (want, answer) => (typeof answer.text === "string" && answer.text.split("\n").some((each) => want.every((words) => each.includes(words))) ? undefined : "expected one line with " + JSON.stringify(want)),
  mentions: (want, answer) => (same(sorted((answer.mentions ?? []).map(place)), sorted(want.map(place))) ? undefined : "expected to be named in " + JSON.stringify(want)),
  not: (want, answer) => (agrees(want, answer) ? "expected anything but " + JSON.stringify(want) : undefined),
};

/** What `given` counts: how often each message was handed to each agent, over the whole scenario. */
const givenKey = (agent, message) => `${agent} ${message}`;

/**
 * Runs one scenario against the driver that `start` makes: something with `call`, `crash`, `stop` and `stderr`, as
 * DriverProcess has. Resolves to undefined when it passes, to the step that failed and why, or to `leftOut` when it is
 * about several accounts or executors and the driver has no such thing.
 */
export async function runScenario(scenario, start) {
  const stateDir = mkdtempSync(join(tmpdir(), "wake-check-"));
  const driver = await start(stateDir);
  const saved = {};
  const given = new Map();
  const sessions = new Map();
  let at = 0;
  const wakes = async () => {
    const response = await driver.call({ op: "wakes" });
    if (response.ok !== true || !Array.isArray(response.turns)) throw new Error(`"wakes" answered ${JSON.stringify(response)}`);
    for (const turn of response.turns) for (const id of turn.messages ?? []) given.set(givenKey(turn.agent, id), (given.get(givenKey(turn.agent, id)) ?? 0) + 1);
    for (const turn of response.turns) if (typeof turn.session === "string") sessions.set(turn.turn, turn.session);
    return response.turns;
  };
  try {
    const setup = await driver.call({ op: "setup", people: scenario.people ?? ["alice"], agents: scenario.agents, channels: scenario.channels ?? {}, ...(scenario.slots === undefined ? {} : { slots: scenario.slots }), ...(scenario.talks === undefined ? {} : { talks: scenario.talks }), ...(scenario.accounts === undefined ? {} : { accounts: scenario.accounts }), ...(scenario.models === undefined ? {} : { models: scenario.models }) });
    if (setup.ok !== true) throw new Error(`"setup" answered ${JSON.stringify(setup)}`);
    if (setup.unsupported === true && (scenario.accounts !== undefined || scenario.models !== undefined)) return { leftOut: true };
    for (const step of scenario.steps) {
      at += 1;
      if (step.crash === true) await driver.crash();
      else if (step.wakes !== undefined) {
        const problem = compareTurns(resolved(step.wakes, saved), await wakes(), saved, sessions);
        if (problem !== undefined) throw new Error(problem);
      } else if (step.given !== undefined) {
        const { agent, message, times } = resolved(step.given, saved);
        const found = given.get(givenKey(agent, message)) ?? 0;
        if (found !== times) throw new Error(`${agent} was handed ${step.given.message.slice(1)} ${found} times, expected ${times}`);
      } else if (step.any === true) {
        // Starts what can start, or hands it in, without judging it. For what may come in either of two ways.
        await wakes();
      } else if (step.drain === true) {
        // Collects whatever is started without judging it, and ends each turn well. For what may come in either of two ways.
        for (let round = 0; round < 10; round += 1) {
          const turns = await wakes();
          if (turns.length === 0) break;
          for (const id of new Set(turns.map((turn) => turn.turn))) await driver.call({ op: "end", turn: id, ok: true });
        }
      } else {
        const { as, not_woken: notWoken, refused, either, ...rest } = step;
        const request = Object.fromEntries(Object.entries(rest).filter(([key]) => !(key in JUDGED)));
        const response = await driver.call(resolved(request, saved));
        // Refused or not, as the build likes: what counts is what comes after.
        if (either === true && response.refused === true) continue;
        if (refused === true) {
          if (response.ok !== false || response.refused !== true) throw new Error(`"${step.op}" should have been refused, and answered ${JSON.stringify(response)}`);
          continue;
        }
        if (response.ok !== true) throw new Error(`"${step.op}" answered ${JSON.stringify(response)}`);
        if (step.check === true && step.held === undefined && response.held !== undefined) throw new Error(`"send" was held back for ${JSON.stringify(response.held)}`);
        for (const [key, judge] of Object.entries(JUDGED)) {
          const problem = step[key] === undefined ? undefined : judge(resolved(step[key], saved), response);
          if (problem !== undefined) throw new Error(`${problem}, got ${JSON.stringify(response)}`);
        }
        if (as !== undefined) {
          if (typeof response.id !== "string") throw new Error(`"${step.op}" answered without an id: ${JSON.stringify(response)}`);
          saved[as] = response.id;
        }
        if (notWoken !== undefined && !same(sorted(response.not_woken), sorted(notWoken))) {
          throw new Error(`expected not_woken ${JSON.stringify(notWoken)}, got ${JSON.stringify(response.not_woken ?? [])}`);
        }
      }
    }
    return undefined;
  } catch (error) {
    return { at, step: scenario.steps[at - 1], why: error.message, stderr: driver.stderr };
  } finally {
    await driver.stop();
    rmSync(stateDir, { recursive: true, force: true });
  }
}

async function main(args) {
  const split = args.indexOf("--");
  if (split === -1 || split === args.length - 1) {
    console.error("usage: node checks/run.mjs [--only <text>] [--jobs <n>] [--verbose] -- <driver command> [args]");
    return 2;
  }
  const options = args.slice(0, split);
  const command = args.slice(split + 1);
  const valueOf = (name) => (options.includes(name) ? options[options.indexOf(name) + 1] : undefined);
  const only = valueOf("--only");
  const jobs = Number(valueOf("--jobs") ?? 4);
  const verbose = options.includes("--verbose");

  const here = dirname(fileURLToPath(import.meta.url));
  const files = readdirSync(join(here, "scenarios")).filter((name) => name.endsWith(".json")).toSorted();
  const scenarios = files
    .flatMap((file) => JSON.parse(readFileSync(join(here, "scenarios", file), "utf8")).map((scenario) => ({ file, ...scenario })))
    .filter((scenario) => only === undefined || `${scenario.file} ${scenario.spec} ${scenario.name}`.includes(only));

  let failed = 0;
  let leftOut = 0;
  function tell(scenario, failure) {
    if (failure?.leftOut === true) {
      leftOut += 1;
      if (verbose) console.log(`-     ${scenario.name}`);
      return;
    }
    if (failure === undefined) {
      if (verbose) console.log(`ok    ${scenario.name}`);
      return;
    }
    failed += 1;
    console.log(`FAIL  ${scenario.name}  (${scenario.spec}, ${scenario.file})`);
    console.log(`    step ${failure.at}: ${JSON.stringify(failure.step)}`);
    console.log(`    ${failure.why}`);
    if (failure.stderr.trim() !== "") console.log(`    stderr: ${failure.stderr.trim().split("\n").slice(-6).join("\n            ")}`);
  }
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.max(1, Math.min(jobs, scenarios.length)) }, async () => {
      while (next < scenarios.length) {
        const scenario = scenarios[next++];
        tell(scenario, await runScenario(scenario, (stateDir) => new DriverProcess(command, stateDir)));
      }
    }),
  );
  console.log(`${scenarios.length - leftOut - failed} of ${scenarios.length - leftOut} scenarios pass${leftOut === 0 ? "" : `, and ${leftOut} about several accounts or executors were left out`}`);
  return failed === 0 ? 0 : 1;
}

// Run by itself, not imported.
if (process.argv[1] !== undefined && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) {
  process.exit(await main(process.argv.slice(2)));
}
