/** `pier task ...`: Tasks, their status and what they wait for. */

import { readFileSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";

import {
  formatMessage,
  LOCAL_TASK_WORKSPACE_PATH,
  PIER_COMMANDS,
  verbOf,
  type CreateTaskBody,
  type TaskAnswerBody,
  type ReopenTaskBody,
  type ApiErrorResponse,
  type TaskBlockedResponse,
  type TaskDecisionBody,
  type TaskResponse,
  type TasksResponse,
  type TaskWorkspaceRequest,
  type TaskWaitingOption,
  type TaskWorkspaceResponse,
  type UnseenMessagesResponse,
  type PierVerb,
  type UpdateTaskBody,
} from "@pier/shared/protocol";

import { ApiError, UsageError, type Client } from "./api.ts";
import { atMost, conversationTarget } from "./arguments.ts";
import { formatAudience, formatTask, formatTasks, formatTaskWorkspace, withNotWoken } from "./format.ts";

export const TASK_HELP = `Usage: pier task <command> [options]

  create <title...>              Make a Task. Its workroom is the conversation T-<number>
      --home <target>              whoever sees this conversation sees the Task
      --everyone                   everyone sees the Task
                                   (neither: in a Run, whoever sees the conversation its session is in; otherwise everyone)
      --from-msg <target>:<seq>    the message it comes from, such as general:12; its conversation is the Home.
                                   From a direct conversation, --home a public channel or --everyone may
                                   name another Home, so that someone not in it can take the Task
      --brief <file|->             what whoever takes the Task needs to know beyond its title (- is standard input):
                                   said in the workroom together with the Task, so its session starts with it
      --depends-on <T-n>           a Task that must be done first (repeatable)
      --assign <@handle>           who is responsible
      --backlog                    not to be picked up yet
      --label <name=value>         (repeatable)
  list                           Open Tasks, newest first
      --ready                      what you could start now: todo, held up by nothing, nobody else's
      --mine                       yours
      --assignee <@handle>         someone's
      --waiting-on-me              waiting for your answer or approval
      --status <s[,s...]|all>      backlog, todo, in_progress, waiting, done, canceled
      --label <name=value>
      --home <target>              only those whose Home is this channel or direct conversation
  show <T-n>                     One Task, with what it depends on
  claim <T-n>                    Take a Task and start it
  workspace [path]               In a Task's own session: a git worktree for the Task of the repository
                                 at path (default: where you are), on a branch of its own. Change code there
  block <T-n> --reason <text>    Stop and wait for an answer, an approval or something outside Pier; you keep the Task
      --reason <text>              its first line is what the one answering reads first: the one thing you ask,
                                   who then acts, and how to answer, such as
                                   "Please merge PR #81 (<link>); Answer 'merged' once it is in" or
                                   "Shall I merge PR #81 (<link>)? Answer 'merge it' and I will", and with
                                   --on approval "May I delete the old backups (<link>)? Approve and I delete them".
                                   Send the background to the Task first, as a message of its own.
                                   With --on external: what outside Pier you wait for
      --on <answer|approval|external>   what for (default: answer)
      --for <@handle>              who is to answer (default: the owner); can be another agent.
                                   An approval always waits for the owner
      --option <text>              with an answer, repeatable: a ready answer offered to tap, word for word
                                   what you then get; writing another stays open. Such as
                                   --option "A first" --option "B first" --option "Both at once"
      --approve-option <text>      with --on approval: what tapping approve says, such as "Merge now"
      --decline-option <text>      with --on approval: what tapping decline says, such as "Not yet".
                                   Either one goes with the decision as its note
  answer <T-n> <answer...>       When a Task waits for your answer: give it. It is recorded in the workroom,
                                 and the Task goes back to whoever has it. Anything you say there with
                                 pier send is a question back, and the Task keeps waiting
  approve <T-n> [note...]        As a person: approve what a Task waits for. It is recorded, and the Task goes back to work
  decline <T-n> [reason...]      As a person: say no to it. Also recorded; the Task goes back to work, to find another way
  done <T-n> [result...]         Close a Task, with its conclusion. A Task with a worktree is not done while a
                                 pull request of its own is open: merge it first, or close it on GitHub
  reopen <T-n> [what is asked...]
                                 Put a closed Task back to todo and say in its workroom what is asked of it now
                                 (without words: from standard input). Whoever has the Task is woken with it.
                                 An agent reopens its own Tasks and nobody's; a person, any
  update <T-n>                   Change a Task
      --status <status>            todo releases nothing by itself; add --unassign to leave it to nobody
      --waiting-on <answer|approval|external> --note <text>   with --status waiting
      --waiting-for <@handle>      who is to answer; an approval always waits for the owner
      --result <text>              with --status done or canceled
      --title <text>
      --assign <@handle> | --unassign
      --depends-on <T-n> | --no-depends-on <T-n>   (repeatable)
      --label <name=value> | --no-label <name>     (repeatable)

Talk in a Task's workroom like in any conversation: pier read T-42, pier send T-42 "..."`;

interface TaskContext {
  readonly client: Client;
  readonly env: NodeJS.ProcessEnv;
  readonly show: <T>(response: T, asText: (response: T) => string) => void;
}

const EXIT = { done: 0, failed: 1 } as const;
const multiple = { type: "string", multiple: true } as const;

const taskPath = (reference: string | undefined): string => {
  if (reference === undefined || !/^(T-\d+|[0-9a-f-]{36})$/i.test(reference)) {
    throw new UsageError("Name a Task as T-<number>.");
  }
  return `/api/tasks/${reference}`;
};

function labelsFrom(pairs: readonly string[] = []): Record<string, string> {
  return Object.fromEntries(
    pairs.map((pair) => {
      const at = pair.indexOf("=");
      if (at < 1 || at === pair.length - 1) throw new UsageError(`Give a label as name=value, not "${pair}".`);
      return [pair.slice(0, at), pair.slice(at + 1)];
    }),
  );
}

/** `general:12`, `#general:12`, `@keel:3`, `T-4:7`, `D-12:3` or `<conversation id>:9`. */
function messageFrom(text: string): NonNullable<CreateTaskBody["from_message"]> {
  const at = text.lastIndexOf(":");
  const [target, seq] = [text.slice(0, at), Number(text.slice(at + 1))];
  if (at < 1 || !Number.isInteger(seq) || seq < 1) {
    throw new UsageError(`Name the message as <target>:<number>, such as general:12, not "${text}".`);
  }
  return { target: conversationTarget(target), seq };
}

/** Everything on standard input, without the newlines a here-document or `echo` ends with. */
async function standardInput(what: string): Promise<string> {
  if (process.stdin.isTTY) throw new UsageError(`Give ${what} on standard input, such as from a file: < brief.md.`);
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks).toString("utf8").replace(/\n+$/, "");
}

