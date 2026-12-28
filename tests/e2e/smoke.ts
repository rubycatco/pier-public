/**
 * `pnpm dev:smoke`: one exchange through a whole Pier, printed as it happens.
 *
 * The owner mentions the agent twice in a channel; each time the agent is
 * expected to answer, in the thread under the mention or in the channel. By
 * default a script plays the agent, so the check needs no model, login or
 * tokens and proves the plumbing only. With
 * `--runtime claude`, `codex`, `antigravity`, `pi`, `kimi`, `dsh`, `minimax-code` or `grok` the agent is this machine's real
 * runtime: that also proves the runtime starts, reads Pier's prompt and uses
 * the `pier` command, and shows what the second turn read from the prompt cache.
 *
 * Needs a Postgres server at DATABASE_URL (default: the one from
 * deploy/docker-compose.yml). It creates a database of its own and drops it.
 */

import { parseArgs } from "node:util";

import { isRuntimeKind } from "../../packages/daemon/src/runtime/runtimeSession.ts";
import { messagesOf, readStatesOf, runsOf, threadMessagesOf } from "../../packages/server/src/db/testing.ts";
import buildCli from "./buildCli.ts";
import { eventually, startStack, type AgentScript, type Stack } from "./stack.ts";

const USAGE = `Usage: pnpm dev:smoke [--runtime scripted|claude|codex|antigravity|pi|kimi|dsh|minimax-code|grok] [--model <name>]

  scripted (default)  A script plays the agent. No model is called.
  claude, codex,      The agent is this machine's Claude Code, Codex, Antigravity
  antigravity (agy),  (agy), pi, Kimi Code (kimi), DeepSeek Harness (dsh),
  pi, kimi, dsh,      MiniMax Code (mcode) or Grok Build (grok), with your login. It
  minimax-code, grok  runs as you, without asking before it acts, and spends tokens.
  --model <name>      With a real runtime: the runtime's own name of the model to use,
                      such as gpt-6.2-sol or deepseek-official/deepseek-v4-pro.
                      Without it
                      the runtime uses its configured default.`;

const { values } = parseArgs({
  options: { runtime: { type: "string", default: "scripted" }, model: { type: "string" }, help: { type: "boolean", short: "h" } },
});
if (values.help) {
  console.log(USAGE);
  process.exit(0);
}
const { model } = values;
const runtime = values.runtime === "agy" ? "antigravity" : values.runtime;
if ((runtime !== "scripted" && !isRuntimeKind(runtime)) || (runtime === "scripted" && model !== undefined) || model === "") {
  console.error(USAGE);
  process.exit(2);
}

/** The scripted agent: answers with the word it was asked for, through the `pier` command like a real one. */
const scripted: AgentScript = async (agent) => {
  if (agent.conversation === undefined) return;
  agent.turn.say("answering");
  await agent.say(agent.conversation, /single word (\w+)/.exec(agent.turn.input)?.[1] ?? "pong");
};

const real = runtime !== "scripted";
/** How long one turn may take: a script answers at once, a model needs to start and think. */
const TURN_TIMEOUT_MS = real ? 180_000 : 20_000;

interface Usage {
  readonly inputNew: number;
  readonly cacheRead: number;
  readonly cacheWrite: number;
  readonly output: number;
}

/** Token totals over every Run so far. */
async function usageSoFar(stack: Stack): Promise<Usage> {
  const total = { inputNew: 0, cacheRead: 0, cacheWrite: 0, output: 0 };
  for (const run of await runsOf(stack.database.db)) {
    total.inputNew += run.inputNewTokens;
    // A count the runtime did not report adds nothing.
    total.cacheRead += run.cacheReadTokens ?? 0;
    total.cacheWrite += run.cacheWriteTokens ?? 0;
    total.output += run.outputTokens;
  }
  return total;
}

