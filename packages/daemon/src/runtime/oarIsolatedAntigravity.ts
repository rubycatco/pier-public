/**
 * Isolated zero-tool agy (Antigravity CLI) sessions for consult advisors (T-1402), verified on agy 1.6.1.
 *
 * agy has no switch that turns its tools off and does not report a session's tool list over ACP, so the isolation is
 * built from three parts, each checked by hand on the mini (T-1402:7):
 * - A custom agent written for this session alone (`agentFile`, in the workspace's agents directory: `tools: []`,
 *   `excludeDefaultComponents: true`, the system prompt as its body), chosen with `agy acp --agent <name>`. The model is
 *   then offered only `manage_task`, which lists and stops this conversation's background tasks; no tool can start one.
 * - A private gemini directory (`GEMINI_HOME`, which OAR passes as `--gemini-dir`) inside the session's own directory,
 *   holding a copy of the login token and settings that deny every file, command, URL and MCP action. agy then reads
 *   none of the user's settings, MCP servers, skills, plugins, rules or memories, and the conversation is saved only
 *   there, so it goes when the directory does.
 * - A readback before the first question: the private store holds exactly one conversation, and it names this session's
 *   agent and its file. Over ACP an agent name agy cannot find falls back to the default agent and every tool without a
 *   word, so nothing else says the agent took effect.
 *
 * `search_web` is not subject to permission rules: only the agent, as the readback confirms it, keeps it out.
 */

import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { chmod, copyFile, mkdir, readdir, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

export const ANTIGRAVITY_ISOLATED_PANEL_SINCE = "1.6.1";

/** The file agy keeps its Google sign-in in, under `<gemini directory>/antigravity-cli/`. */
const TOKEN_FILE = "antigravity-oauth-token";

/** Every action agy's permission rules cover, denied: what stops file and command tools should the agent not apply. */
export const ANTIGRAVITY_DENY_ALL_SETTINGS = {
  permissions: {
    deny: ["read_file(*)", "write_file(*)", "read_url(*)", "execute_url(*)", "download_url(*)", "command(*)", "mcp(*)"],
  },
};

/** The user's own gemini directory, which holds agy's sign-in: `GEMINI_HOME`, else `~/.gemini`. */
function sourceGeminiDirectory(): string {
  const configured = process.env.GEMINI_HOME;
  return configured !== undefined && configured !== "" ? configured : join(homedir(), ".gemini");
}

/** Why agy cannot be signed in to an isolated session on this machine, or undefined when it can. */
export function antigravityLoginProblem(): string | undefined {
  return existsSync(join(sourceGeminiDirectory(), "antigravity-cli", TOKEN_FILE))
    ? undefined
    : "Isolated agy sessions copy agy's Google sign-in, and agy is not signed in that way on this machine.";
}

/** Where agy looks for a workspace's agent `name`: its agents directory under `cwd`. */
export const agentFile = (cwd: string, name: string): string => join(cwd, ".agents", "agents", `${name}.md`);

export interface AntigravityStaging {
  /** Where the session's private gemini directory is: the session's `GEMINI_HOME`. */
  readonly geminiHome: string;
  /** The agent to start with `--agent`. */
  readonly agentName: string;
  /** Copies the sign-in into the private directory; run it inside the login gate, right before the session opens. */
  copyLogin(): Promise<void>;
}

/** Writes the private gemini directory and the agent for one session in `directory`, whose `cwd` is the session's. */
export async function stageAntigravitySession(directory: string, cwd: string, systemPrompt: string): Promise<AntigravityStaging> {
  const geminiHome = join(directory, "gemini");
  const state = join(geminiHome, "antigravity-cli");
  await mkdir(state, { recursive: true, mode: 0o700 });
  await writeFile(join(state, "settings.json"), `${JSON.stringify(ANTIGRAVITY_DENY_ALL_SETTINGS, null, 2)}\n`, { mode: 0o600 });

  const agentName = `pier-advisor-${randomBytes(6).toString("hex")}`;
  const file = agentFile(cwd, agentName);
  await mkdir(dirname(file), { recursive: true, mode: 0o700 });
  const definition = [
    "---",
    `name: ${agentName}`,
    "description: Pier consult advisor with no tools",
    "tools: []",
    "excludeDefaultComponents: true",
    "subagent: false",
    "---",
    systemPrompt,
    "",
  ].join("\n");
  await writeFile(file, definition, { mode: 0o600 });

  return {
    geminiHome,
    agentName,
    copyLogin: async () => {
      const copied = join(state, TOKEN_FILE);
      await copyFile(join(sourceGeminiDirectory(), "antigravity-cli", TOKEN_FILE), copied);
      await chmod(copied, 0o600);
    },
  };
}

const READBACK_WAIT_MS = 3_000;
const READBACK_POLL_MS = 100;

/** What the private store says about the session's agent: a problem, or undefined when it names this agent and its file. */
async function readStore(geminiHome: string, agentName: string, names: readonly string[]): Promise<string | undefined> {
  const stores = names.filter((name) => name.endsWith(".db"));
  if (stores.length !== 1) {
    return `agy's private store holds ${stores.length} conversations where this session's one was expected.`;
  }
  // Loaded here, not with the module: only an agy advisor's opening reads a store.
  const { DatabaseSync } = await import("node:sqlite");
  const db = new DatabaseSync(join(geminiHome, "antigravity-cli", "conversations", stores[0]!), { readOnly: true });
  try {
    const rows = db.prepare("SELECT data FROM trajectory_metadata_blob").all() as { data?: unknown }[];
    const recorded = rows.map((row) => (row.data instanceof Uint8Array ? Buffer.from(row.data).toString("latin1") : "")).join("\n");
    if (!recorded.includes(agentName) || !recorded.includes(agentFile("", agentName))) {
      return `agy did not start this session's zero-tool agent (${agentName}); it may have fallen back to its default agent and tools.`;
    }
    return undefined;
  } finally {
    db.close();
  }
}

/**
 * Confirms, before the first question, that agy started this session's agent: the private store holds exactly one
 * conversation, and its metadata names the agent and its file. Waits up to 3 seconds for agy to write it. Never throws.
 */
export async function verifyAntigravityIsolationReadback(geminiHome: string, agentName: string): Promise<string | undefined> {
  const conversations = join(geminiHome, "antigravity-cli", "conversations");
  const deadline = Date.now() + READBACK_WAIT_MS;
  let problem = "agy wrote no conversation to its private store to confirm the zero-tool agent.";
  for (;;) {
    try {
      const names = existsSync(conversations) ? await readdir(conversations) : [];
      if (names.some((name) => name.endsWith(".db"))) {
        const found = await readStore(geminiHome, agentName, names);
        if (found === undefined) return undefined;
        problem = found;
      }
    } catch (error) {
      problem = `agy's private store could not be read: ${error instanceof Error ? error.message : String(error)}`;
    }
    if (Date.now() >= deadline) return problem;
    await new Promise((resolve) => setTimeout(resolve, READBACK_POLL_MS));
  }
}
