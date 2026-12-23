/**
 * A Run's runtime, and every tool it runs, in a sandbox of its own that lets them signal only each other (T-1138).
 * A `pkill` written too wide in one Run no longer ends another Run, the daemon, or what `pier bg` started: the
 * system refuses the signal with "Operation not permitted". Nothing else is held back: files, the network and the
 * keychain are as before. This guards against a slip, not an attack (docs/DESIGN.md §4.5).
 *
 * macOS only, with `sandbox-exec`. The Run's process, and with it OAR's watchdog, stays outside: it ends the runtime,
 * and the runtime's tools cannot end it. So does the daemon's sweep of what a Run leaves (`runs/processSweep.ts`), which
 * still sees and ends what is inside. Setuid programs do not run in a sandbox; `ps` alone runs outside it when called
 * from inside, since it only reads the process table, so agents and the sweep's own tests have it. `top` and `sudo` do not run.
 *
 * A runtime set to sandbox itself (Codex with `OAR_CODEX_SANDBOX`, Claude Code with `sandbox.enabled`) is left as its
 * owner set it: Pier puts no sandbox of its own around another's. Only Claude Code and Codex are put in one: they
 * have been run in it, and the other runtimes have not.
 *
 * The same sandbox keeps the main checkout of each repository with a Task worktree on this machine as it is (T-1183):
 * its files cannot be written, nor its HEAD, index or HEAD's log, nor any worktree's `git stash`, which all of a
 * repository's worktrees share. The rest of its `.git` stays writable, where git keeps worktrees, objects, branches and
 * remotes, so a Task's worktree commits, fetches, rebases and collects garbage as before. A slip guard too: plumbing
 * such as `git update-ref` still moves the main checkout's branch from a worktree, and so does `git reset --soft` in a
 * repository that keeps no log of HEAD (`core.logAllRefUpdates` off): the branch's own ref stays writable, or every
 * `git gc` would fail to prune it. `git stash clear` still drops a stash a `git gc` outside the sandbox packed into
 * `packed-refs`, which deleting a branch must write.
 */

import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { readdir, readFile, realpath, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, join, relative, resolve, sep } from "node:path";
import { promisify } from "node:util";

import type { RuntimeKind } from "./runtimeSession.ts";

/**
 * Everything allowed, but a signal only to a process in the same sandbox: the runtime's own, and its tools'. `ps`,
 * which is setuid and sends no signal, runs outside the sandbox.
 */
export const SIGNAL_SANDBOX_PROFILE =
  '(version 1)(allow default)(deny signal)(allow signal (target same-sandbox))(allow process-exec (literal "/bin/ps") (with no-sandbox))';

/** A repository whose main checkout a Run's runtime may not change, by real paths. */
export interface KeptRepository {
  /** Its git directory, which all its worktrees share: `<checkout>/.git`, or the repository itself when it is bare. */
  readonly gitDir: string;
  /** A bare repository has no main checkout: only its stash is kept. */
  readonly bare: boolean;
  /**
   * Its main checkout, where git records it: around a `.git`, or `core.worktree`. Unknown for a git directory kept
   * apart from its checkout (`--separate-git-dir`) without `core.worktree`: then only its HEAD, index and stash are kept.
   */
  readonly checkout?: string;
}

/** The git directory that the worktree at `worktree` shares with its repository, as a real path; undefined when there is none. */
async function sharedGitDir(worktree: string): Promise<string | undefined> {
  try {
    const pointer = /^gitdir: (.+)$/m.exec(await readFile(join(worktree, ".git"), "utf8"))?.[1];
    if (pointer === undefined) return undefined;
    // The worktree's own directory in the repository's, `<git dir>/worktrees/<name>`, says where that is.
    const own = resolve(worktree, pointer.trim());
    return await realpath(resolve(own, (await readFile(join(own, "commondir"), "utf8")).trim()));
  } catch {
    // Not a worktree (`.git` is a directory), removed meanwhile, or its repository is gone.
    return undefined;
  }
}

/** What is in `directory`, by name; nothing when it is not there, or removed meanwhile. */
const entries = (directory: string): Promise<string[]> => readdir(directory).catch(() => []);

