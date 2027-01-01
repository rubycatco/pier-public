/**
 * `pier agents` and `pier runners`: what an admin agent asks an owner to approve, for the server to do once approved
 * (docs/DESIGN.md §4.5, item 6), and renaming a machine, which an owner does. Each request is a Task's approval: the Task waits for an owner, whose approval has the
 * server do it, and the outcome is said in the Task, which goes back to work. Making an agent may also be asked in a
 * message (`--in`, T-1027), with no Task: the decision is said under it.
 */


import {
  AGENT_DESCRIPTION_MAX_LENGTH,
  QUOTE_GUTTER,
  type AgentDescriptionResponse,
  type AskOwnerBody,
  type AskOwnerResponse,
  type ArchiveAgentResponse,
  unhandledVerb,
  verbOf,
  type RunnerDto,
  type RunnerResponse,
  type RunnersResponse,
  type TaskResponse,
  type TaskWaitingActionRequest,
  type UpdateRunnerBody,
  type UpdateTaskBody,
} from "@pier/shared/protocol";

import { ApiError, UsageError, type Client } from "./api.ts";
import { parseArgs } from "./arguments.ts";
import { formatTask, withNotWoken } from "./format.ts";
import { formatRunnersUsage, readRunnersUsage } from "./runtimeUsage.ts";
import { textGiven } from "./standardInput.ts";
import { withReplaced } from "./task.ts";

interface ManageContext {
  readonly client: Client;
  readonly show: <T>(response: T, asText: (response: T) => string) => void;
}

const EXIT = { done: 0 } as const;

export const MANAGE_HELP = `  agents create <handle> --runtime <runtime> --in <thread|@owner> | --task <T-n>
                                 Admin agents: ask an owner to approve making an agent. With --in, the request is
                                 a message in a channel's thread ('#general:12') or in your DM with the owner
                                 ('@ada'), with every value written out and buttons to approve or decline it; the
                                 owner's decision is said under it and wakes you there. With --task, the Task waits
                                 for the owner instead and is told. Private channels: add it yourself afterwards
                                 with pier channels add. One request at a time in a conversation or Task: asking
                                 again about the same agent before the owner has decided replaces the request,
                                 which is then never done; asking the same again changes nothing. Ask about another
                                 once this one is decided (that wakes you), or in another thread or Task
      --model <model>              its model (default: the runtime's)
      --effort <effort>            its reasoning effort (default: the runtime's)
      --runner <name>              the machine it works on (may be left out when there is one)
      --channel <channel>          a public channel to put it in; again for more (default: #general)
      --reason <text>              why, added to the request
  agents set @handle --task <T-n>
                                 Admin agents: ask an owner to approve changing an agent's model, effort, machine or
                                 handle. Moving it ends its Runs that are between turns; the request lists them. Its
                                 model, effort, machine and handle change in one request; another agent is another
                                 request, made once this one is decided
      --model <model|default>      its model, or default to leave it to the runtime
      --effort <effort|default>    its effort, or default
      --runner <name>              move it to this machine; Tasks it has begun in a worktree go on where that is
      --handle <new>               rename it: its old handle still names it, and no one else may take it
      --reason <text>              why
  agents describe @handle "<text>"
                                 Set what an agent is for, which pier actors shows under it (at most
                                 ${AGENT_DESCRIPTION_MAX_LENGTH} characters, line breaks allowed). An agent sets its own, an admin agent
                                 another's, the owner any agent's. It takes effect at once, with no approval
      --clear                      clear it instead
  agents archive @handle         Owners: archive an agent. Nothing wakes it any more, nobody can give it a Task, and
                                 lists leave it out; its Runs end and its pier wake returns are called off. Refused
                                 while it has a Task that is not closed, or a Task waits for its answer
  agents unarchive @handle       Owners: unarchive it, with all it had. What was left for it meanwhile may wake it
  runners                        Owners and admin agents: the machines, whether each is online or paused and shares
                                 new Tasks with others, its agents, runtimes and repositories
      --usage                      and each runtime's account: how much of each window is used, when it resets,
                                   credits. Shown as last read, with when; a runtime never read is read now
      --refresh                    with --usage: read each runtime again (it starts the runtime on the machine;
                                   one read within 30 s, or one under way, is given instead)
  runners pause <name> --task <T-n>
                                 Admin agents: ask an owner to approve pausing a machine: no Run starts a turn there
                                 until it is resumed, and none ends. Asked in a Task that waits, it replaces the
                                 request there
      --reason <text>              why
  runners resume <name> --task <T-n>
                                 Admin agents: ask an owner to approve lifting a machine's pause. Asked in a Task
                                 that waits, it replaces the request there
  runners rename <name> <new-name>
                                 Owners: rename a machine. Its agents, Runs and daemon stay as they are; --runner
                                 takes the new name from now on`;

