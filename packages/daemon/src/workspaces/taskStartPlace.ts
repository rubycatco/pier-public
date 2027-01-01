/**
 * Where a Task's session starts (T-583): in the Task's worktree of the repository its `repo` label names, so
 * that the runtime loads that repository's instructions, rules and hooks, or else in the agent's own directory.
 *
 * Decided before the session opens, and kept for as long as it lasts (`sessionPlaces.ts`): a new session starts
 * where the label says, a session that goes on starts where it began. Only for the runtimes in
 * `PROJECT_CWD_RUNTIMES`, which can also be given the agent's own directory to work in beside it.
 *
 * This is a pilot. The label `repo=<name>` counts only for a name the machine's owner listed in
 * `<pierHome>/task-repos.json` (taskRepos.ts). The worktree is made and recorded as `pier task workspace` does
 * (taskWorktree.ts) before the session opens; a `LEASE_FENCED` answer ends the Run there (`RunFencedError`). The
 * agent's own directory is given as an additional directory, and its memory stays there: `PIER_AGENT_DIR`, and
 * absolute paths in the memory blocks. A session that goes on does so where it began, the worktree made again at
 * the same path if it was settled meanwhile; when that cannot be, a new session starts. Claude and Codex only:
 * other runtimes, unlisted names and Tasks without the label start in the agent's directory. The first input says
 * what was done and why in a `<pier-workspace>` block.
 *
 * Away from the agent's own computer (`RunStartFrame.away`) its directory holds nothing but its memory. A Task new to
 * the computer then starts in its worktree or not at all (`AwayStartError`), and so does one whose worktree cannot be
 * made again; one that worked here before goes on as it would on the agent's own.
 */

import { readdir } from "node:fs/promises";
import { join } from "node:path";

import { escapePierTags } from "@pier/shared/protocol";

import type { SessionPlace, SessionPlaces } from "../runs/sessionPlaces.ts";
import type { RuntimeKind } from "../runtime/runtimeSession.ts";
import { approvedRepo } from "./taskRepos.ts";
import { WORKTREE_SETUP_FILE, type EnsuredWorktree } from "./taskWorktree.ts";

/** The runtimes whose Task sessions may start in a worktree. The others refuse a second directory, or are untried. */
export const PROJECT_CWD_RUNTIMES: ReadonlySet<RuntimeKind> = new Set<RuntimeKind>(["claude", "codex"]);

/** What became of making the Task's worktree of a repository and having the server record it. */
export type MadeWorkspace =
  | { readonly kind: "made"; readonly ensured: EnsuredWorktree }
  /** The server says the Run is over: nothing more of it may start. */
  | { readonly kind: "fenced" }
  | { readonly kind: "failed"; readonly reason: string };

/** The server ended the Run while its worktree was being made. */
export class RunFencedError extends Error {
  override readonly name = "RunFencedError";
}

/** Away from the agent's own computer there is no worktree to start in: no session starts, and the server may choose anew. */
export class AwayStartError extends Error {
  override readonly name = "AwayStartError";
}

export interface StartPlace {
  /** The directory the session starts in. */
  readonly cwd: string;
  /** The worktree it is, or undefined for the agent's own directory. */
  readonly place: SessionPlace | undefined;
  /** The session to continue: the one asked for, or undefined when it cannot go on where it began. */
  readonly resume: string | undefined;
  /** What the session's first input of this Run is to say about it, or an empty string. */
  readonly note: string;
}

export interface StartPlaceOptions {
  readonly pierHome: string;
  readonly taskRef: string;
  readonly runtime: RuntimeKind;
  /** The agent's own directory. */
  readonly agentDir: string;
  /** The Task's `repo` label. */
  readonly repo?: string | undefined;
  readonly resume?: string | undefined;
  /** This is not the agent's own computer. */
  readonly away?: boolean | undefined;
  readonly places: SessionPlaces;
  /** Makes (or finds) the Task's worktree of the repository at `path`, and has the server record it. */
  readonly make: (path: string) => Promise<MadeWorkspace>;
}

const short = (commit: string): string => commit.slice(0, 10);
const block = (lines: readonly string[]): string => `<pier-workspace>\n${escapePierTags(lines.join("\n"))}\n</pier-workspace>`;
const ownDirectory = (agentDir: string): string =>
  `Your own directory, with MEMORY.md, notes/ and skills/, is ${agentDir} ($PIER_AGENT_DIR); keep those there, never in the repository.`;

