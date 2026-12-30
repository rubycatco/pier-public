// How long the tests may take together in CI (T-1603). A run's time says as much about the machine as about the tests:
// the same tests took twice as long on some days. So each file's usual time is kept in timeBaseline.json, and how much
// slower the files that have not changed since are in this run is how slow the machine is. What the tests take, divided
// by that, is what they would take on an ordinary day, and that is what the cap is for: over 20 runs of 2026-12-18 to
// 2026-12-22, on machines up to 2.2 times as slow, it stayed within 6% of the runs of the same day.
//
// What makes every test slower, such as a longer start of the server, looks like a slow machine here. So each run says
// how slow it found the machine, and a baseline that takes longer than the last one needs a reason (timeBudget.test.ts).
import { appendFileSync, readFileSync } from "node:fs";

import type { Reporter, TestModule, TestRunEndReason } from "vitest/node";

import { git, sizeBase } from "./targetBranch.ts";

/** What a commit message calls the time of the tests when it says why it may grow. */
export const TEST_TIME = "test-time";

/**
 * The room a raised cap leaves over what the tests take. Caps raised by just what one change needed failed the next one:
 * 29 of 74 failed runs of `check` from 2026-12-22 to 2026-12-24 had no failing test, 26 of them less than 2% over (T-1878).
 */
const ROOM_SECONDS = 60;

/** A test file's number of tests, and the seconds they and their hooks take. */
export type Timing = readonly [tests: number, seconds: number];
export type Timings = Readonly<Record<string, Timing>>;

export interface Baseline {
  /** The most seconds all files may take together on an ordinary day. */
  readonly cap: number;
  /** What each file takes on such a day; small files are left out. */
  readonly files: Timings;
}

export interface Verdict {
  /** How many times as long as usual the files that have not changed took; never less than 1, so that luck is no debt. */
  readonly slowness: number;
  /** What all files would take on an ordinary day, in seconds. */
  readonly seconds: number;
  /** The files that take clearly more than the baseline has for them, new ones included, with how much more; most first. */
  readonly grown: readonly (readonly [path: string, seconds: number])[];
}

const sum = (values: readonly number[]): number => values.reduce((total, value) => total + value, 0);
const total = (timings: Timings): number => sum(Object.values(timings).map(([, seconds]) => seconds));

/**
 * `changed`: the files the change itself edits. Undefined when no other file is as the baseline has it, so that nothing
 * tells how slow the machine is.
 */
export function judge(timings: Timings, baseline: Baseline, changed: ReadonlySet<string> = new Set()): Verdict | undefined {
  // A file whose number of tests changed says nothing of the machine, nor does one the change made slower or faster.
  const same = Object.entries(timings).filter(([path, [tests]]) => baseline.files[path]?.[0] === tests && !changed.has(path));
  const usual = sum(same.map(([path]) => baseline.files[path]![1]));
  if (usual === 0) return undefined;
  const slowness = Math.max(1, sum(same.map(([, [, seconds]]) => seconds)) / usual);
  const grown = Object.entries(timings)
    .map(([path, [, seconds]]) => ({ path, seconds: seconds / slowness, usual: baseline.files[path]?.[1] ?? 0 }))
    // One file alone strays by up to a quarter from run to run.
    .filter((file) => file.seconds - file.usual >= Math.max(1, file.usual / 4))
    .map((file) => [file.path, file.seconds - file.usual] as const)
    .toSorted((a, b) => b[1] - a[1]);
  return { slowness, seconds: total(timings) / slowness, grown };
}

/** The projects whose cap, or whose files' time together, is higher than it was: what the tests take is then let grow. */
export const raised = (before: Readonly<Record<string, Baseline>>, now: Readonly<Record<string, Baseline>>): string[] =>
  Object.entries(now).flatMap(([name, baseline]) => {
    const old = before[name];
    if (!old) return [];
    const higher = [];
    if (baseline.cap > old.cap) higher.push(`${name}: cap ${old.cap} to ${baseline.cap} s`);
    if (total(baseline.files) > total(old.files)) higher.push(`${name}: files ${Math.round(total(old.files))} to ${Math.round(total(baseline.files))} s`);
    return higher;
  });

/** Files under a second are too short to tell a slow machine from chance. */
const KEPT_FROM_SECONDS = 1;

/** The baseline this run would make, on the scale of the one there is: a slow machine does not make it larger. */
export const renewed = (timings: Timings, slowness: number): Timings =>
  Object.fromEntries(
    Object.entries(timings)
      .map(([path, [tests, seconds]]) => [path, [tests, Math.round((seconds / slowness) * 10) / 10]] as const)
      .filter(([, [, seconds]]) => seconds >= KEPT_FROM_SECONDS)
      .toSorted(([a], [b]) => (a < b ? -1 : 1)),
  );