/**
 * The repositories with a Task worktree on this machine as they are now, from `<pierHome>/worktrees/T-n/<name>`:
 * those whose path `pier task workspace` records as `repo_path`. A repository is kept as it is from the first session
 * opened after its first Task worktree here.
 */
export async function keptRepositories(pierHome: string): Promise<KeptRepository[]> {
  const root = join(pierHome, "worktrees");
  const found = await Promise.all(
    (await entries(root)).map(async (task) => Promise.all((await entries(join(root, task))).map((name) => sharedGitDir(join(root, task, name))))),
  );
  const gitDirs = [...new Set(found.flat().filter((gitDir) => gitDir !== undefined))].toSorted();
  return Promise.all(gitDirs.map((gitDir) => described(gitDir)));
}

/**
 * The repository of the Task worktree at `worktree`, as `keptRepositories` finds it while the worktree is there; undefined
 * for a path that is not `<pierHome>/worktrees/T-n/<name>`, or no worktree. Read before a worktree is removed, the
 * repository is known even when it was its last (T-1258).
 */
export async function keptRepositoryAt(pierHome: string, worktree: string): Promise<KeptRepository | undefined> {
  const [root, real] = await Promise.all([realpath(join(pierHome, "worktrees")), realpath(worktree)]).catch(() => [undefined, undefined]);
  if (root === undefined || real === undefined) return undefined;
  const parts = relative(root, real).split(sep);
  if (parts.length !== 2 || parts.some((part) => part === "" || part === "..")) return undefined;
  const gitDir = await sharedGitDir(real);
  return gitDir === undefined ? undefined : described(gitDir);
}

/** A setting of the repository whose git directory is `gitDir`, as git reads it; undefined when it has none. */
async function setting(gitDir: string, ...asked: string[]): Promise<string | undefined> {
  const said = await promisify(execFile)("git", ["--git-dir", gitDir, "config", ...asked], { timeout: 10_000 }).catch(() => undefined);
  return said?.stdout.trim() || undefined;
}

/**
 * The repository whose git directory is `gitDir` as git sees it. A bare repository may be kept as `<directory>/.git`
 * too, with its worktrees beside it in `<directory>`; a checkout's git directory may be elsewhere, by any name.
 */
async function described(gitDir: string): Promise<KeptRepository> {
  if ((await setting(gitDir, "--bool", "core.bare")) === "true") return { gitDir, bare: true };
  const worktree = await setting(gitDir, "--path", "core.worktree");
  const checkout = worktree === undefined ? (basename(gitDir) === ".git" ? dirname(gitDir) : undefined) : await realpath(resolve(gitDir, worktree)).catch(() => undefined);
  return checkout === undefined ? { gitDir, bare: false } : { gitDir, bare: false, checkout };
}

/**
 * The sandbox's profile for `repositories`, with the paths it is given as parameters (`-D`): the signals kept in, each
 * main checkout read-only but for its git directory, and in that its HEAD, index and stash. A later rule wins.
 */
export function sandboxProfile(repositories: readonly KeptRepository[]): { readonly profile: string; readonly parameters: readonly string[] } {
  const parameters: string[] = [];
  const checkouts: string[] = [];
  const gitDirs: string[] = [];
  const kept: string[] = [];
  repositories.forEach(({ gitDir, bare, checkout }, index) => {
    const at = (name: string): string => `(literal (string-append (param "GIT_DIR_${String(index)}") "/${name}"))`;
    parameters.push(`GIT_DIR_${String(index)}=${gitDir}`);
    if (checkout !== undefined) {
      parameters.push(`CHECKOUT_${String(index)}=${checkout}`);
      checkouts.push(`(deny file-write* (subpath (param "CHECKOUT_${String(index)}")))`);
      gitDirs.push(`(allow file-write* (subpath (param "GIT_DIR_${String(index)}")))`);
    }
    if (!bare) {
      // Not their lock files: `git gc` takes HEAD's to expire its log, and changes nothing through it.
      kept.push(`(deny file-write* ${at("HEAD")} ${at("index")} ${at("index.lock")})`);
      // Appending to HEAD's log comes before a branch HEAD is on moves, as in `git reset --soft`; rewriting it, as `git gc` does, is not refused.
      kept.push(`(deny file-write-data ${at("logs/HEAD")})`);
    }
    kept.push(`(deny file-write* ${at("refs/stash")} ${at("logs/refs/stash")})`);
  });
  return { profile: [SIGNAL_SANDBOX_PROFILE, ...checkouts, ...gitDirs, ...kept].join(""), parameters };
}

