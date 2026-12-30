/**
 * The tools of a runtime that Pier's sessions do not get, because Pier has its
 * own way to do what they do, or forbids it. Pier's instructions say so in
 * words (runs/systemPrompt.ts); where the runtime can turn a tool off, the
 * daemon turns it off as well, so that the rule does not rest on the words.
 *
 * The list goes to the runtime as OAR's `disallowedTools`, for new and resumed
 * sessions alike. The system prompt says not to use the runtime's timers, not to
 * reach people around Pier, and to ask before publishing anything outside; that
 * wording stays the same for every runtime, list or not.
 *
 * Names are the runtime's own. Claude Code and DeepSeek Harness have lists: Codex
 * can turn off MCP tools alone and refuses every other name, and Antigravity, Pi,
 * Kimi, MiniMax Code and Grok Build cannot turn off any (OAR 0.154.0; Grok's question and feedback tools are off by grokHome.ts). This selects tools and is no sandbox: a shell command can
 * still publish or schedule (`gh`, `curl`, `crontab`), and messages other local Claude Code sessions send into a
 * Pier session still arrive. A tool turned off is missing from the session's tool list; a skill turned off stays
 * in the skill list and is refused when called. Agent, Workflow and the rest stay available.
 *
 * Claude Code ignores a name it does not know, without an error, and a new
 * version may bring new tools. So check the list against a real session's
 * `system/init` tools when it or the runtime changes (docs/DESIGN.md §4.5): start
 * `claude -p --output-format stream-json --verbose` with the daemon's arguments
 * and compare the `tools` of the first `system/init` line with and without
 * `--disallowed-tools`. Last checked with Claude Code 2.1.354: a session there loses
 * each tool named here that it has. One check does not show them all, since sessions of the
 * same version get different tools: that one had no `ArtifactCheck`, `DesignSync`, `SendFeedback`,
 * `PublishPlugin` or `ShareOnboardingGuide`, and the last two first came when 2.1.346 had been in use for over two days.
 */

const CLAUDE_DENIED_TOOLS: readonly string[] = [
  // Timers and triggers: Pier decides when a session runs, and `pier wake` is how an agent comes back.
  "CronCreate",
  "CronDelete",
  "CronList",
  "ScheduleWakeup",
  "RemoteTrigger",
  // The skills that schedule. A denied skill stays in the session's list of skills and is refused when called, with or without arguments.
  "Skill(loop)",
  "Skill(schedule)",
  // Publishing under the machine owner's claude.ai account, or sending the session to the vendor.
  "Artifact",
  "ArtifactComments",
  "ArtifactData",
  "ArtifactCheck",
  "DesignSync",
  "PublishPlugin",
  "SavePlugin",
  "ShareOnboardingGuide",
  "SendFeedback",
  // Reaching a person or another session around Pier: these list and message the owner's other Claude Code
  // sessions on this machine and notify the owner's devices. An agent can no longer continue a sub-agent
  // it started; it starts another.
  "SendMessage",
  "ListAgents",
  "PushNotification",
  // A checkout Pier does not know: the Task's next session looks for its work where `pier task workspace` put it.
  "EnterWorktree",
  "ExitWorktree",
];

/**
 * DeepSeek Harness's tools of the same kinds. Its `acp` profile, which OAR boots, mounts none of them in 0.2.2-rc.5,
 * but the machine owner's own profile patches can, and DSH accepts a name it does not have. Names from DSH's
 * tool catalog (`docs/tool-catalog.md` in `@deepseek-ai/dsh`).
 */
const DSH_DENIED_TOOLS: readonly string[] = [
  // Timers: Pier decides when a session runs, and `pier wake` is how an agent comes back.
  "schedule_create",
  "schedule_edit",
  "schedule_list",
  "schedule_view",
  // A question nobody at the machine will answer: an agent asks in Pier.
  "ask_user_question",
  // A checkout Pier does not know: the Task's next session looks for its work where `pier task workspace` put it.
  "create_worktree",
];

const DENIED_TOOLS: Readonly<Record<string, readonly string[]>> = {
  claude: CLAUDE_DENIED_TOOLS,
  dsh: DSH_DENIED_TOOLS,
};

/** The tools to turn off in a session of this runtime; none for a runtime without a list. */
export const deniedTools = (runtimeId: string): readonly string[] => (Object.hasOwn(DENIED_TOOLS, runtimeId) ? (DENIED_TOOLS[runtimeId] ?? []) : []);