async function briefFrom(path: string): Promise<string> {
  let brief: string;
  if (path === "-") {
    brief = await standardInput("the brief");
  } else {
    try {
      brief = readFileSync(path, "utf8").replace(/\n+$/, "");
    } catch (error) {
      throw new UsageError(`The brief cannot be read from ${path}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  if (brief.trim() === "") throw new UsageError("The brief is empty. Write what whoever takes the Task needs to know, or leave --brief out.");
  return brief;
}

async function create({ client, env, show }: TaskContext, args: string[]): Promise<number> {
  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: {
      home: { type: "string" },
      everyone: { type: "boolean", default: false },
      "from-msg": { type: "string" },
      "depends-on": multiple,
      assign: { type: "string" },
      backlog: { type: "boolean", default: false },
      label: multiple,
      brief: { type: "string" },
    },
  });
  const title = positionals.join(" ").trim();
  if (title === "") throw new UsageError("Give the Task a title.");
  const home = values.home;
  if (values.everyone && home !== undefined) throw new UsageError("Use --home or --everyone, not both.");
  const body: CreateTaskBody = {
    title,
    ...(home === undefined ? {} : { home: conversationTarget(home) }),
    ...(values.everyone ? { home: null } : {}),
    ...(values["from-msg"] === undefined ? {} : { from_message: messageFrom(values["from-msg"]) }),
    ...(values["depends-on"] === undefined ? {} : { depends_on: values["depends-on"] }),
    ...(values.assign === undefined ? {} : { assignee: values.assign }),
    ...(values.backlog ? { backlog: true } : {}),
    ...(values.label === undefined ? {} : { labels: labelsFrom(values.label) }),
    ...(values.brief === undefined ? {} : { brief: await briefFrom(values.brief) }),
  };
  const inherited = env.PIER_PROXY_URL !== undefined && home === undefined && !values.everyone && values["from-msg"] === undefined;
  show(await client.post<TaskResponse>("/api/tasks", body), (response) =>
    withNotWoken(
      [
        `Created ${formatTask(response.task)}`,
        ...(body.brief === undefined ? [] : [`Its brief is the first thing said in its workroom.`]),
        formatAudience("Task", response.task.home, inherited),
      ].join("\n"),
      response,
    ),
  );
  return EXIT.done;
}

async function list({ client, show }: TaskContext, args: string[]): Promise<number> {
  const { values } = parseArgs({
    args,
    options: {
      ready: { type: "boolean", default: false },
      mine: { type: "boolean", default: false },
      assignee: { type: "string" },
      status: { type: "string" },
      label: { type: "string" },
      "waiting-on-me": { type: "boolean", default: false },
      home: { type: "string" },
    },
  });
  if (values.mine && values.assignee !== undefined) throw new UsageError("Use --mine or --assignee, not both.");
  const query = new URLSearchParams();
  if (values.ready) query.set("ready", "true");
  if (values.mine) query.set("assignee", "me");
  if (values.assignee !== undefined) query.set("assignee", values.assignee.replace(/^@/, ""));
  if (values.status !== undefined) query.set("status", values.status);
  if (values.label !== undefined) query.set("label", values.label);
  if (values["waiting-on-me"]) query.set("waiting_for", "me");
  if (values.home !== undefined) query.set("home", conversationTarget(values.home));
  show(await client.get<TasksResponse>(query.size === 0 ? "/api/tasks" : `/api/tasks?${query}`), formatTasks);
  return EXIT.done;
}

async function showOne({ client, show }: TaskContext, args: string[]): Promise<number> {
  const { positionals } = parseArgs({ args, allowPositionals: true });
  atMost(1, positionals, "Name one Task: pier task show T-<n>.");
  show(await client.get<TaskResponse>(taskPath(positionals[0])), ({ task }) => formatTask(task));
  return EXIT.done;
}

/** Changes a Task and shows it. A start that other Tasks hold up is shown with what holds it up. */
async function change(
  { client, show }: TaskContext,
  reference: string | undefined,
  body: UpdateTaskBody,
): Promise<number> {
  try {
    show(await client.patch<TaskResponse>(taskPath(reference), body), (response) => withNotWoken(formatTask(response.task), response));
    return EXIT.done;
  } catch (error) {
    // Not done while its pull requests are open or could not be read: the server's words say which and what to do.
    if (error instanceof ApiError && (error.code === "PR_NOT_MERGED" || error.code === "PR_CHECK_FAILED")) {
      show(error.body as ApiErrorResponse, (refusal) => refusal.error.message);
      return EXIT.failed;
    }
    if (!(error instanceof ApiError) || error.code !== "TASK_BLOCKED") throw error;
    show(error.body as TaskBlockedResponse, (refusal) =>
      [
        `Not started. ${refusal.error.message}`,
        ...refusal.blocked_by.map((task) => `  ${task.ref}  ${task.status}  ${task.title ?? "(a Task you cannot see)"}`),
      ].join("\n"),
    );
    return EXIT.failed;
  }
}

function claim(context: TaskContext, args: string[]): Promise<number> {
  const { positionals } = parseArgs({ args, allowPositionals: true });
  atMost(1, positionals, "Name one Task: pier task claim T-<n>.");
  return change(context, positionals[0], { status: "in_progress" });
}

/** Asks the daemon, not the server: the worktree is made on the machine the session runs on. */
async function workspace({ client, env, show }: TaskContext, args: string[]): Promise<number> {
  const { positionals } = parseArgs({ args, allowPositionals: true });
  if (positionals.length > 1) throw new UsageError("Name one repository: pier task workspace <path>.");
  if (env.PIER_PROXY_URL === undefined) {
    throw new UsageError(
      "pier task workspace works in a Task's own session, which Pier starts for whoever has the Task.\n" +
        "Outside one, make a worktree yourself: git worktree add <path> -b <branch>.",
    );
  }
  const request: TaskWorkspaceRequest = { path: resolve(positionals[0] ?? ".") };
  const response = await client.post<TaskWorkspaceResponse>(LOCAL_TASK_WORKSPACE_PATH, request);
  show(response, (made) => formatTaskWorkspace(made, repositoryGuide(made.workspace.path)));
  return EXIT.done;
}

/** The worktree's AGENTS.md, when it is a file: the runtime started elsewhere, so it is told where the guide is. */
function repositoryGuide(worktree: string): string | undefined {
  const guide = join(worktree, "AGENTS.md");
  try {
    return statSync(guide).isFile() ? guide : undefined;
  } catch {
    return undefined;
  }
}

function block(context: TaskContext, args: string[]): Promise<number> {
  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: {
      reason: { type: "string" },
      on: { type: "string", default: "answer" },
      for: { type: "string" },
      option: { type: "string", multiple: true },
      "approve-option": { type: "string" },
      "decline-option": { type: "string" },
    },
  });
  atMost(1, positionals, 'Name one Task, and say what you ask with --reason: pier task block T-<n> --reason "...".');
  const approving = values["approve-option"];
  const declining = values["decline-option"];
  if (values.on === "approval" && values.option !== undefined) {
    throw new UsageError("An approval is approved or declined: offer those with --approve-option and --decline-option. --option is for an answer.");
  }
  if (values.on !== "approval" && (approving !== undefined || declining !== undefined)) {
    throw new UsageError("--approve-option and --decline-option go with --on approval. To offer answers, use --option.");
  }
  const waitingOptions: TaskWaitingOption[] = [
    ...(values.option ?? []).map((text) => ({ text })),
    ...(approving === undefined ? [] : [{ text: approving, decision: "approved" as const }]),
    ...(declining === undefined ? [] : [{ text: declining, decision: "declined" as const }]),
  ];
  if (values.reason === undefined || values.reason.trim() === "") {
    throw new UsageError(
      values.on === "external"
        ? "Say with --reason what outside Pier you wait for."
        : "Say with --reason what you ask: its first line is what the one answering reads first, so put there the one thing you ask, who then acts, and how to answer. Send the background to the Task as a message of its own.",
    );
  }
  return change(context, positionals[0], {
    status: "waiting",
    waiting_on: values.on as NonNullable<UpdateTaskBody["waiting_on"]>,
    waiting_note: values.reason,
    ...(values.for === undefined ? {} : { waiting_for: values.for }),
    ...(waitingOptions.length === 0 ? {} : { waiting_options: waitingOptions }),
  });
}

async function answer({ client, show }: TaskContext, args: string[]): Promise<number> {
  const { positionals } = parseArgs({ args, allowPositionals: true });
  const text = positionals.slice(1).join(" ").trim();
  if (text === "") throw new UsageError("Give the answer: pier task answer T-<n> \"...\".");
  // The question answered is the one this session has seen: in a Run, the daemon's proxy tells the server what that is.
  const body: TaskAnswerBody = { answer: text };
  const path = `${taskPath(positionals[0])}/answer`;
  try {
    show(await client.post<TaskResponse>(path, body), (response) => withNotWoken(`Answered. ${formatTask(response.task)}`, response));
    return EXIT.done;
  } catch (error) {
    if (!(error instanceof ApiError) || error.code !== "UNSEEN_MESSAGES") throw error;
    show(error.body as UnseenMessagesResponse, (refusal) =>
      [
        `Not answered: ${positionals[0]} asks something you have not seen yet:`,
        "",
        ...refusal.unseen.map((message) => formatMessage(message)),
        "",
        "If your answer still stands, answer again.",
      ].join("\n"),
    );
    return EXIT.failed;
  }
}

/** `approve` or `decline`: what the person says to what a Task waits for, with what they add. */
const decide =
  (verb: "approve" | "decline") =>
  async ({ client, show }: TaskContext, args: string[]): Promise<number> => {
    const { positionals } = parseArgs({ args, allowPositionals: true });
    const note = positionals.slice(1).join(" ").trim();
    const body: TaskDecisionBody = note === "" ? {} : { note };
    const said = verb === "approve" ? "Approved." : "Declined.";
    show(await client.post<TaskResponse>(`${taskPath(positionals[0])}/${verb}`, body), ({ task }) => `${said} ${formatTask(task)}`);
    return EXIT.done;
  };

function done(context: TaskContext, args: string[]): Promise<number> {
  const { positionals } = parseArgs({ args, allowPositionals: true });
  const result = positionals.slice(1).join(" ").trim();
  return change(context, positionals[0], { status: "done", ...(result === "" ? {} : { result }) });
}

async function reopen({ client, show }: TaskContext, args: string[]): Promise<number> {
  const { positionals } = parseArgs({ args, allowPositionals: true });
  const path = taskPath(positionals[0]);
  const words = positionals.slice(1).join(" ").trim();
  const body: ReopenTaskBody = { note: words === "" ? await standardInput("what is asked of the Task now") : words };
  if (body.note.trim() === "") {
    throw new UsageError("Say what is asked of the Task now: pier task reopen <T-n> <what is asked...>. Its session starts from what you say.");
  }
  show(await client.post<TaskResponse>(`${path}/reopen`, body), (response) =>
    withNotWoken(
      [
        `Reopened. ${formatTask(response.task)}`,
        response.task.assignee === null
          ? `Nobody has it. Give it to someone: pier task update ${response.task.ref} --assign <@handle>.`
          : `What you asked is said in its workroom, for @${response.task.assignee}.`,
      ].join("\n"),
      response,
    ),
  );
  return EXIT.done;
}

function update(context: TaskContext, args: string[]): Promise<number> {
  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: {
      status: { type: "string" },
      "waiting-on": { type: "string" },
      note: { type: "string" },
      "waiting-for": { type: "string" },
      result: { type: "string" },
      title: { type: "string" },
      assign: { type: "string" },
      unassign: { type: "boolean", default: false },
      "depends-on": multiple,
      "no-depends-on": multiple,
      label: multiple,
      "no-label": multiple,
    },
  });
  atMost(1, positionals, "Name one Task, and say what to change with options: pier task update T-<n> --status done.");
  if (values.unassign && values.assign !== undefined) throw new UsageError("Use --assign or --unassign, not both.");
  const labels: Record<string, string | null> = {
    ...labelsFrom(values.label),
    ...Object.fromEntries((values["no-label"] ?? []).map((name) => [name, null])),
  };
  const body: UpdateTaskBody = {
    ...(values.status === undefined ? {} : { status: values.status as NonNullable<UpdateTaskBody["status"]> }),
    ...(values["waiting-on"] === undefined
      ? {}
      : { waiting_on: values["waiting-on"] as NonNullable<UpdateTaskBody["waiting_on"]> }),
    ...(values.note === undefined ? {} : { waiting_note: values.note }),
    ...(values["waiting-for"] === undefined ? {} : { waiting_for: values["waiting-for"] }),
    ...(values.result === undefined ? {} : { result: values.result }),
    ...(values.title === undefined ? {} : { title: values.title }),
    ...(values.assign === undefined ? {} : { assignee: values.assign }),
    ...(values.unassign ? { assignee: null } : {}),
    ...(values["depends-on"] === undefined ? {} : { add_dependencies: values["depends-on"] }),
    ...(values["no-depends-on"] === undefined ? {} : { remove_dependencies: values["no-depends-on"] }),
    ...(Object.keys(labels).length === 0 ? {} : { labels }),
  };
  if (Object.keys(body).length === 0) throw new UsageError("Say what to change. `pier task --help` lists the options.");
  return change(context, positionals[0], body);
}

const COMMANDS: Record<PierVerb<"task">, (context: TaskContext, args: string[]) => Promise<number>> = {
  create,
  list,
  show: showOne,
  claim,
  workspace,
  block,
  answer,
  approve: decide("approve"),
  decline: decide("decline"),
  done,
  reopen,
  update,
};

export function taskCommand(context: TaskContext, args: string[]): Promise<number> {
  const [name, ...rest] = args;
  const verb = verbOf("task", name);
  if (verb === undefined) {
    throw new UsageError(
      name === undefined
        ? `Say what to do with Tasks: ${PIER_COMMANDS.task.slice(0, -1).join(", ")} or ${PIER_COMMANDS.task.at(-1)}.`
        : `"${name}" is not a pier task command.`,
    );
  }
  return COMMANDS[verb](context, rest);
}
