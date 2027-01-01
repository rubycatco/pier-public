/**
 * Whether new Tasks can start on another computer than their agent's own (`RunnerDto.open`, T-2503), and what is missing
 * while they cannot. The server decides for each Task (its `runs/placement.ts`); this says what holds for all of them, in
 * sentences with code between backticks: the owner is not to compare two computers by hand.
 */
import type { RunnerDto } from "@pier/shared/protocol";

import { CLAUDE, readableAccounts } from "../agents/claudeAccounts.ts";

/** The runtimes whose Tasks may start away from their agent's computer: those whose sessions start in a worktree. */
const MOVING = [{ runtime: CLAUDE, label: "Claude" }, { runtime: "codex", label: "Codex" }] as const;

export interface TaskSharing {
  /** False when no new Task can move between this computer and another, either way, until somebody changes something. */
  readonly works: boolean;
  /** What can move where, then what one of the computers cannot take. */
  readonly moves: readonly string[];
  /** What to change before Tasks can move, here first and then for each other computer that shares. */
  readonly missing: readonly string[];
}

export const sharesTasks = (runner: Pick<RunnerDto, "open">): boolean => runner.open === true;

const listed = (names: readonly string[]): string => new Intl.ListFormat("en", { type: "conjunction" }).format(names);
const code = (names: readonly string[]): string => listed(names.map((name) => `\`${name}\``));

/** What keeps every Task from another computer away, whatever the two have in common. */
function noRepositories({ name, repositories }: RunnerDto, here: boolean): string | undefined {
  const it = here ? "this computer" : name;
  if (repositories == null) return `The daemon on ${it} does not say which repositories it has. Run \`pier daemon upgrade\` on it.`;
  if (repositories.length === 0) return `${here ? "This computer" : name} lists no repository that Tasks can start in. The list is \`~/.pier/task-repos.json\` on it.`;
  return undefined;
}

type Why = "off" | "not signed in" | "unavailable";

function whyNot(runner: RunnerDto, runtime: (typeof MOVING)[number]["runtime"]): Why | undefined {
  if (runner.disabled_runtimes?.includes(runtime)) return "off";
  const offered = runner.runtimes?.[runtime];
  // A computer that never said what it has is not said to lack it. An account of its own will do for Claude.
  if (runner.runtimes === null || offered?.status === "ok" || (runtime === CLAUDE && readableAccounts(runner).some(({ problem }) => problem === undefined))) return undefined;
  // Not to answer in time is no sign of being signed out.
  return offered?.status === "unavailable" && offered.signed_out ? "not signed in" : "unavailable";
}

/** Which of the two the computer cannot run, and why. */
const without = (runner: RunnerDto): { readonly label: string; readonly why: Why }[] =>
  MOVING.flatMap(({ runtime, label }) => {
    const why = whyNot(runner, runtime);
    return why === undefined ? [] : [{ label, why }];
  });

/** What of the Tasks in these repositories the computer is set up not to take from another. Its own agents' are not concerned. */
function limit(runner: RunnerDto, repositories: readonly string[], here: boolean): string | undefined {
  const it = here ? "this computer" : runner.name;
  if (runner.task_slots === 0) return `${here ? "This computer" : it} takes no new Tasks. Its Task slots are set to 0.`;
  const cannot = without(runner);
  if (cannot.length === 0) return undefined;
  const can = MOVING.map(({ label }) => label).filter((label) => !cannot.some((each) => each.label === label));
  const said = [...new Set(cannot.map(({ why }) => why))].map((why) => {
    const which = cannot.filter((each) => each.why === why).map(({ label }) => label);
    return `${listed(which)} ${which.length === 1 ? "is" : "are"} ${why} ${here ? "here" : "there"}`;
  });
  return `For ${code(repositories)}, ${it} can run ${can.length === 0 ? "no Tasks from other computers" : `only ${listed(can)} Tasks`}. ${listed(said)}.`;
}

/** It takes nothing until somebody changes that. What is only unavailable may come back by itself. */
const takesNone = (runner: RunnerDto): boolean =>
  runner.task_slots === 0 || without(runner).filter(({ why }) => why !== "unavailable").length === MOVING.length;

/** What passes by itself, or with the pause. */
function away({ name, online, pause }: RunnerDto, here: boolean): string | undefined {
  const it = here ? "This computer" : name;
  const where = here ? "here" : "there";
  if (!online) return `${it} is offline. No new Task starts ${where} until it is back.`;
  return pause === null ? undefined : `${it} is paused. No new Task starts ${where} until it is resumed.`;
}

/** As things would be with this computer sharing, whether or not it does yet. */
export function taskSharing(runner: RunnerDto, all: readonly RunnerDto[]): TaskSharing {
  const others = all.filter((each) => each.id !== runner.id && sharesTasks(each));
  const mine = noRepositories(runner, true);
  const missing = mine === undefined ? [] : [mine];
  if (others.length === 0) missing.push("No other computer shares new Tasks. Turn it on for one more.");

  const pairs: { readonly other: RunnerDto; readonly both: readonly string[] }[] = [];
  for (const other of others) {
    const theirs = noRepositories(other, false);
    if (theirs !== undefined) missing.push(theirs);
    if (theirs !== undefined || mine !== undefined) continue;
    const both = (runner.repositories ?? []).filter((name) => other.repositories?.includes(name));
    if (both.length > 0) pairs.push({ other, both });
    else missing.push(`No repository is listed on both this computer and ${other.name}. Here: ${code(runner.repositories ?? [])}. On ${other.name}: ${code(other.repositories ?? [])}. Add one to \`~/.pier/task-repos.json\` so that both list it.`);
  }
  const shared = [...new Set(pairs.flatMap(({ both }) => both))];
  const moves = pairs.length === 0 ? [] : [
    // Where one of the two cannot take all of them, only what they have in common: which way they go is said right after.
    ...pairs.map(({ other, both }) =>
      limit(runner, both, true) === undefined && limit(other, both, false) === undefined
        ? `New Claude and Codex Tasks in ${code(both)} can start here or on ${other.name}.`
        : `This computer and ${other.name} both list ${code(both)}.`),
    ...pairs.flatMap(({ other, both }) => [limit(other, both, false), away(other, false)]),
    limit(runner, shared, true),
    away(runner, true),
  ];
  return {
    // One way is enough: a computer that takes none can still send its own agents' Tasks to another.
    works: pairs.some(({ other }) => !takesNone(other)) || (pairs.length > 0 && !takesNone(runner)),
    moves: moves.filter((sentence) => sentence !== undefined),
    missing,
  };
}
