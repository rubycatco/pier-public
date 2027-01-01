/**
 * Grok Build with a home of Pier's own, so that the machine owner's personal configuration stays out of its sessions.
 *
 * Left alone, Grok gives every session the instructions, rules, hooks and MCP servers of `~/.grok`, and those it finds
 * for Claude Code and Cursor in `~/.claude`, `~/.claude.json` and `~/.cursor`, and OAR has no option that leaves them
 * out (`userConfiguration`). Grok's own settings do, without a change to any file of the owner's:
 *
 * - `GROK_HOME` is `<pierHome>/runtimes/grok`. Its sessions are kept there, so the directory stays the same and is never
 *   cleared: a session is resumed from it.
 * - The sign-in stays the owner's: `GROK_AUTH_PATH` names their own `auth.json`, which only Grok reads and writes, under
 *   the lock Grok keeps beside it. So a sign-in from Pier changes the account of the owner's `grok` too.
 * - `GROK_CLAUDE_*_ENABLED` and `GROK_CURSOR_*_ENABLED` turn off what it reads of the other two.
 * - Plugins installed in Claude Code bring MCP servers and hooks that those do not cover. `[claude_compat] imported` in
 *   the home's `config.toml`, which says the owner's Claude Code settings were taken over already, leaves them out.
 * - xAI turns two more things on for a signed-in account, over the network: Grok's own memory, part of which every Grok agent
 *   on the machine would share, and the connectors of the owner's xAI account. `GROK_MEMORY` and `GROK_MANAGED_*` turn them off.
 *
 * Checked with Grok 1.0.116 (T-2267:13), new and resumed sessions alike. Skills in the `.agents` directory of the owner's
 * home still show, as their skills do in Claude Code. What the owner set in `~/.grok/config.toml`, custom models among it, does not apply.
 *
 * Every call that starts Grok gets the same environment here, so that the models and the usage Pier shows are those a
 * session has.
 */

import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";

import type { Runtime } from "@botiverse/oar/browser";

type Environment = Readonly<Record<string, string | null | undefined>>;

export const grokHome = (pierHome: string): string => join(pierHome, "runtimes", "grok");

/** As for Claude Code (claudeLogin.ts): it answers in about a second, and the listing that follows has the rest of the daemon's minute. */
const AUTH_STATUS_TIMEOUT_MS = 10_000;

const OTHER_HARNESSES = ["CLAUDE", "CURSOR", "CODEX"].flatMap((vendor) =>
  ["SKILLS", "RULES", "AGENTS", "MCPS", "HOOKS", "SESSIONS"].map((part) => [`GROK_${vendor}_${part}_ENABLED`, "0"] as const),
);

/** What each process of Grok's is given. `daemon` is the daemon's own environment, where the owner may have moved their Grok home. */
export function grokEnv(pierHome: string, daemon: NodeJS.ProcessEnv = process.env): Readonly<Record<string, string | null>> {
  return {
    GROK_HOME: grokHome(pierHome),
    GROK_AUTH_PATH: daemon.GROK_AUTH_PATH || join(daemon.GROK_HOME || join(homedir(), ".grok"), "auth.json"),
    ...Object.fromEntries(OTHER_HARNESSES),
    // Settings of the owner's given by variable, which would be laid over the home's own.
    GROK_CONFIG: null,
    GROK_CONFIG_PATH: null,
    // A question nobody at the machine will answer: an agent asks in Pier.
    GROK_ASK_USER_QUESTION: "0",
    // Its tool that sends feedback, the session with it, to xAI.
    GROK_FEEDBACK_ENABLED: "0",
    // Grok's own source says these keep a session's record on the machine; no one has seen that they do (docs/running-agents.md).
    GROK_TELEMETRY_ENABLED: "0",
    GROK_TELEMETRY_TRACE_UPLOAD: "0",
    GROK_STORAGE_MODE: "local",
    // Notes it takes after each turn and gives to later sessions, some to those of every agent here: what one agent was told
    // in a direct conversation would reach another, where nobody sees it in Pier. An agent's memory is its own MEMORY.md.
    GROK_MEMORY: "0",
    // The MCP servers of the owner's xAI account.
    GROK_MANAGED_MCPS_ENABLED: "0",
    GROK_MANAGED_MCP_GATEWAY_TOOLS_ENABLED: "0",
    // The owner updates it: a session must not change the program the others run.
    GROK_DISABLE_AUTOUPDATER: "1",
  };
}