const BASELINE_FILE = new URL("./timeBaseline.json", import.meta.url);
const readBaselines = (): Record<string, Baseline> => JSON.parse(readFileSync(BASELINE_FILE, "utf8")) as Record<string, Baseline>;

const timingOf = (module: TestModule): Timing => [[...module.children.allTests()].length, module.diagnostic().duration / 1000];

export interface TimeBudgetOptions {
  /** The name in timeBaseline.json of a run without projects. */
  readonly name?: string;
  /** The files this change adds or edits; none on a push to main, which only reports. */
  readonly changed?: () => ReadonlySet<string>;
  readonly baselines?: Readonly<Record<string, Baseline>>;
  readonly summaryFile?: string | undefined;
}

function changedFiles(): ReadonlySet<string> {
  const base = sizeBase();
  return new Set(base ? git("diff", "--name-only", base).split("\n") : []);
}

const listed = (files: Verdict["grown"]): string => files.slice(0, 8).map(([path, more]) => `${path} +${Math.round(more)} s`).join(", ") || "no file by much";

/** Shows a run's verdict, and fails it when it is over the cap and this change's own test files are part of why. */
export class TimeBudgetReporter implements Reporter {
  readonly #name: string;
  readonly #changed: () => ReadonlySet<string>;
  readonly #baselines: Readonly<Record<string, Baseline>>;
  readonly #summaryFile: string | undefined;

  constructor(options: TimeBudgetOptions = {}) {
    this.#name = options.name ?? "tests";
    this.#changed = options.changed ?? changedFiles;
    this.#baselines = options.baselines ?? readBaselines();
    this.#summaryFile = "summaryFile" in options ? options.summaryFile : process.env.GITHUB_STEP_SUMMARY;
  }

  onTestRunEnd(modules: readonly TestModule[], _errors: readonly unknown[], reason: TestRunEndReason): void {
    // A run with failures has times of its own, and is red already.
    if (reason !== "passed") return;
    const byProject = new Map<string, Record<string, Timing>>();
    for (const module of modules) {
      const name = module.project.name || this.#name;
      const timings = byProject.get(name) ?? {};
      timings[module.relativeModuleId] = timingOf(module);
      byProject.set(name, timings);
    }
    for (const [name, timings] of byProject) this.#report(name, timings);
  }

  #report(name: string, timings: Timings): void {
    const baseline = this.#baselines[name];
    const changed = this.#changed();
    const verdict = baseline && judge(timings, baseline, changed);
    if (!baseline || !verdict) {
      this.#say(`The time of the ${name} tests is not checked: tests/timeBaseline.json has none of the files this change leaves alone as they are now.`);
      return;
    }
    const { slowness, seconds, grown } = verdict;
    this.#say(`The ${name} tests take ${Math.round(seconds)} s of ${baseline.cap} s together on an ordinary day; this machine took ${slowness.toFixed(2)} times as long.`);
    // When a shared fixture gets faster, compare runs by their actual totals. Include short files in the cap too.
    const renewedCap = Math.ceil(seconds) + ROOM_SECONDS;
    console.log(`The ${name} files took ${total(timings).toFixed(3)} s before adjustment. The matching cap with ${ROOM_SECONDS} s of room is ${renewedCap} s.`);
    console.log(`::group::A new baseline for the ${name} tests (tests/timeBaseline.json, "files")`);
    console.log(JSON.stringify(renewed(timings, slowness)).replaceAll('],"', '],\n"'));
    console.log("::endgroup::");
    if (seconds <= baseline.cap) return;

    // Two pull requests that each fit can go over together on main. The next one, which adds nothing, is not to pay for it.
    const own = grown.filter(([path]) => changed.has(path));
    const over = `The ${name} tests take ${Math.round(seconds)} s together on an ordinary day, over their cap of ${baseline.cap} s.`;
    if (own.length === 0) {
      console.log(`::warning title=The tests take too long::${over} No test file of this change adds to it. More than in the baseline: ${listed(grown)}.`);
      return;
    }
    console.log(
      `::error title=The tests take too long::${over} Test files of this change take more than in the baseline: ${listed(own)}. Make them faster, or raise "cap" in ` +
        `tests/timeBaseline.json to ${renewedCap} s, what they take now and ${ROOM_SECONDS} s of room so that the next change does not fail too, ` +
        `with the new baseline printed above, and say why on a line of a commit message: "Size-Grows: ${TEST_TIME}: <why>".`,
    );
    process.exitCode = 1;
  }

  #say(line: string): void {
    console.log(line);
    if (this.#summaryFile) appendFileSync(this.#summaryFile, `${line}\n\n`);
  }
}