/**
 * The owner asks for `word`; resolves with what the turn used once the agent's
 * turn for that message has ended, and fails when the agent did not answer with it.
 */
async function exchange(stack: Stack, turn: number, word: string, before: Usage): Promise<Usage> {
  const { workspace, channel, database } = stack;
  const text = `@${workspace.agent.handle} Pier smoke check, turn ${turn}. Reply in ${channel} with the single word ${word}.`;
  const sent = await stack.asOwner("send", channel, text);
  if (sent.code !== 0) throw new Error(`The owner's pier send failed:\n${sent.stdout}${sent.stderr}`);
  console.log(`> @${workspace.owner.handle} in ${channel}: ${text}`);
  const asked = (await messagesOf(database.db, workspace.channelId)).at(-1)?.seq ?? 0;

  const after = await eventually(
    async () => {
      const later = (await messagesOf(database.db, workspace.channelId)).filter((message) => message.seq > asked);
      const failure = later.find((message) => message.kind === "event");
      if (failure !== undefined) throw new Error(`Pier reported: ${failure.content}`);
      // The turn has ended well once what it was given counts as given.
      const [state] = (await readStatesOf(database.db, workspace.agentId)).filter((row) => row.targetId === workspace.channelId);
      return (state?.lastDeliveredSeq ?? 0) >= asked ? later : undefined;
    },
    `the agent's turn ${turn} to end`,
    TURN_TIMEOUT_MS,
  );

  // Agents answer a channel message in the thread under it; one may still post in the channel itself.
  const thread = await threadMessagesOf(database.db, workspace.channelId, asked);
  const replies = [...after, ...thread].filter((message) => message.sender === workspace.agent.handle && message.kind === "chat");
  for (const reply of replies) console.log(`< @${reply.sender}: ${reply.content}`);
  const used = await usageSoFar(stack);
  console.log(
    `  turn ${turn}: ${used.inputNew - before.inputNew} new input tokens, ${used.cacheRead - before.cacheRead} read from cache, ` +
      `${used.cacheWrite - before.cacheWrite} written to cache, ${used.output - before.output} output`,
  );
  if (!replies.some((reply) => reply.content.toLowerCase().includes(word))) {
    throw new Error(
      replies.length === 0
        ? `The agent's turn ended without a message in ${channel} or the thread under ${channel}:${asked}.`
        : `The agent answered, but not with "${word}".`,
    );
  }
  return used;
}

console.log(
  real
    ? `Pier smoke check with ${runtime}${model === undefined ? "" : ` (${model})`}: your own login, acting without asking, spending tokens.`
    : "Pier smoke check with a scripted agent: no model is called, and the token counts are the script's own.",
);
await buildCli();
const stack = await startStack({ agent: real ? { runtime, model } : scripted });
let failure: unknown;
try {
  console.log(`  server ${stack.server.url}, database ${new URL(stack.databaseUrl).pathname.slice(1)}`);
  await eventually(async () => (stack.daemon.connected ? true : undefined), "the daemon to connect");
  console.log("  daemon connected");

  const first = await exchange(stack, 1, "pong", await usageSoFar(stack));
  const second = await exchange(stack, 2, "ping", first);

  const runs = await runsOf(stack.database.db);
  console.log(`  ${runs.length === 1 ? "1 Run" : `${runs.length} Runs`}: ${runs.map((run) => run.status).join(", ")}`);
  if (real) {
    const read = second.cacheRead - first.cacheRead;
    console.log(
      read > 0
        ? `  Prompt cache: turn 2 read ${read} tokens from it.`
        : "  Prompt cache: turn 2 read nothing from it. The prefix of the session is not being reused.",
    );
  }
} catch (error) {
  failure = error;
} finally {
  await stack.close();
}

if (failure === undefined) {
  console.log("PASS");
} else {
  console.error(`FAIL: ${failure instanceof Error ? failure.message : String(failure)}`);
  process.exit(1);
}
