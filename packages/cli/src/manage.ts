/**
 * `pier agents` and `pier runners`: what an admin agent asks an owner to approve, for the server to do once approved
 * (docs/DESIGN.md §4.5, item 6), and renaming a machine, which an owner does. Each request is a Task's approval: the Task waits for an owner, whose approval has the
 * server do it, and the outcome is said in the Task, which goes back to work.
 */

import { parseArgs } from "node:util";

import {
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
import { formatTask, withNotWoken } from "./format.ts";

interface ManageContext {
  readonly client: Client;
  readonly show: <T>(response: T, asText: (response: T) => string) => void;
}

const EXIT = { done: 0 } as const;

export const MANAGE_HELP = `  agents create <handle> --runtime <runtime> --task <T-n>
                                 Admin agents: ask an owner to approve making an agent. The Task waits for the
                                 owner, with every value written out; approved, the server makes it and says so in
                                 the Task. Private channels: add it yourself afterwards with pier channels add
      --model <model>              its model (default: the runtime's)
      --effort <effort>            its reasoning effort (default: the runtime's)
      --runner <name>              the machine it works on (may be left out when there is one)
      --channel <channel>          a public channel to put it in; again for more (default: #general)
      --reason <text>              why, added to the request
  agents set @handle --task <T-n>
                                 Admin agents: ask an owner to approve changing an agent's model, effort or machine.
                                 Moving it ends its Runs that are between turns; the request lists them
      --model <model|default>      its model, or default to leave it to the runtime
      --effort <effort|default>    its effort, or default
      --runner <name>              move it to this machine
      --reason <text>              why
  agents archive @handle         Owners: archive an agent. Nothing wakes it any more, nobody can give it a Task, and
                                 lists leave it out; its Runs end and its pier wake returns are called off. Refused
                                 while it has a Task that is not closed, or a Task waits for its answer
  agents unarchive @handle       Owners: unarchive it, with all it had. What was left for it meanwhile may wake it
  runners                        Owners and admin agents: the machines, whether each is online or paused, and its agents
  runners pause <name> --task <T-n>
                                 Admin agents: ask an owner to approve pausing a machine: no Run starts a turn there
                                 until it is resumed, and none ends
      --reason <text>              why
  runners resume <name> --task <T-n>
                                 Admin agents: ask an owner to approve lifting a machine's pause
  runners rename <name> <new-name>
                                 Owners: rename a machine. Its agents, Runs and daemon stay as they are; --runner
                                 takes the new name from now on`;

/** `pier agents create|set`. */
export async function agentsCommand(context: ManageContext, args: string[]): Promise<number> {
  const [word, ...rest] = args;
  const verb = verbOf("agents", word);
  if (verb === undefined) {
    throw new UsageError(
      "pier agents create and pier agents set ask an owner to approve a change; an owner archives and unarchives one with pier agents archive and unarchive (pier --help). pier actors lists the agents.",
    );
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
        reason: { type: "string" },
      },
    });
    const usage = "Name the agent and its runtime, and the Task to ask in: pier agents create <handle> --runtime claude --task T-<n>.";
    const [handle, ...more] = positionals;
    if (handle === undefined || more.length > 0 || values.runtime === undefined) throw new UsageError(usage);
    return ask(context, values.task, values.reason, {
      kind: "create_agent",
      handle: handle.replace(/^@/, ""),
      runtime: values.runtime,
      ...(values.model === undefined ? {} : { model: values.model }),
      ...(values.effort === undefined ? {} : { effort: values.effort }),
      ...(values.runner === undefined ? {} : { runner: values.runner }),
      ...(values.channel === undefined ? {} : { channels: values.channel.map((channel) => channel.replace(/^#/, "")) }),
    });
  }
  if (verb === "set") {
    const { values, positionals } = parseArgs({
      args: rest,
      allowPositionals: true,
      options: { model: { type: "string" }, effort: { type: "string" }, runner: { type: "string" }, task: { type: "string" }, reason: { type: "string" } },
    });
    const usage = "Name the agent, what to change and the Task to ask in: pier agents set @handle [--model m] [--effort e] [--runner name] --task T-<n>.";
    const [handle, ...more] = positionals;
    if (handle === undefined || more.length > 0) throw new UsageError(usage);
    if (values.model === undefined && values.effort === undefined && values.runner === undefined) throw new UsageError(usage);
    return ask(context, values.task, values.reason, {
      kind: "update_agent",
      handle: handle.replace(/^@/, ""),
      ...(values.model === undefined ? {} : { model: orDefault(values.model) }),
      ...(values.effort === undefined ? {} : { effort: orDefault(values.effort) }),
      ...(values.runner === undefined ? {} : { runner: values.runner }),
    });
  }
  return unhandledVerb(verb);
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
  if (word === undefined) {
    context.show(await context.client.get<RunnersResponse>("/api/runners"), formatRunners);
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
    if (verb === "pause") {
      return ask(context, values.task, undefined, { kind: "pause_runner", runner, ...(values.reason === undefined ? {} : { reason: values.reason }) });
    }
    return ask(context, values.task, values.reason, { kind: "resume_runner", runner });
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

/** Has the Task wait for an owner's approval of what the server is to do. */
async function ask(
  { client, show }: ManageContext,
  task: string | undefined,
  reason: string | undefined,
  action: TaskWaitingActionRequest,
): Promise<number> {
  if (task === undefined || !/^T-\d+$/i.test(task)) {
    throw new UsageError("Say in which Task to ask, with --task T-<n>: the Task waits for an owner's approval, and is told what came of it.");
  }
  const body: UpdateTaskBody = {
    status: "waiting",
    waiting_on: "approval",
    waiting_action: action,
    ...(reason === undefined || reason.trim() === "" ? {} : { waiting_note: reason }),
  };
  try {
    show(await client.patch<TaskResponse>(`/api/tasks/${task}`, body), (response) =>
      withNotWoken(`Asked; once an owner approves, the server does it and says so in ${task}.\n${formatTask(response.task)}`, response),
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
  const runtimes = runner.runtimes === null ? "" : `; runtimes ${Object.keys(runner.runtimes).join(", ")}`;
  return `${runner.name}  ${state}; ${agents}${runtimes}`;
}