/** How the worktree's branch began and its setup went: what an agent would read in `pier task workspace`'s answer. */
function startLines(ensured: EnsuredWorktree): string[] {
  const lines: string[] = [];
  const start = ensured.started_from;
  if (start !== null) {
    const at = `${start.name} (${short(start.commit)} ${start.subject})`;
    if (start.from === "remote") lines.push(`The branch starts at ${at}, fetched just now.`);
    else if (start.from === "branch") lines.push(`It continues the Task's branch, at ${at}.`);
    else {
      lines.push(
        `The branch starts at the main checkout's ${at}, not at the remote's default branch${start.remote_skipped === null ? "" : `: ${start.remote_skipped}`}. Check it against the remote before building on it.`,
      );
    }
  }
  if (ensured.setup_skipped !== null) lines.push(`${WORKTREE_SETUP_FILE} was not run: ${ensured.setup_skipped}.`);
  else if (ensured.setup !== null && ensured.setup.exit_code !== 0) {
    lines.push(`${WORKTREE_SETUP_FILE} failed (exit ${ensured.setup.exit_code ?? "killed"}); its output ends:`, ensured.setup.output.slice(-1_000));
  } else if (ensured.setup !== null) lines.push(`${WORKTREE_SETUP_FILE} ran.`);
  return lines;
}

const placeOf = (ensured: EnsuredWorktree): SessionPlace => ({ repo_path: ensured.workspace.repo_path, path: ensured.workspace.path });

/** Where the session starts. Throws `RunFencedError` when the server ended the Run meanwhile. */
export async function taskStartPlace(options: StartPlaceOptions): Promise<StartPlace> {
  const { taskRef, runtime, agentDir, repo, resume, away = false, places, make } = options;
  const own = (note: string, keepResume: boolean = true): StartPlace => ({
    cwd: agentDir,
    place: undefined,
    resume: keepResume ? resume : undefined,
    note,
  });
  const made = async (path: string): Promise<Exclude<MadeWorkspace, { kind: "fenced" }>> => {
    const result = await make(path);
    if (result.kind === "fenced") throw new RunFencedError(`The server ended the Run while ${taskRef}'s worktree was being made.`);
    return result;
  };

  const notStarted = (why: string): AwayStartError =>
    new AwayStartError(`${taskRef} was not started here: this is not its agent's own computer, and ${why}.`);
  /** Whether the Task has a worktree here: then the agent has worked on it here before. */
  const workedHere = async (): Promise<boolean> => (await readdir(join(options.pierHome, "worktrees", taskRef)).catch(() => [])).length > 0;

  if (resume !== undefined) {
    const began = PROJECT_CWD_RUNTIMES.has(runtime) ? await places.get(resume) : undefined;
    // Began in the agent's own directory, and goes on there.
    if (began === undefined) return own("");
    const again = await made(began.repo_path);
    if (again.kind === "made" && again.ensured.workspace.path === began.path) {
      const place = placeOf(again.ensured);
      if (!again.ensured.created) return { cwd: place.path, place, resume, note: "" };
      return {
        cwd: place.path,
        place,
        resume,
        note: block([`This session goes on in ${place.path}. The worktree had been removed since; it was made again.`, ...startLines(again.ensured)]),
      };
    }
    // The session cannot go on where it began: a new one starts, and is told why.
    const why =
      again.kind === "failed" ? again.reason : `the worktree of ${began.repo_path} is at ${again.ensured.workspace.path} now, not at ${began.path}`;
    if (away && again.kind === "failed") throw notStarted(`its worktree of ${began.repo_path} could not be made again (${why})`);
    const lead = `This is a new session of ${taskRef}: the one before worked in ${began.path}, and cannot go on elsewhere (${why}).`;
    if (again.kind === "failed") {
      return own(block([lead, `This session works in your own directory. Before you change files in ${began.repo_path}, run \`pier task workspace ${began.repo_path}\`.`]), false);
    }
    const place = placeOf(again.ensured);
    return { cwd: place.path, place, resume: undefined, note: block([lead, `This session works in ${place.path}.`, ...startLines(again.ensured), ownDirectory(agentDir)]) };
  }

  if (repo === undefined) return own("");
  const label = `The Task's label repo=${repo}`;
  if (!PROJECT_CWD_RUNTIMES.has(runtime)) {
    if (away && !(await workedHere())) throw notStarted(`${runtime} sessions do not start in a worktree`);
    return own(block([`${label} is not used for ${runtime} sessions yet: this session works in your own directory. Run \`pier task workspace <path>\` before you change a repository's files.`]));
  }
  const approved = await approvedRepo(options.pierHome, repo);
  if ("refused" in approved) {
    if (away && !(await workedHere())) throw notStarted(approved.refused);
    return own(block([`${label} was not used, because ${approved.refused}: this session works in your own directory. Run \`pier task workspace <path>\` before you change a repository's files.`]));
  }
  const fresh = await made(approved.path);
  if (fresh.kind === "failed") {
    if (away) throw notStarted(`no worktree could be made of ${approved.path} (${fresh.reason})`);
    return own(
      block([
        `${label} names ${approved.path}, but no worktree could be made of it (${fresh.reason}): this session works in your own directory. Run \`pier task workspace ${approved.path}\` before you change its files.`,
      ]),
    );
  }
  const place = placeOf(fresh.ensured);
  return {
    cwd: place.path,
    place,
    resume: undefined,
    note: block([
      `${label} names ${place.repo_path}: this session works in its worktree ${place.path}, on branch ${fresh.ensured.workspace.branch}, and has the repository's own instructions and hooks. Change its files there.`,
      ...startLines(fresh.ensured),
      ownDirectory(agentDir),
    ]),
  };
}