/**
 * Has a process of Grok's take a sign-in for ended while it still has `leftMs`: Grok then renews it as it starts. Of itself it
 * does so from 5 minutes before the end, and one that cannot renew it is signed out from then on; with 0 it goes on to the end.
 * Grok's own setting ("Automatic Credential Refresh" in its README; checked with 1.0.116, T-2587).
 */
export const grokSignInEndsEarly = (leftMs: number): Readonly<Record<string, string>> => ({ GROK_AUTH_EARLY_INVALIDATION_SECS: String(Math.ceil(leftMs / 1_000)) });

const OWN_CONFIG = `# Written by Pier, for the Grok Build sessions of its agents.
# It keeps what the owner of this computer set up for Claude Code, plugins included, out of them.
[claude_compat]
imported = true
`;

/** Whether the config says so in the section's own lines. Grok adds sections of its own to the file. */
const saysImported = (config: string): boolean => /^\[claude_compat\][ \t]*\r?\n(?:(?!\[).*\r?\n)*?imported[ \t]*=[ \t]*true[ \t]*(?:#.*)?$/mu.test(config);

/** Makes the home, and its config where that does not leave the owner's plugins out. It fails rather than leave them in. */
export async function prepareGrokHome(pierHome: string): Promise<void> {
  const home = grokHome(pierHome);
  const path = join(home, "config.toml");
  const config = await readFile(path, "utf8").catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return "";
    throw error;
  });
  if (saysImported(config)) return;
  await mkdir(home, { recursive: true, mode: 0o700 });
  // Runs, each a process of its own, and the daemon's own readings may start at once: whole files, each under a name of its own.
  const partial = `${path}.${randomUUID()}.tmp`;
  await writeFile(partial, OWN_CONFIG, { mode: 0o600 });
  await rename(partial, path);
}

/** Grok's runtime, each of its calls in Pier's Grok home. */
export function inPiersGrokHome(runtime: Runtime, pierHome: string): Runtime {
  const { installation, authStatus, listModels, accountUsage, login, session } = runtime;
  const env = grokEnv(pierHome);
  const within = <Options extends { readonly env?: Environment | undefined }>(options: Options): Options => ({ ...options, env: { ...options.env, ...env } });
  return {
    ...runtime,
    ...(installation === undefined
      ? {}
      : {
          // Asked before every other call, so the home is ready for each of them.
          installation: async (options = {}) => {
            const found = await installation(within(options));
            if (found.kind === "available") await prepareGrokHome(pierHome);
            return found;
          },
        }),
    ...(listModels === undefined
      ? {}
      : {
          // Grok lists its models signed in or not, and a computer that lists some is given work (T-1454).
          listModels: async (found, options = {}) => {
            // The first of the two to start Grok, so the one that renews a sign-in.
            const ask = async () => authStatus?.(found, { env: within(options).env, timeoutMs: AUTH_STATUS_TIMEOUT_MS });
            let status = await ask();
            // The run of Grok that renews it says "not authenticated" too: it looks first. Else it would count as signed out until the next listing.
            if (status?.kind === "logged_out") status = await ask();
            return status?.kind === "logged_out" ? { kind: "unauthenticated", detail: "grok models: not authenticated" } : listModels(found, within(options));
          },
        }),
    ...(accountUsage === undefined ? {} : { accountUsage: (found, options = {}) => accountUsage(found, within(options)) }),
    ...(login === undefined ? {} : { login: (found, interaction, options = {}) => login(found, interaction, within(options)) }),
    session: (found, { appendSystemPrompt, ...options }) =>
      // Grok keeps the instructions a session began with, over a compaction too, and OAR refuses them on a resume, the same text included.
      session(found, within({ ...options, ...(options.resume !== undefined || appendSystemPrompt === undefined ? {} : { appendSystemPrompt }) })),
  };
}
