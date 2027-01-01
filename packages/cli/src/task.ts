/** `pier task ...`: Tasks, their status and what they wait for. */

import { readFileSync, statSync } from "node:fs";
import { join, resolve } from "node:path";

import {
  briefFromPassage,
  DOC_REF_PATTERN,
  docPassageSource,
  formatMessage,
  LOCAL_TASK_WORKSPACE_PATH,
  PIER_COMMANDS,
  verbOf,
  OUTCOME_LABEL,
  type CreateTaskBody,
  type DocContentResponse,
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
import { atMost, conversationTarget, parseArgs } from "./arguments.ts";
import { formatAudience, formatTask, formatTasks, formatTaskWorkspace, withNotWoken } from "./format.ts";
import { taskReviewCommand } from "./panels.ts";
import { unreadComments } from "./doc.ts";
import { standardInput, textGiven } from "./standardInput.ts";
import { waitingOfferOf, type OfferToken } from "./taskQuestions.ts";

export const TASK_HELP = `Usage: pier task <command> [options]

  create <title...>              Make a Task. Its workroom is the conversation T-<number>
      --home <target>              whoever sees this conversation sees the Task
      --everyone                   everyone sees the Task
                                   (neither: in a Run, whoever sees the conversation its session is in; otherwise everyone)
      --from-msg <target>:<seq>    the message it comes from, such as general:12; its conversation is the Home.
                                   From a direct conversation, --home a public channel or --everyone may
                                   name another Home, so that someone not in it can take the Task
      --from-doc <D-n>             the Doc it comes from: its Home is the Doc's (another only when everyone sees
                                   the Doc), it gets outcome=D-n, and its brief starts with where it comes from.
                                   Not with --from-msg
      --quote <text>               with --from-doc: text that occurs once in the Doc, on one line outside code.
                                   The brief quotes it, and " (T-n)" is appended to its line in the Doc, which
                                   must be working. When that cannot be done, no Task is made
      --brief <file|->             what whoever takes the Task needs to know beyond its title (- is standard input):
                                   said in the workroom together with the Task, so its session starts with it.
                                   That session has none of your conversation: write out the question and what is
                                   known, never "as above". A link to an attachment lets nobody in: it opens only
                                   for whoever sees the conversation it was posted in. Attach it again in the Task's
                                   Home first, if everyone there may see it (pier manual tasks)
      --depends-on <T-n>           a Task whose result this one needs (repeatable), not a queue: Tasks run at once
      --assign <@handle>           who is responsible
      --backlog                    not to be picked up yet, as when a decision is still to come. A Task that only
                                   waits for others (--depends-on) goes in todo: it waits there by itself
      --model <full name>          the model it is written with, in place of its assignee's own, such as
                                   codex-gpt-6.3-astra-xhigh. Refused, with the names there are, when the computer
                                   it is worked on does not offer it (pier manual tasks)
      --label <name=value>         (repeatable)
      --no-label <name>            leave this label out (repeatable). Made in the session of a Task labelled
                                   outcome=D-n, the Task gets that label too, unless you give --label outcome=...
                                   or --no-label outcome (as for a fix that is not part of that work). Not when
                                   that would show the label in a Home that does not see the Task it comes from
  list                           Open Tasks, newest first
      --ready                      what you could start now: todo, held up by nothing, nobody else's
      --mine                       yours
      --assignee <@handle>         someone's
      --waiting-on-me              waiting for your answer or approval
      --status <s[,s...]|all>      backlog, todo, in_progress, waiting, done, canceled
      --label <name=value>
      --home <target>              only those whose Home is this channel or direct conversation
      --limit <n>                  at most this many (default 100)
  show <T-n>                     One Task, with what it depends on
  claim <T-n>                    Take a Task and start it
  workspace [path]               In a Task's own session: a git worktree for the Task of the repository
                                 at path (default: where you are), on a branch of its own. Change code there
  review <T-n>                   Run an isolated headless review of the Task's plan or committed code with a
                                 heterogeneous model (never replaces human approval or a named H1 reviewer).
                                 Posts one advisory event card in T-n and carries forward unresolved findings
      --plan <T-n:seq|D-m>         review a pinned plan message in T-n or the current immutable version of Doc D-m
      --repo <name|path>           when T-n has multiple git workspaces, choose which repository to review
      --commit <sha>               review a specific commit in T-n's workspace instead of clean HEAD
      --pr <number>                review the current head and target base branch of PR #<number>
      --wait                       wait for the review card instead of returning right after dispatch
  block <T-n> --reason <text>    Stop and wait for an answer, an approval or something outside Pier; you keep the Task.
                                 A Task may ask several people and agents at once, and an answer to one leaves the
                                 others. Asking the same one again replaces what you asked them before, and an answer
                                 to that is refused: to have both open, add --also. T-<n>:<number> replaces the
                                 question with that number. Questions to be answered together go in one card (--question)
      --reason <text>              its first line is what the one answering reads first: the one thing you ask,
                                   who then acts, and how to answer, such as
                                   "Which layout for the list (T-9:5)? Pick one and I build it", and with
                                   --on approval "May I merge PR #81 (<link>)? Approve and I merge it".
                                   An approval is shown as you wrote it, Markdown marks included: plain lines.
                                   A question that offers "merged" as an answer is refused: ask for that approval,
                                   and Pier wakes you too if they merge it themselves.
                                   Send the background to the Task first, as a message of its own, and cite it
                                   by the number its receipt gives (Sent as T-n:5.). Without a receipt do not
                                   guess one: a claim and other events take numbers too.
                                   With --on external: what outside Pier you wait for
      --on <answer|approval|external>   what for (default: answer)
      --for <@handle>              who is to answer (default: the one it asks already, else the owner; to be named
                                   when it asks several); can be another agent. An approval always waits for the owner
      --also                       ask this beside what you already ask the same one, such as the approval of a
                                   second pull request while the first still waits for theirs
      --option <text>              with an answer, repeatable: a ready answer offered to tap, word for word
                                   what you then get; writing another stays open. Such as
                                   --option "A first" --option "B first" --option "Both at once".
                                   A person picking among answers gets them as buttons: a reason that lists
                                   them ("回 A、B 或 C", "Reply 'now' or 'later'") with no --option or
                                   --question is refused
      --detail <text>              After --question, show Markdown to review before choosing, such as a draft,
                                   screenshot, diagram or table. After --option, explain the choice in one line.
      --question <text>            with an answer, repeatable (up to 4): ask several questions in one card,
                                   each followed by its 2-6 --option; they are answered together, and the
                                   answer comes back as one numbered line per question. --reason stays the headline
      --multi                      after a --question: any number of its options may be chosen. Such as
                                   --question "Keep the old flag?" --option "Yes" --option "No"
                                   --question "Which docs change?" --multi --option "README" --option "manual"
      --approve-option <text>      with --on approval: what tapping approve says, such as "Merge now"
      --decline-option <text>      with --on approval: what tapping decline says, such as "Not yet".
                                   Either one goes with the decision as its note
  answer <T-n> <answer...>       When a Task waits for your answer: give it. It is recorded in the workroom,
                                 and the Task goes back to whoever has it. Anything you say there with
                                 pier send is a question back, and the Task keeps waiting.
                                 T-<n>:<number> answers the question with that number, when the Task asks several;
                                 approve and decline take it too
  approve <T-n> [note...]        As the owner: approve what a Task waits for. It is recorded, and the Task goes back to work.
                                 What an admin agent asked the server to do is approved on the Task's page, which shows it
  decline <T-n> [reason...]      As the owner: say no to it. Also recorded; the Task goes back to work, to find another way
  done <T-n> [result...]         Close a Task, with its conclusion. Cite a message of its workroom by the number
                                 its receipt gave (Sent as T-n:5.), never by a guessed one. A Task with a worktree
                                 is not done while a pull request of its own is open: merge it first, or close it
                                 on GitHub
  reopen <T-n> [what is asked...]
                                 Put a closed Task back to todo and say in its workroom what is asked of it now
                                 (without words: from standard input). Whoever has the Task is woken with it.
                                 An agent reopens its own Tasks and nobody's; a person, any
  update <T-n>                   Change a Task
      --status <status>            todo releases nothing by itself; add --unassign to leave it to nobody
      --result <text>              with --status done or canceled
      --title <text>
      --assign <@handle> | --unassign
      --depends-on <T-n> | --no-depends-on <T-n>   (repeatable): a result it needs, not a queue
      --model <full name>|default  whoever has it, or the owner: another model goes on with it once the turn at work
                                   ends, in the same worktree. default: its assignee's own again
      --label <name=value> | --no-label <name>     (repeatable)

Talk in a Task's workroom like in any conversation: pier read T-42, pier send T-42 "..."`;

interface TaskContext {
  readonly client: Client;
  readonly env: NodeJS.ProcessEnv;
  readonly show: <T>(response: T, asText: (response: T) => string) => void;
}

const EXIT = { done: 0, failed: 1 } as const;
const multiple = { type: "string", multiple: true } as const;

/** Whom to give the Task to: `--assignee`, as `pier task list` names it, is taken for `--assign` (T-1498). */
const assigning = { assign: { type: "string" }, assignee: { type: "string" } } as const;

const taskPath = (reference: string | undefined): string => {
  if (reference === undefined || !/^(T-\d+|[0-9a-f-]{36})$/i.test(reference)) {
    throw new UsageError("Name a Task as T-<number>.");
  }
  return `/api/tasks/${reference}`;
};

/**
 * What an answer or a decision is for: the Task, and with `T-42:12` which of the things it asks, by the number of the
 * event that asks it. The server is told which by that event's id, so one no longer asked is refused, whatever replaced it.
 */
async function askNamed(client: Client, reference: string | undefined): Promise<{
  readonly path: string;
  readonly named: { readonly waiting_event_id?: string };
  /** Approving it has the server do something: only a page that shows the values may name such a request. */
  readonly does: boolean;
}> {
  const [, ref, seq] = /^(T-\d+):(\d+)$/i.exec(reference ?? "") ?? [];
  if (ref === undefined) return { path: taskPath(reference), named: {}, does: false };
  const path = taskPath(ref);
  const { task } = await client.get<TaskResponse>(path);
  const ask = (task.asks ?? []).find((each) => each.waiting_seq === Number(seq));
  if (ask?.waiting_event_id == null) {
    const asks = (task.asks ?? []).flatMap((each) => (each.waiting_seq === null ? [] : [`${task.ref}:${each.waiting_seq}`]));
    throw new UsageError(`${task.ref} does not ask [${seq}] now${asks.length === 0 ? "" : `. It asks ${asks.join(", ")}`}: read it with pier task show ${task.ref}.`);
  }
  return { path, named: { waiting_event_id: ask.waiting_event_id }, does: ask.waiting_action != null };
}

function labelsFrom(pairs: readonly string[] = []): Record<string, string> {
  return Object.fromEntries(
    pairs.map((pair) => {
      const at = pair.indexOf("=");
      if (at < 1 || at === pair.length - 1) throw new UsageError(`Give a label as name=value, not "${pair}".`);
      return [pair.slice(0, at), pair.slice(at + 1)];
    }),
  );
}

/** What `--label` and `--no-label` say, null for a label left out; the same label in both is refused. */
function labelsGiven(set: readonly string[] = [], unset: readonly string[] = []): Record<string, string | null> {
  const labels: Record<string, string | null> = labelsFrom(set);
  for (const name of unset) {
    if (Object.hasOwn(labels, name)) throw new UsageError(`Give ${name} with --label or --no-label, not both.`);
    labels[name] = null;
  }
  return labels;
}

/** The server gave the Task an `outcome` it was not asked for: it comes from the Task of this session. */
function inheritedOutcome(body: CreateTaskBody, response: TaskResponse): string[] {
  const value = response.task.labels[OUTCOME_LABEL];
  if (value === undefined || (body.labels !== undefined && Object.hasOwn(body.labels, OUTCOME_LABEL))) return [];
  return [
    `${OUTCOME_LABEL}=${value} comes from the Task this session works on. If ${response.task.ref} is not part of that work: pier task update ${response.task.ref} --no-label ${OUTCOME_LABEL}`,
  ];
}

/** In the backlog, a Task is not picked up when what it depends on is done: one that waits for nothing else belongs in todo. */
function backlogWithDependencies(body: CreateTaskBody, { task }: TaskResponse): string[] {
  if (body.backlog !== true || task.depends_on.length === 0) return [];
  const needed = task.depends_on.map((other) => other.ref).join(", ");
  const areDone = task.depends_on.length === 1 ? "is done" : "are done";
  return [
    `${task.ref} is in the backlog, so it is not picked up when ${needed} ${areDone}. If that is all it waits for: pier task update ${task.ref} --status todo. There it waits by itself, and its assignee is woken once ${needed} ${areDone}.`,
  ];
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

/** What `--from-doc` and `--quote` ask for. */
function docFrom(doc: string | undefined, quote: string | undefined, message: string | undefined): CreateTaskBody["from_doc"] {
  if (doc === undefined) {
    if (quote !== undefined) throw new UsageError("--quote goes with --from-doc: name the Doc the text is in.");
    return undefined;
  }
  if (message !== undefined) throw new UsageError("A Task comes from a message or a Doc: use --from-msg or --from-doc, not both.");
  if (!DOC_REF_PATTERN.test(doc)) throw new UsageError(`Name the Doc as D-<number>, such as D-12, not "${doc}".`);
  if (quote !== undefined && quote.trim() === "") throw new UsageError("The quote is empty. Give text of the line, or leave --quote out.");
  return { doc: doc.toUpperCase(), ...(quote === undefined ? {} : { quote }) };
}

/** The Doc's latest text, to quote where the Task comes from. */
async function docText(client: Client, ref: string): Promise<string> {
  return (await client.get<DocContentResponse>(`/api/docs/${ref}`)).content;
}

/** What the receipt says of the Doc a Task was made from: the outcome it got from it, and the version its number went into. */
function fromDocLines(body: CreateTaskBody, response: TaskResponse): string[] {
  const doc = body.from_doc?.doc;
  if (doc === undefined) return [];
  const named = body.labels !== undefined && Object.hasOwn(body.labels, OUTCOME_LABEL);
  return [
    ...(!named && response.task.labels[OUTCOME_LABEL] === doc ? [`${OUTCOME_LABEL}=${doc} comes from ${doc}.`] : []),
    ...(response.appended_to === undefined
      ? []
      : [`${response.task.ref} was appended to the quoted line of ${response.appended_to.doc}, now version ${response.appended_to.version}.`]),
  ];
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
      "from-doc": { type: "string" },
      quote: { type: "string" },
      "depends-on": multiple,
      ...assigning,
      backlog: { type: "boolean", default: false },
      model: { type: "string" },
      label: multiple,
      "no-label": multiple,
      brief: { type: "string" },
    },
  });
  const title = positionals.join(" ").trim();
  if (title === "") throw new UsageError("Give the Task a title.");
  const home = values.home;
  const assignee = values.assign ?? values.assignee;
  if (values.everyone && home !== undefined) throw new UsageError("Use --home or --everyone, not both.");
  const fromDoc = docFrom(values["from-doc"], values.quote, values["from-msg"]);
  const brief = values.brief === undefined ? undefined : await briefFrom(values.brief);
  const body: CreateTaskBody = {
    title,
    ...(home === undefined ? {} : { home: conversationTarget(home) }),
    ...(values.everyone ? { home: null } : {}),
    ...(values["from-msg"] === undefined ? {} : { from_message: messageFrom(values["from-msg"]) }),
    ...(fromDoc === undefined ? {} : { from_doc: fromDoc }),
    ...(values["depends-on"] === undefined ? {} : { depends_on: values["depends-on"] }),
    ...(assignee === undefined ? {} : { assignee }),
    ...(values.backlog ? { backlog: true } : {}),
    ...(values.model === undefined ? {} : { model: values.model }),
    ...(values.label === undefined && values["no-label"] === undefined ? {} : { labels: labelsGiven(values.label, values["no-label"]) }),
    ...(fromDoc === undefined
      ? brief === undefined
        ? {}
        : { brief }
      : { brief: briefFromPassage(docPassageSource(fromDoc.doc, await docText(client, fromDoc.doc), fromDoc.quote), brief) }),
  };
  const inherited = env.PIER_PROXY_URL !== undefined && home === undefined && !values.everyone && values["from-msg"] === undefined && fromDoc === undefined;
  let made: TaskResponse;
  try {
    made = await client.post<TaskResponse>("/api/tasks", body);
  } catch (error) {
    // The Task's number would change a line with comments on it (--quote): as `pier doc edit`, show them.
    if (error instanceof ApiError && error.code === "UNREAD_COMMENTS") return unreadComments({ client, show }, fromDoc?.doc, error);
    throw error;
  }
  show(made, (response) =>
    withNotWoken(
      [
        `Created ${formatTask(response.task)}`,
        ...(body.brief === undefined ? [] : [`Its brief is the first thing said in its workroom.`]),
        formatAudience("Task", response.task.home, inherited),
        ...(fromDoc === undefined ? inheritedOutcome(body, response) : fromDocLines(body, response)),
        ...backlogWithDependencies(body, response),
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
      limit: { type: "string" },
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
  if (values.limit !== undefined) query.set("limit", values.limit);
  show(await client.get<TasksResponse>(query.size === 0 ? "/api/tasks" : `/api/tasks?${query}`), formatTasks);
  return EXIT.done;
}

async function showOne({ client, show }: TaskContext, args: string[]): Promise<number> {
  const { positionals } = parseArgs({ args, allowPositionals: true });
  atMost(1, positionals, "Name one Task: pier task show T-<n>.");
  show(await client.get<TaskResponse>(taskPath(positionals[0])), ({ task }) => formatTask(task));
  return EXIT.done;
}

/** What was asked took the place of an open question: said, since an answer to that one is refused from now on. */
export const withReplaced = (receipt: string, { task, replaced_seq: seq }: TaskResponse): string =>
  seq === undefined ? receipt : `${receipt}\nThis took the place of [${seq}], which ${task.ref} asks no more. To have both open, ask [${seq}] again with pier task block ${task.ref} --also.`;

/** Changes a Task and shows it. A start that other Tasks hold up is shown with what holds it up. */
async function change(
  { client, show }: TaskContext,
  path: string,
  body: UpdateTaskBody,
): Promise<number> {
  try {
    show(await client.patch<TaskResponse>(path, body), (response) => withNotWoken(withReplaced(formatTask(response.task), response), response));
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
  return change(context, taskPath(positionals[0]), { status: "in_progress" });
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

async function block(context: TaskContext, args: string[]): Promise<number> {
  const { values, positionals, tokens } = parseArgs({
    args,
    allowPositionals: true,
    tokens: true,
    options: {
      reason: { type: "string" },
      on: { type: "string", default: "answer" },
      for: { type: "string" },
      also: { type: "boolean", default: false },
      option: { type: "string", multiple: true },
      question: { type: "string", multiple: true },
      multi: { type: "boolean", multiple: true },
      detail: { type: "string", multiple: true },
      "approve-option": { type: "string" },
      "decline-option": { type: "string" },
    },
  });
  atMost(1, positionals, 'Name one Task, and say what you ask with --reason: pier task block T-<n> --reason "...".');
  const approving = values["approve-option"];
  const declining = values["decline-option"];
  if (values.on === "approval" && (values.option !== undefined || values.question !== undefined)) {
    throw new UsageError("An approval is approved or declined: offer those with --approve-option and --decline-option. --option and --question are for an answer.");
  }
  if (values.on === "external" && (values.option !== undefined || values.question !== undefined)) {
    throw new UsageError("Nobody in Pier answers something outside it: --option and --question go with --on answer.");
  }
  if (values.on !== "approval" && (approving !== undefined || declining !== undefined)) {
    throw new UsageError("--approve-option and --decline-option go with --on approval. To offer answers, use --option.");
  }
  const reason = await textGiven(values.reason, "the reason");
  const offered: OfferToken[] = [];
  for (const token of tokens) {
    offered.push(token.kind === "option" && token.name === "detail" ? { ...token, value: await textGiven(token.value, "the detail") } : token);
  }
  const offer = waitingOfferOf(offered);
  const waitingOptions: TaskWaitingOption[] = [
    ...offer.options,
    ...(approving === undefined ? [] : [{ text: approving, decision: "approved" as const }]),
    ...(declining === undefined ? [] : [{ text: declining, decision: "declined" as const }]),
  ];
  if (reason === undefined || reason.trim() === "") {
    throw new UsageError(
      values.on === "external"
        ? "Say with --reason what outside Pier you wait for."
        : "Say with --reason what you ask: its first line is what the one answering reads first, so put there the one thing you ask, who then acts, and how to answer. Send the background to the Task as a message of its own.",
    );
  }
  if (values.also && values.on === "external") throw new UsageError("--also goes with a question or an approval: something outside Pier is waited for alone.");
  const { path, named } = await askNamed(context.client, positionals[0]);
  if (values.also && named.waiting_event_id !== undefined) {
    throw new UsageError(`${positionals[0]} names the question this takes the place of, and --also asks it beside the others: give one of the two.`);
  }
  return change(context, path, {
    status: "waiting",
    waiting_on: values.on as NonNullable<UpdateTaskBody["waiting_on"]>,
    waiting_note: reason,
    ...(values.for === undefined ? {} : { waiting_for: values.for }),
    ...(waitingOptions.length === 0 ? {} : { waiting_options: waitingOptions }),
    ...(offer.questions.length === 0 ? {} : { waiting_questions: offer.questions }),
    ...(values.also ? { waiting_also: true } : {}),
    ...(named.waiting_event_id === undefined ? {} : { waiting_replaces: named.waiting_event_id }),
  });
}

async function answer({ client, show }: TaskContext, args: string[]): Promise<number> {
  const { positionals } = parseArgs({ args, allowPositionals: true });
  const text = await textGiven(positionals.slice(1).join(" ").trim(), "the answer");
  if (text === "") throw new UsageError("Give the answer: pier task answer T-<n> \"...\".");
  // The question answered is the one this session has seen: in a Run, the daemon's proxy tells the server what that is.
  const { path, named } = await askNamed(client, positionals[0]);
  const body: TaskAnswerBody = { answer: text, ...named };
  try {
    show(await client.post<TaskResponse>(`${path}/answer`, body), (response) => withNotWoken(`Answered. ${formatTask(response.task)}`, response));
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
    const note = await textGiven(positionals.slice(1).join(" ").trim(), "the note");
    const { path, named, does } = await askNamed(client, positionals[0]);
    if (does && verb === "approve") throw new UsageError(`Approving ${positionals[0]} has the server do what it asks: approve it on the Task's page, which shows the values.`);
    const body: TaskDecisionBody = { ...(note === "" ? {} : { note }), ...named };
    const said = verb === "approve" ? "Approved." : "Declined.";
    show(await client.post<TaskResponse>(`${path}/${verb}`, body), ({ task }) => `${said} ${formatTask(task)}`);
    return EXIT.done;
  };

async function done(context: TaskContext, args: string[]): Promise<number> {
  const { positionals } = parseArgs({ args, allowPositionals: true });
  const result = await textGiven(positionals.slice(1).join(" ").trim(), "the result");
  return change(context, taskPath(positionals[0]), { status: "done", ...(result === "" ? {} : { result }) });
}

async function reopen({ client, show }: TaskContext, args: string[]): Promise<number> {
  const { positionals } = parseArgs({ args, allowPositionals: true });
  const path = taskPath(positionals[0]);
  const words = positionals.slice(1).join(" ").trim();
  const asked = "what is asked of the Task now";
  const body: ReopenTaskBody = { note: words === "" ? await standardInput(asked) : await textGiven(words, asked) };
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

/** What says that a Task waits, and for whom: only `pier task block` does, which checks the request (T-1602). */
const SAID_WITH_BLOCK: ReadonlySet<string | undefined> = new Set(["--waiting-on", "--waiting-for", "--note"]);
const USE_BLOCK = 'To wait for someone, ask with pier task block T-<n> --on <answer|approval|external> --reason "...", and --for <@handle> for whom.';

async function update(context: TaskContext, args: string[]): Promise<number> {
  const old = args.map((argument) => argument.split("=", 1)[0]).find((name) => SAID_WITH_BLOCK.has(name));
  if (old !== undefined) throw new UsageError(`pier task update has no ${old}. ${USE_BLOCK}`);
  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: {
      status: { type: "string" },
      result: { type: "string" },
      title: { type: "string" },
      ...assigning,
      unassign: { type: "boolean", default: false },
      "depends-on": multiple,
      "no-depends-on": multiple,
      model: { type: "string" },
      label: multiple,
      "no-label": multiple,
    },
  });
  atMost(1, positionals, "Name one Task, and say what to change with options: pier task update T-<n> --status done.");
  if (values.status === "waiting") throw new UsageError(USE_BLOCK);
  const assignee = values.assign ?? values.assignee;
  if (values.unassign && assignee !== undefined) throw new UsageError("Use --assign or --unassign, not both.");
  const labels: Record<string, string | null> = {
    ...labelsFrom(values.label),
    ...Object.fromEntries((values["no-label"] ?? []).map((name) => [name, null])),
  };
  const body: UpdateTaskBody = {
    ...(values.status === undefined ? {} : { status: values.status as NonNullable<UpdateTaskBody["status"]> }),
    ...(values.result === undefined ? {} : { result: await textGiven(values.result, "the result") }),
    ...(values.title === undefined ? {} : { title: values.title }),
    ...(assignee === undefined ? {} : { assignee }),
    ...(values.unassign ? { assignee: null } : {}),
    ...(values["depends-on"] === undefined ? {} : { add_dependencies: values["depends-on"] }),
    ...(values["no-depends-on"] === undefined ? {} : { remove_dependencies: values["no-depends-on"] }),
    ...(values.model === undefined ? {} : { model: values.model }),
    ...(Object.keys(labels).length === 0 ? {} : { labels }),
  };
  if (Object.keys(body).length === 0) throw new UsageError("Say what to change. `pier task --help` lists the options.");
  return change(context, taskPath(positionals[0]), body);
}

const COMMANDS: Record<PierVerb<"task">, (context: TaskContext, args: string[]) => Promise<number>> = {
  create,
  list,
  show: showOne,
  claim,
  workspace,
  review: taskReviewCommand,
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
