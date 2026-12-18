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
 */

import { existsSync } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";

import type { RuntimeKind } from "./runtimeSession.ts";

/**
 * Everything allowed, but a signal only to a process in the same sandbox: the runtime's own, and its tools'. `ps`,
 * which is setuid and sends no signal, runs outside the sandbox.
 */
export const SIGNAL_SANDBOX_PROFILE =
  '(version 1)(allow default)(deny signal)(allow signal (target same-sandbox))(allow process-exec (literal "/bin/ps") (with no-sandbox))';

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
 */
export async function sandboxedCommand(directory: string, kind: RuntimeKind, command: string): Promise<string> {
  const path = join(directory, `sandboxed-${kind}`);
  await writeFile(path, `#!/bin/sh\nexec ${SANDBOX_EXEC} -p ${quoted(SIGNAL_SANDBOX_PROFILE)} ${quoted(command)} "$@"\n`, { mode: 0o700 });
  return path;
}