/** `pier agents create|set|describe|archive|unarchive`. */
export async function agentsCommand(context: ManageContext, args: string[]): Promise<number> {
  const [word, ...rest] = args;
  const verb = verbOf("agents", word);
  if (verb === undefined) {
    throw new UsageError(
      "pier agents create and pier agents set ask an owner to approve a change; pier agents describe sets what an agent is for; an owner archives and unarchives one with pier agents archive and unarchive (pier --help). pier actors lists the agents.",
    );
  }
  if (verb === "describe") {
    const { values, positionals } = parseArgs({ args: rest, allowPositionals: true, options: { clear: { type: "boolean" } } });
    const [handle, words, ...more] = positionals;
    const text = await textGiven(words, "what the agent is for");
    const usage = 'Name the agent and what it is for: pier agents describe @handle "<text>", or --clear to clear it.';
    if (handle === undefined || more.length > 0) throw new UsageError(usage);
    // Blank text is refused, not taken as clearing: a "$(cat file)" that read nothing would otherwise wipe it.
    if (values.clear === true ? text !== undefined : text === undefined || text.trim() === "") throw new UsageError(usage);
    const bare = handle.replace(/^@/, "");
    const body = { description: values.clear === true ? null : (text ?? null) };
    context.show(await context.client.put<AgentDescriptionResponse>(`/api/agents/${encodeURIComponent(bare)}/description`, body), formatAgentDescription);
    return EXIT.done;
  }
  if (verb === "archive" || verb === "unarchive") {
    const { positionals } = parseArgs({ args: rest, allowPositionals: true, options: {} });
    const [handle, ...more] = positionals;
    if (handle === undefined || more.length > 0) throw new UsageError(`Name the agent: pier agents ${verb} @handle.`);
    const bare = handle.replace(/^@/, "");
    context.show(await context.client.post<ArchiveAgentResponse>(`/api/agents/${encodeURIComponent(bare)}/${verb}`, {}), formatArchiveAgent);
    return EXIT.done;
  }
  if (verb === "create") {
    const { values, positionals } = parseArgs({
      args: rest,
      allowPositionals: true,
      options: {
        runtime: { type: "string" },
        model: { type: "string" },
        effort: { type: "string" },
        runner: { type: "string" },
        channel: { type: "string", multiple: true },
        task: { type: "string" },
        in: { type: "string" },
        reason: { type: "string" },
      },
    });
    const usage =
      "Name the agent and its runtime, and where to ask: pier agents create <handle> --runtime claude --in '#general:12' (a channel's thread, or @owner), or --task T-<n>.";
    const [handle, ...more] = positionals;
    if (handle === undefined || more.length > 0 || values.runtime === undefined) throw new UsageError(usage);
    if (values.in !== undefined && values.task !== undefined) throw new UsageError("Ask in one place: --in a thread or your DM with the owner, or --task a Task, not both.");
    const action = {
      kind: "create_agent" as const,
      handle: handle.replace(/^@/, ""),
      runtime: values.runtime,
      ...(values.model === undefined ? {} : { model: values.model }),
      ...(values.effort === undefined ? {} : { effort: values.effort }),
      ...(values.runner === undefined ? {} : { runner: values.runner }),
      ...(values.channel === undefined ? {} : { channels: values.channel.map((channel) => channel.replace(/^#/, "")) }),
    };
    const reason = await textGiven(values.reason, "the reason");
    return values.in === undefined ? ask(context, values.task, reason, action) : askInMessage(context, values.in, reason, action);
  }
  if (verb === "set") {
    const { values, positionals } = parseArgs({
      args: rest,
      allowPositionals: true,
      options: { model: { type: "string" }, effort: { type: "string" }, runner: { type: "string" }, handle: { type: "string" }, task: { type: "string" }, reason: { type: "string" } },
    });
    const usage = "Name the agent, what to change and the Task to ask in: pier agents set @handle [--model m] [--effort e] [--runner name] [--handle new] --task T-<n>.";
    const [handle, ...more] = positionals;
    if (handle === undefined || more.length > 0) throw new UsageError(usage);
    if (values.model === undefined && values.effort === undefined && values.runner === undefined && values.handle === undefined) throw new UsageError(usage);
    return ask(context, values.task, await textGiven(values.reason, "the reason"), {
      kind: "update_agent",
      handle: handle.replace(/^@/, ""),
      ...(values.model === undefined ? {} : { model: orDefault(values.model) }),
      ...(values.effort === undefined ? {} : { effort: orDefault(values.effort) }),
      ...(values.runner === undefined ? {} : { runner: values.runner }),
      ...(values.handle === undefined ? {} : { new_handle: values.handle.replace(/^@/, "") }),
    });
  }
  return unhandledVerb(verb);
}

/** What `pier agents describe` says it did: the description as saved. */
export function formatAgentDescription({ agent }: AgentDescriptionResponse): string {
  if (agent.description === null) return `@${agent.handle} has no description now.`;
  // Set off as pier actors sets it off: it is someone's text.
  return [`@${agent.handle} is described as:`, ...agent.description.split("\n").map((line) => QUOTE_GUTTER + line)].join("\n");
}

/** What `pier agents archive` and `unarchive` say they did. */
export function formatArchiveAgent({ agent, ended_runs, canceled_wakes }: ArchiveAgentResponse): string {
  if (agent.archived_at === null) {
    return `@${agent.handle} is not archived: it is woken, listed and given Tasks as before. What was left for it while archived may wake it now.`;
  }
  const ended = [
    ...(ended_runs === 0 ? [] : [`${ended_runs} Run${ended_runs === 1 ? "" : "s"} ended`]),
    ...(canceled_wakes === 0 ? [] : [`${canceled_wakes} return${canceled_wakes === 1 ? "" : "s"} it set called off`]),
  ];
  return `@${agent.handle} is archived since ${agent.archived_at}: nothing wakes it, and nobody can give it a Task.${ended.length === 0 ? "" : ` ${ended.join("; ")}.`} Unarchive it with pier agents unarchive @${agent.handle}.`;
}

/** `default` leaves it to the runtime. */
const orDefault = (value: string): string | null => (value === "default" ? null : value);

/** `pier runners [pause|resume|rename]`. */
export async function runnersCommand(context: ManageContext, args: string[]): Promise<number> {
  const [word, ...rest] = args;
  if (word === undefined || word.startsWith("-")) {
    const { values } = parseArgs({ args, allowPositionals: false, options: { usage: { type: "boolean" }, refresh: { type: "boolean" } } });
    if (values.refresh === true && values.usage !== true) throw new UsageError("--refresh reads the runtimes again: pier runners --usage --refresh.");
    const listed = await context.client.get<RunnersResponse>("/api/runners");
    if (values.usage === true) {
      context.show(await readRunnersUsage(context.client, listed, values.refresh === true), (response) => formatRunnersUsage(response, formatRunner));
    } else {
      context.show(listed, formatRunners);
    }
    return EXIT.done;
  }
  const verb = verbOf("runners", word);
  if (verb === undefined) {
    throw new UsageError(
      "pier runners lists the machines; pier runners pause and resume ask an owner to approve one; pier runners rename renames one (pier --help).",
    );
  }
  if (verb === "pause" || verb === "resume") {
    const { values, positionals } = parseArgs({
      args: rest,
      allowPositionals: true,
      options: { task: { type: "string" }, reason: { type: "string" } },
    });
    const [runner, ...more] = positionals;
    if (runner === undefined || more.length > 0) throw new UsageError(`Name the machine and the Task to ask in: pier runners ${verb} <name> --task T-<n>.`);
    const reason = await textGiven(values.reason, "the reason");
    if (verb === "pause") {
      return ask(context, values.task, undefined, { kind: "pause_runner", runner, ...(reason === undefined ? {} : { reason }) });
    }
    return ask(context, values.task, reason, { kind: "resume_runner", runner });
  }
  if (verb === "rename") {
    const { positionals } = parseArgs({ args: rest, allowPositionals: true, options: {} });
    const [name, newName, ...more] = positionals;
    if (name === undefined || newName === undefined || more.length > 0) {
      throw new UsageError("Name the machine and its new name: pier runners rename <name> <new-name>.");
    }
    // By id, as the Manage page does: the name is only how a person finds it.
    const { runners } = await context.client.get<RunnersResponse>("/api/runners");
    const runner = runners.find((each) => each.name === name);
    if (runner === undefined) {
      throw new UsageError(`There is no machine named ${name}. Machines: ${runners.map((each) => each.name).join(", ") || "none"}.`);
    }
    const body: UpdateRunnerBody = { name: newName };
    context.show(await context.client.patch<RunnerResponse>(`/api/runners/${runner.id}`, body), (response) =>
      `Renamed ${runner.name} to ${response.runner.name}.\n${formatRunner(response.runner)}`,
    );
    return EXIT.done;
  }
  return unhandledVerb(verb);
}

/** Asks the owner in a message, in a channel's thread or the DM with them (T-1027): no Task. */
async function askInMessage({ client, show }: ManageContext, target: string, reason: string | undefined, action: AskOwnerBody["action"]): Promise<number> {
  const body: AskOwnerBody = { action, ...(reason === undefined || reason.trim() === "" ? {} : { reason }) };
  try {
    show(await client.post<AskOwnerResponse>(`/api/conversations/${encodeURIComponent(target)}/requests`, body), ({ message, replayed }) =>
      replayed
        ? `You asked this already (message ${message.conv_seq} in ${target}) and it still waits for the owner: nothing new was sent.`
        : `Asked in ${target} (message ${message.conv_seq} there). Once the owner decides, the decision is said under it and wakes you there; approved, the server does it.\n` +
          "You have one request at a time there: asking again about the same agent before the decision replaces it. Ask about another once this one is decided, or in another thread.",
    );
  } catch (error) {
    // A server from before these requests has no such route; any other 404 (a runner that does not exist) is passed on.
    if (error instanceof ApiError && error.status === 404 && error.code === "NOT_FOUND" && error.message.startsWith("No route for ")) {
      throw new ApiError(error.status, { error: { code: error.code, message: "The server is older than this command and cannot ask in a message yet: ask in a Task with --task T-n." } });
    }
    throw error;
  }
  return EXIT.done;
}

/** Has the Task wait for an owner's approval of what the server is to do. */
async function ask(
  { client, show }: ManageContext,
  task: string | undefined,
  reason: string | undefined,
  action: TaskWaitingActionRequest,
): Promise<number> {
  if (task === undefined || !/^T-\d+$/i.test(task)) {
    throw new UsageError(
      action.kind === "create_agent"
        ? "Say where to ask: --in a channel's thread ('#general:12') or your DM with the owner ('@ada'), or --task T-<n>."
        : "Say in which Task to ask, with --task T-<n>: the Task waits for an owner's approval, and is told what came of it.",
    );
  }
  const body: UpdateTaskBody = {
    status: "waiting",
    waiting_on: "approval",
    waiting_action: action,
    ...(reason === undefined || reason.trim() === "" ? {} : { waiting_note: reason }),
  };
  try {
    show(await client.patch<TaskResponse>(`/api/tasks/${task}`, body), (response) =>
      withNotWoken(
        `Asked; once an owner approves, the server does it and says so in ${task}.\n` +
          `Asking the owner anything else in ${task} before they have decided replaces this request, which is then never done, unless you ask it with pier task block ${task} --also. ` +
          `Ask for the next change once this one is decided (that wakes you), or in another Task.\n${withReplaced(formatTask(response.task), response)}`,
        response,
      ),
    );
  } catch (error) {
    // A server from before these requests refuses the field it does not know; one that knows it may refuse a value in it.
    if (error instanceof ApiError && error.code === "INVALID_REQUEST" && error.message.includes('Unrecognized key: "waiting_action"')) {
      throw new ApiError(error.status, {
        error: { code: error.code, message: "The server is older than this command and cannot do this yet: ask an owner to do it on the Manage page." },
      });
    }
    throw error;
  }
  return EXIT.done;
}

function formatRunners({ runners }: RunnersResponse): string {
  if (runners.length === 0) return "No machines yet.";
  return runners.map(formatRunner).join("\n");
}

function formatRunner(runner: RunnerDto): string {
  const state = runner.pause !== null ? `paused by ${runner.pause.by} since ${runner.pause.since}${runner.pause.reason === "" ? "" : `: ${runner.pause.reason}`}` : runner.online ? "online" : "offline";
  const agents = runner.agents.length === 0 ? "no agents" : runner.agents.map((handle) => `@${handle}`).join(", ");
  const names = new Set([...Object.keys(runner.runtimes ?? {}), ...(runner.disabled_runtimes ?? [])]);
  const runtimes = names.size === 0 ? "" : `; runtimes ${[...names].map((name) => runner.disabled_runtimes?.includes(name) ? `${name} (off)` : name).join(", ")}`;
  const repositories = (runner.repositories ?? []).length === 0 ? "" : `; repositories ${runner.repositories?.join(", ")}`;
  return `${runner.name}  ${state}${runner.open === true ? ", shares new Tasks" : ""}; ${agents}${runtimes}${repositories}`;
}