const SANDBOX_EXEC = "/usr/bin/sandbox-exec";

const SANDBOXED_RUNTIMES: readonly RuntimeKind[] = ["claude", "codex"];

/** Whether Runs here can be put in a sandbox of their own: on macOS, which has `sandbox-exec`. */
export function signalSandboxAvailable(platform: NodeJS.Platform = process.platform): boolean {
  return platform === "darwin" && existsSync(SANDBOX_EXEC);
}

/** A variable as the runtime's processes have it: the session's change to the daemon's environment, if any. */
const effective = (env: Readonly<Record<string, string | null>>, name: string): string | undefined =>
  name in env ? (env[name] ?? undefined) : process.env[name];

/** Whether a Claude Code settings file turns its sandbox on. A file that is not there, or not JSON, does not. */
async function turnsSandboxOn(path: string): Promise<boolean> {
  try {
    const settings = JSON.parse(await readFile(path, "utf8")) as { sandbox?: { enabled?: unknown } } | null;
    return settings?.sandbox?.enabled === true;
  } catch {
    return false;
  }
}

/**
 * Why a session of `kind`, working in `cwd` with `env` (changes to the daemon's environment), is not to be put in a
 * sandbox of Pier's; undefined when it is.
 */
export async function whyNotSandboxed(kind: RuntimeKind, cwd: string, env: Readonly<Record<string, string | null>>): Promise<string | undefined> {
  if (!SANDBOXED_RUNTIMES.includes(kind)) return `Pier puts only ${SANDBOXED_RUNTIMES.join(" and ")} in a sandbox`;
  if (kind === "codex") {
    const mode = effective(env, "OAR_CODEX_SANDBOX");
    return mode === undefined || mode === "" || mode === "danger-full-access" ? undefined : `OAR_CODEX_SANDBOX sets Codex's own sandbox (${mode})`;
  }
  const home = effective(env, "HOME") ?? homedir();
  const files = [
    "/Library/Application Support/ClaudeCode/managed-settings.json",
    join(effective(env, "CLAUDE_CONFIG_DIR") ?? join(home, ".claude"), "settings.json"),
    join(cwd, ".claude", "settings.json"),
    join(cwd, ".claude", "settings.local.json"),
  ];
  for (const file of files) {
    // oxlint-disable-next-line no-await-in-loop -- The first file that turns it on is the one named.
    if (await turnsSandboxOn(file)) return `${file} turns Claude Code's own sandbox on`;
  }
  return undefined;
}

/** `text` as one word for `sh`. */
const quoted = (text: string): string => `'${text.replaceAll("'", `'\\''`)}'`;

/**
 * Writes `<directory>/sandboxed-<kind>`, which runs `command` with its arguments in a sandbox of its own, and returns
 * its path. `sandbox-exec` puts itself in the sandbox and then becomes `command`: the runtime keeps its process id.
 * Not on the PATH of the runtime's tools: a tool that runs the runtime again runs it as installed, in this sandbox.
 * Written anew for each session, with the repositories that have a Task worktree under `pierHome` then, or those given.
 */
export async function sandboxedCommand(
  place: { readonly directory: string; readonly pierHome: string; readonly repositories?: readonly KeptRepository[] },
  kind: RuntimeKind,
  command: string,
): Promise<string> {
  const path = join(place.directory, `sandboxed-${kind}`);
  const { profile, parameters } = sandboxProfile(place.repositories ?? (await keptRepositories(place.pierHome)));
  const defined = parameters.map((parameter) => `-D ${quoted(parameter)} `).join("");
  await writeFile(path, `#!/bin/sh\nexec ${SANDBOX_EXEC} -p ${quoted(profile)} ${defined}${quoted(command)} "$@"\n`, { mode: 0o700 });
  return path;
}
