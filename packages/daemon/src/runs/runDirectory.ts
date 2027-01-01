/**
 * What a Run's processes are given: a directory of their own and an environment
 * in which `pier` reaches the daemon's proxy and nothing reaches the real credentials.
 *
 * The host's environment (`HOME`, `PATH`, `SSH_AUTH_SOCK`, the machine's signed-in subscriptions) passes through
 * unchanged, except that every inherited `PIER_*` variable is dropped. The daemon adds only `PIER_RUN_ID`,
 * `PIER_PROXY_URL`, `PIER_STATE_DIR` (`<pierHome>/runs/<run_id>/`), `PIER_AGENT_DIR`, the Run's `pier` first on `PATH`,
 * and `NO_PROXY` with `127.0.0.1,localhost,::1` added.
 *
 * The Run's key to the proxy is in none of them, nor in any argument: any process of the same user can read those of
 * another, whatever sandbox it is in (runtime/execSandbox.ts). It is in a file of the Run's directory that only this user
 * can read, and the daemon's state directory is closed to a called model. The key is scoped: it can still reach a person
 * through `pier task block --on approval|answer`.
 */

import { chmod, mkdir, rm, writeFile } from "node:fs/promises";
import { delimiter, join } from "node:path";

import { RUN_AUTHORIZATION_FILE, UUID_PATTERN } from "@pier/shared/protocol";

export interface RunDirectoryOptions {
  /** The daemon's state directory, normally `~/.pier`. */
  readonly pierHome: string;
  readonly runId: string;
  /** Absolute path of the built CLI, `packages/cli/dist/pier.js`. */
  readonly cliEntry: string;
}

const shellQuoted = (text: string): string => `'${text.replaceAll("'", `'\\''`)}'`;

/**
 * Creates `<pierHome>/runs/<runId>/` with `bin/pier` in it and returns its path.
 *
 * The wrapper runs the CLI only for the Run it was written for. An agent that
 * copies another Run's PATH, or a stray shell that inherits it, gets a refusal,
 * not another Run's identity. This guards against mix-ups, not against a hostile
 * process: every Run on the machine runs as the same OS user.
 */
export async function prepareRunDirectory({ pierHome, runId, cliEntry }: RunDirectoryOptions): Promise<string> {
  if (!UUID_PATTERN.test(runId)) throw new Error(`"${runId}" is not a Run id`);

  const directory = join(pierHome, "runs", runId);
  const wrapper = join(directory, "bin", "pier");
  await mkdir(join(directory, "bin"), { recursive: true, mode: 0o700 });
  await writeFile(
    wrapper,
    `#!/bin/sh
# Written by the Pier daemon for Run ${runId}. Do not copy it into another Run.
if [ "\${PIER_RUN_ID:-}" != '${runId}' ]; then
  echo "pier: this command belongs to Run ${runId}, but PIER_RUN_ID is '\${PIER_RUN_ID:-not set}'." >&2
  echo "pier: use the pier on your own PATH; do not reuse another Run's environment." >&2
  exit 1
fi
exec ${shellQuoted(process.execPath)} ${shellQuoted(cliEntry)} "$@"
`,
  );
  await chmod(wrapper, 0o755);
  return directory;
}

/**
 * Writes the Run's key, `runToken` from `RunProxy.registerRun`, where its `pier` reads it. Made anew, so that it never has
 * the mode of a file that was there. It goes with the Run's directory.
 */
export async function writeRunAuthorization(directory: string, runToken: string): Promise<void> {
  const path = join(directory, RUN_AUTHORIZATION_FILE);
  await rm(path, { force: true });
  await writeFile(path, `Authorization: Bearer ${runToken}\n`, { mode: 0o600, flag: "wx" });
}

export interface RunEnvironmentOptions {
  readonly runId: string;
  /** Directory from `prepareRunDirectory`. */
  readonly directory: string;
  /** The agent's own directory, with its MEMORY.md: `PIER_AGENT_DIR`, wherever the session works. */
  readonly agentDir: string;
  readonly proxyUrl: string;
}

const LOOPBACK_HOSTS = ["127.0.0.1", "localhost", "::1"];

/**
 * The environment for a Run's processes: the daemon's own, so the host's
 * toolchain and logins work as they do for its owner, with four changes.
 *
 * - Every inherited `PIER_*` variable is dropped. The daemon's runner token and
 *   its owner's API token must not reach an agent.
 * - The Run's `pier` comes first on PATH, with the variables it needs.
 * - `PIER_AGENT_DIR` names the agent's own directory, which a Task's session may not work in.
 * - Loopback addresses bypass any HTTP proxy configured on the machine, which
 *   would otherwise swallow requests to the daemon.
 */
export function runEnvironment(base: NodeJS.ProcessEnv, options: RunEnvironmentOptions): NodeJS.ProcessEnv {
  const inherited = Object.fromEntries(Object.entries(base).filter(([name]) => !name.startsWith("PIER_")));
  const noProxy = [
    ...new Set([
      ...`${base.NO_PROXY ?? ""},${base.no_proxy ?? ""}`
        .split(",")
        .map((host) => host.trim())
        .filter((host) => host !== ""),
      ...LOOPBACK_HOSTS,
    ]),
  ].join(",");

  return {
    ...inherited,
    PATH: [join(options.directory, "bin"), base.PATH].filter((entry) => entry !== undefined && entry !== "").join(delimiter),
    PIER_RUN_ID: options.runId,
    PIER_PROXY_URL: options.proxyUrl,
    PIER_STATE_DIR: options.directory,
    PIER_AGENT_DIR: options.agentDir,
    NO_PROXY: noProxy,
    no_proxy: noProxy,
  };
}

/**
 * The same environment, written as changes to `base`: a string sets a variable
 * and null removes it. This is the form a runtime session takes, because the
 * runtime's processes start from the daemon's environment.
 */
export function runEnvironmentChanges(base: NodeJS.ProcessEnv, options: RunEnvironmentOptions): Record<string, string | null> {
  const target = runEnvironment(base, options);
  const changes: Record<string, string | null> = {};
  for (const name of Object.keys(base)) {
    if (target[name] === undefined) changes[name] = null;
  }
  for (const [name, value] of Object.entries(target)) {
    if (value !== undefined && value !== base[name]) changes[name] = value;
  }
  return changes;
}

/**
 * The environment for a side question's process, as changes to `base`: the daemon's own with every `PIER_*`
 * variable removed, like a Run's, and nothing of the Run added: no directory with its key, no proxy, and not the Run's pier.
 */
export function sideQuestionEnvironmentChanges(base: NodeJS.ProcessEnv): Record<string, null> {
  return Object.fromEntries(Object.keys(base).filter((name) => name.startsWith("PIER_")).map((name) => [name, null]));
}
