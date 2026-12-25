#!/usr/bin/env node
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

import {
  formatMessage,
  BACKGROUND_NAME_PATTERN,
  LOCAL_BACKGROUND_PATHS,
  type BackgroundAnswer,
  type ActorsResponse,
  type BackgroundProcessDto,
  type ChannelGuideResponse,
  type ChannelMembersResponse,
  TASK_REF_PATTERN,
  UUID_PATTERN,
  type ChannelsResponse,
  type RenameChannelResponse,
  type ChannelMembershipResponse,
  type CreateChannelResponse,
  type InboxResponse,
  type MeResponse,
  LINKS_PATH,
  type LinksResponse,
  type TasksResponse,
  type ReadMessagesResponse,
  type RefsResponse,
  DEFAULT_REFS_PAGE,
  MAX_REFS_PAGE,
  messageLabel,
  namesMessage,
  parseRef,
  threadOf,
  type ThreadOf,
  REFS_GROUP_PLACE,
  REFS_PATH,
  type RunsResponse,
  type RunLogsResponse,
  SIDE_QUESTION_LIMITS,
  type SideQuestionDto,
  type SearchResponse,
  type SendMessageResponse,
  type UnseenMessagesResponse,
  type WatchResponse,
  isPierCommand,
  type PierCommand,
  unhandledVerb,
  verbOf,
} from "@pier/shared/protocol";

import { answerLost, ApiError, connect, UsageError, type Client } from "./api.ts";
import { atMost, conversationTarget, noArguments, parseArgs } from "./arguments.ts";
import { lostAnswerNote } from "./answerLost.ts";
import { attach, download } from "./attachments.ts";
import { dropDraft, loadDraft, saveDraft, stateDirectory, type Draft } from "./drafts.ts";
import { formatRecorded } from "./recorded.ts";
import { formatActors, formatAllRefs, formatNewRefsFooter, formatRefsFooter, formatChannels, formatCreatedChannel, formatGuide, formatMembership, formatRenamed, formatInbox, formatLogEntry, formatMembers, formatMessages, formatRunLogs, formatRuns, formatSearch, formatSideAnswer, formatWatch, withJoined, withNotWoken } from "./format.ts";
import { DEBUG_HELP, debugCommand } from "./debug.ts";
import { DOC_HELP, docCommand } from "./doc.ts";
import { HELP } from "./help.ts";
import { agentsCommand, runnersCommand } from "./manage.ts";
import { TASK_HELP, taskCommand } from "./task.ts";
import { USAGE_HELP, usageCommand } from "./usage.ts";
import { formatVersionReport, versionReport } from "./version.ts";
import { wakeCommand } from "./wake.ts";

const EXIT = { done: 0, failed: 1, usage: 2, heldBack: 3 } as const;

interface Context {
  readonly client: Client;
  readonly env: NodeJS.ProcessEnv;
  /** Prints the response: as JSON when asked for, otherwise as text. */
  readonly show: <T>(response: T, asText: (response: T) => string) => void;
  /** True when the response is printed as JSON: what only the text adds need not be fetched. */
  readonly json: boolean;
}

const print = (text: string): void => {
  process.stdout.write(`${text}\n`);
};

function targetFrom(argument: string | undefined): string {
  if (argument === undefined || argument === "") {
    throw new UsageError(
      "Name a conversation: a channel (general or '#general'), '#general:12' for a thread, @handle, T-<number>, D-<number>, or a conversation id.\n" +
        "In a shell an unquoted #general is a comment, so quote it or leave the # out.",
    );
  }
  return conversationTarget(argument);
}

const messagesPath = (target: string): string => `/api/conversations/${encodeURIComponent(target)}/messages`;

async function inbox({ client, show, env }: Context, args: string[]): Promise<number> {
  const { values, positionals } = parseArgs({ args, allowPositionals: true, options: { all: { type: "boolean", default: false } } });
  noArguments("pier inbox", positionals);
  const [unread, { tasks }] = await Promise.all([
    client.get<InboxResponse>(values.all ? "/api/inbox?all=true" : "/api/inbox"),
    client.get<TasksResponse>("/api/tasks?waiting_for=me"),
  ]);
  // A Task that asks several things may ask someone else too: only what it asks the caller is listed.
  const me = tasks.some((task) => (task.asks ?? []).length > 1) ? (await client.get<MeResponse>("/api/me")).actor.handle : undefined;
  // An agent, as in a Run, is listed only what is unread where it owes a response (T-1262).
  const owed = !values.all && env.PIER_PROXY_URL !== undefined;
  show({ ...unread, waiting_on_you: tasks }, (response) => formatInbox(response, { owed, me }));
  return EXIT.done;
}

async function search({ client, show }: Context, args: string[]): Promise<number> {
  const { values, positionals } = parseArgs({ args, allowPositionals: true, options: { in: { type: "string" }, folder: { type: "string" }, limit: { type: "string" }, sort: { type: "string" } } });
  const words = positionals.join(" ").trim();
  if (words === "") throw new UsageError("Say what to search for: pier search <words...>.");
  const query = new URLSearchParams({ q: words });
  if (values.in !== undefined) query.set("in", targetFrom(values.in));
  if (values.folder !== undefined) query.set("folder", values.folder);
  if (values.limit !== undefined) query.set("limit", values.limit);
  if (values.sort !== undefined) query.set("sort", values.sort);
  show(await client.get<SearchResponse>(`/api/search?${query.toString()}`), formatSearch);
  return EXIT.done;
}

async function channels({ client, show }: Context, args: string[]): Promise<number> {
  const verb = verbOf("channels", args[0]);
  if (verb === undefined) {
    if (args.length > 0) {
      throw new UsageError("pier channels lists the channels; pier channels create, add, remove and rename change them (pier --help).");
    }
    show(await client.get<ChannelsResponse>("/api/channels"), formatChannels);
    return EXIT.done;
  }
  if (verb === "rename") {
    const usage = "Name the channel and what it is to be called: pier channels rename '#old' new.";
    const [, from, to, ...more] = args;
    if (more.length > 0) throw new UsageError(usage);
    const name = channelFrom(from, usage);
    const renamed = channelFrom(to, usage);
    show(await client.patch<RenameChannelResponse>(`/api/channels/${encodeURIComponent(name)}`, { name: renamed }), formatRenamed);
    return EXIT.done;
  }
  if (verb === "create") {
    const { values, positionals } = parseArgs({ args: args.slice(1), allowPositionals: true, options: { private: { type: "boolean", default: false } } });
    const usage = "Name the channel, and whom to put in it: pier channels create new-channel [@handle...] [--private].";
    const [first, ...handles] = positionals;
    const name = channelFrom(first, usage);
    if (handles.some((handle) => !handle.startsWith("@"))) throw new UsageError(usage);
    const body = { name, private: values.private, members: handles.map((handle) => handle.slice(1)) };
    show(await client.post<CreateChannelResponse>("/api/channels", body), formatCreatedChannel);
    return EXIT.done;
  }
  if (verb === "add" || verb === "remove") {
    const adding = verb === "add";
    const usage = adding
      ? "Name the channel and whom to put in it: pier channels add '#general' @handle [@handle...]."
      : "Name the channel and whom to take out of it: pier channels remove '#general' @handle.";
    const [, first, ...handles] = args;
    const name = channelFrom(first, usage);
    if (handles.length === 0 || (!adding && handles.length > 1) || handles.some((handle) => !handle.startsWith("@") || handle.length === 1)) {
      throw new UsageError(usage);
    }
    const bare = handles.map((handle) => handle.slice(1));
    const response = adding
      ? await client.post<ChannelMembershipResponse>(channelPath(name, "members"), { handles: bare })
      : await client.delete<ChannelMembershipResponse>(channelPath(name, `members/${encodeURIComponent(bare[0] ?? "")}`));
    show(response, formatMembership);
    return EXIT.done;
  }
  return unhandledVerb(verb);
}

/** The channel name in a positional, bare, or a usage error saying how the command takes it. */
function channelFrom(argument: string | undefined, usage: string): string {
  const name = argument?.replace(/^#/, "");
  if (name === undefined || name === "" || /^@|^[TD]-\d+$/i.test(name) || name.includes(":") || UUID_PATTERN.test(name)) throw new UsageError(usage);
  return name;
}

const channelPath = (name: string, rest: string): string => `/api/channels/${encodeURIComponent(name)}/${rest}`;

async function guide({ client, show }: Context, args: string[]): Promise<number> {
  const { values, positionals } = parseArgs({ args, allowPositionals: true, options: { none: { type: "boolean", default: false } } });
  const usage = "Name the channel and its guide: pier guide '#general' D-2, or pier guide '#general' --none.";
  const name = channelFrom(positionals[0], usage);
  const doc = positionals[1];
  if (positionals.length > 2 || (doc === undefined) === !values.none) throw new UsageError(usage);
  show(await client.post<ChannelGuideResponse>(channelPath(name, "guide"), { doc: doc ?? null }), formatGuide);
  return EXIT.done;
}

async function watch({ client, show }: Context, args: string[]): Promise<number> {
  const { values, positionals } = parseArgs({ args, allowPositionals: true, options: { off: { type: "boolean", default: false } } });
  const usage = "Name the channel or thread, and the agent unless it is you: pier watch '#general' [@handle] [--off], or pier watch '#general:12' --off.";
  if (positionals.length === 0 || positionals.length > 2) throw new UsageError(usage);
  const target = targetFrom(positionals[0]);
  const handle = positionals[1]?.replace(/^@/, "");
  show(
    await client.post<WatchResponse>(`/api/conversations/${encodeURIComponent(target)}/watch`, { ...(handle === undefined ? {} : { handle }), on: !values.off }),
    formatWatch,
  );
  return EXIT.done;
}

async function actors({ client, show }: Context, args: string[]): Promise<number> {
  noArguments("pier actors", args);
  show(await client.get<ActorsResponse>("/api/actors"), formatActors);
  return EXIT.done;
}

/** `pier manual [id]`: the manual's topics, or one of them, as the server has them (Markdown, printed as it is). */
async function manual({ client, show }: Context, args: string[]): Promise<number> {
  atMost(1, args, "pier manual lists the topics; pier manual <id> prints one, such as pier manual waking.");
  const [id] = args;
  const { bytes } = await client.download(id === undefined ? "/api/manual" : `/api/manual/${encodeURIComponent(id)}`);
  show({ text: new TextDecoder().decode(bytes) }, ({ text }) => text.trimEnd());
  return EXIT.done;
}

async function members({ client, show }: Context, args: string[]): Promise<number> {
  const { positionals } = parseArgs({ args, allowPositionals: true });
  const name = positionals[0]?.replace(/^#/, "");
  if (name === undefined || name === "" || positionals.length > 1 || /^@|^[TD]-\d+$/i.test(name) || UUID_PATTERN.test(name)) {
    throw new UsageError("Name one channel: pier members general, or pier members '#general'. Only a channel has members; pier actors lists everyone here.");
  }
  show(await client.get<ChannelMembersResponse>(`/api/channels/${encodeURIComponent(name)}/members`), formatMembers);
  return EXIT.done;
}

async function runLogs({ client, show }: Context, args: string[]): Promise<number> {
  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: { after: { type: "string" }, follow: { type: "boolean", short: "f", default: false } },
  });
  const runId = positionals[0];
  if (runId === undefined || !UUID_PATTERN.test(runId) || positionals.length > 1) throw new UsageError("Name the Run by its id: pier runs logs <run id>.");
  if (values.after !== undefined && !/^\d+$/.test(values.after)) throw new UsageError("--after takes the number of an entry, such as 0 for the first.");
  const path = (after: number | undefined): string => `/api/runs/${runId}/logs${after === undefined ? "" : `?after=${after}`}`;
  const page = await client.get<RunLogsResponse>(path(values.after === undefined ? undefined : Number(values.after)));
  show(page, formatRunLogs);
  if (!values.follow) return EXIT.done;
  // Until interrupted: what was written since, every two seconds.
  for (let next = page.first + page.entries.length; ; ) {
    await new Promise((wake) => setTimeout(wake, 2_000));
    const more = await client.get<RunLogsResponse>(path(next));
    for (const entry of more.entries) show(entry, formatLogEntry);
    next = more.first + more.entries.length;
  }
}

async function runAsk({ client, show }: Context, args: string[]): Promise<number> {
  const { positionals } = parseArgs({ args, allowPositionals: true });
  const [runId, ...words] = positionals;
  const question = words.join(" ").trim();
  if (runId === undefined || !UUID_PATTERN.test(runId) || question === "") {
    throw new UsageError('Name the Run by its id, then ask: pier runs ask <run id> "What are you doing?"');
  }
  if (question.length > SIDE_QUESTION_LIMITS.questionLength) {
    throw new UsageError(`The question is ${question.length} characters long; at most ${SIDE_QUESTION_LIMITS.questionLength} are taken. Nothing was asked.`);
  }
  let asked = await client.post<SideQuestionDto>(`/api/runs/${runId}/side-questions`, { question });
  while (asked.status === "pending") asked = await client.get<SideQuestionDto>(`/api/side-questions/${asked.id}?wait=25`);
  show(asked, formatSideAnswer);
  return asked.status === "answered" && asked.answer !== undefined ? EXIT.done : EXIT.failed;
}

async function runs(context: Context, args: string[]): Promise<number> {
  const { client, show } = context;
  const verb = verbOf("runs", args[0]);
  if (verb === undefined) {
    const { values } = parseArgs({ args, options: { local: { type: "boolean", default: false } } });
    show(await client.get<RunsResponse>(`/api/runs${values.local ? "?local=true" : ""}`), formatRuns);
    return EXIT.done;
  }
  if (verb === "stop") {
    const runId = args[1];
    if (runId === undefined || !UUID_PATTERN.test(runId) || args.length > 2) throw new UsageError("Name the one Run to stop by its id: pier runs lists them.");
    await client.post(`/api/runs/${runId}/stop`, {});
    print(`Stopped Run ${runId}. Its agent wakes again only for what is said from now on.`);
    return EXIT.done;
  }
  if (verb === "logs") return runLogs(context, args.slice(1));
  if (verb === "ask") return runAsk(context, args.slice(1));
  return unhandledVerb(verb);
}

function formatBackground(processes: readonly BackgroundProcessDto[]): string {
  if (processes.length === 0) return "No background processes.";
  return processes
    .map((entry) => `${entry.name}  pid ${entry.pid}  since ${entry.started_at}${entry.wake === undefined ? "" : "  wakes you when it ends"}\n  ${entry.command.join(" ")}  (in ${entry.cwd})\n  log: ${entry.log_path}`)
    .join("\n");
}

/** `pier bg`: only a Run has a daemon next to it to keep the process, so it goes to the daemon's proxy. */
async function bg({ client, env, show }: Context, args: string[]): Promise<number> {
  if (env.PIER_PROXY_URL === undefined) {
    throw new UsageError("pier bg works inside a Run: the daemon on this machine keeps the process. Outside one, start it yourself.");
  }
  const verb = verbOf("bg", args[0]);
  if (verb !== undefined) {
    if (verb === "list") {
      noArguments("pier bg list", args.slice(1));
      show(await client.post<BackgroundAnswer>(LOCAL_BACKGROUND_PATHS.list, {}), ({ processes }) => formatBackground(processes));
      return EXIT.done;
    }
    if (verb === "stop") {
      const name = args[1];
      if (name === undefined || args.length > 2) throw new UsageError("Name the one process to stop: pier bg stop <name>.");
      show(await client.post<BackgroundAnswer>(LOCAL_BACKGROUND_PATHS.stop, { name }), () => `Stopped ${name}.`);
      return EXIT.done;
    }
    return unhandledVerb(verb);
  }
  // Otherwise the first word names the process to start.
  const split = args.indexOf("--");
  const command = split === -1 ? [] : args.slice(split + 1);
  const { values, positionals } = parseArgs({
    args: split === -1 ? args : args.slice(0, split),
    allowPositionals: true,
    options: { cwd: { type: "string" }, wake: { type: "string" } },
  });
  const name = positionals[0];
  if (name === undefined || positionals.length > 1 || command.length === 0) {
    throw new UsageError("Start one like this: pier bg <name> [--cwd <dir>] [--wake <what to do then>] -- <command...>, such as pier bg web -- pnpm dev.");
  }
  const wake = values.wake?.trim();
  if (wake === "") throw new UsageError('Say what to come back for: pier bg <name> --wake "look at what failed" -- <command...>. You are given it back when woken.');
  if (!BACKGROUND_NAME_PATTERN.test(name)) {
    throw new UsageError(`"${name}" cannot name a process: up to 40 letters, digits, ., _ and -, starting with a letter or digit.`);
  }
  const started = await client.post<BackgroundAnswer>(LOCAL_BACKGROUND_PATHS.start, { name, command, cwd: resolve(values.cwd ?? "."), ...(wake === undefined ? {} : { wake }) });
  show(started, ({ process: entry }) => {
    // A Run that began before its daemon was upgraded passes on what it knows, and that is no --wake.
    const then =
      wake === undefined
        ? `It keeps running after this Run ends; pier bg stop ${name} stops it.`
        : entry?.wake === undefined
          ? `But NOTHING WAKES YOU when it ends: this Run is older than --wake. Set a pier wake to look at it.`
          : `Pier wakes you here when it ends, with how it ended: end your turn when you are done. pier bg stop ${name} stops it, and then nothing wakes you.`;
    return entry === undefined ? `Started ${name}.\n${then}` : `Started ${name} as pid ${entry.pid}. Its output goes to ${entry.log_path}.\n${then}`;
  });
  return EXIT.done;
}

async function read({ client, show, json }: Context, args: string[]): Promise<number> {
  const { values: given, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: {
      unread: { type: "boolean", default: false },
      after: { type: "string" },
      before: { type: "string" },
      limit: { type: "string" },
      refs: { type: "boolean", default: false },
      // Names agents guess (T-1498). `--last 10` is `--limit 10`; `--from` would start at the message `--after` leaves out.
      last: { type: "string" },
      from: { type: "string" },
      to: { type: "string" },
    },
  });
  if (given.from !== undefined || given.to !== undefined) {
    throw new UsageError("pier read takes --after and --limit, not --from and --to: --after 6 --limit 5 reads the five messages after message 6.");
  }
  if (given.last !== undefined && (given.unread || given.after !== undefined)) {
    throw new UsageError("--last reads the newest messages. With --unread or --after, use --limit <n>: it reads the first n from there.");
  }
  const values = { ...given, limit: given.limit ?? given.last };
  atMost(1, positionals, "Name one conversation or message: pier read <target>.");
  const target = targetFrom(positionals[0]);
  if (values.refs) {
    if (values.unread || values.after !== undefined || values.before !== undefined) {
      throw new UsageError("--refs lists each reference to it, from the newest on; it takes --limit for how many to fetch at a time, not --unread, --after or --before.");
    }
    if (json) {
      // The server's answer as it is: the recorded relations are only added to the text (T-626).
      show(await allRefs(client, target, values.limit), formatAllRefs);
      return EXIT.done;
    }
    // A Task or a Doc is asked about at once; a message only once its conversation is known.
    const ref = namesMessage(target) ? undefined : parseRef(target);
    const early = ref?.kind === "task" || ref?.kind === "doc" ? recordedAround(client, target) : undefined;
    const refs = await allRefs(client, target, values.limit);
    // A message is a center of Links only where a thread can hang from it: not a reply, nor a workroom's message.
    const kind = refs.conversation.kind;
    const threadable = refs.message !== undefined && (kind === "channel" || kind === "private" || kind === "dm");
    // Named as the server resolved it: Links does not take every form a reference takes, such as `dm:alice+bob:7`.
    const center = refs.message === undefined ? undefined : `${refs.conversation.target}:${refs.message.conv_seq}`;
    const recorded = await (early ?? (threadable && center !== undefined ? recordedAround(client, center) : undefined));
    show(refs, (shown) => formatAllRefs(shown) + (recorded === undefined ? "" : formatRecorded(shown.ref, recorded)));
    return EXIT.done;
  }
  const query = new URLSearchParams();
  if (values.unread) query.set("unread", "true");
  for (const name of ["after", "before", "limit"] as const) {
    const value = values[name];
    if (value !== undefined) query.set(name, value);
  }
  // Paging on through a conversation repeats neither the message asked about nor what refers to it. A Task, a Doc
  // and a thread's message come with what refers to them: the newest, or with --unread what is new since (T-218).
  const paging = values.unread || values.after !== undefined || values.before !== undefined;
  const wentOn = values.unread === true || values.after !== undefined;
  const refsAsked = values.unread ? "new" : paging ? undefined : "all";
  const withRefs = (page: URLSearchParams): URLSearchParams =>
    refsAsked === undefined ? page : new URLSearchParams([...page, ["refs", refsAsked]]);
  const refsFooter = (refs: RefsResponse | undefined): string =>
    refs === undefined ? "" : refsAsked === "new" ? formatNewRefsFooter(refs) : formatRefsFooter(refs);
  const readPage = async (conversation: string, page: URLSearchParams): Promise<ReadMessagesResponse> => {
    const path = messagesPath(conversation);
    return client.get<ReadMessagesResponse>(page.size === 0 ? path : `${path}?${page}`);
  };

  if (!namesMessage(target)) {
    const ref = parseRef(target);
    const page = await readPage(target, ref?.kind === "task" || ref?.kind === "doc" ? withRefs(query) : query);
    show(page, (shown) => formatMessages(shown, wentOn) + refsFooter(shown.refs));
    return EXIT.done;
  }

  // A message: `T-42:5`, `#general:12`, `#general:12:3`, `@bob:7`, `dm:alice+bob:7:2`.
  const refs = await refsOf(client, target, DEFAULT_REFS_PAGE);
  const { conversation, message } = refs;
  if (message === undefined) throw new Error(`The server named no message for ${target}.`);
  const footer = paging ? "" : formatRefsFooter(refs);
  if (conversation.kind === "channel" || conversation.kind === "private" || conversation.kind === "dm") {
    // A message a thread can be under: the message, then its thread as `pier read` has always read it.
    const thread = `${conversation.target}:${message.conv_seq}`;
    // Shown through the read path, so the message counts as read, as any message `pier read` shows does.
    const root = paging ? undefined : (await readPage(conversation.target, new URLSearchParams({ after: String(message.conv_seq - 1), limit: "1" }))).messages[0];
    const head = root === undefined ? "" : `${refs.ref}: message ${root.conv_seq} of ${conversation.target}\n\n${formatMessage(root)}\n\n`;
    if (message.thread_deleted === true) {
      show({ ...refs }, () => `${head}Its thread was deleted, and nothing can be said under it again.${footer}`);
      return EXIT.done;
    }
    if (message.thread_replies === undefined) {
      show({ ...refs }, () => `${head}No replies yet: pier send '${thread}' starts its thread.${footer}`);
      return EXIT.done;
    }
    // The thread's read keeps where its message's references were last shown.
    const page = await readPage(thread, withRefs(query));
    show(page, (shown) => `${head}${formatMessages(shown, wentOn)}${refsFooter(shown.refs)}`);
    return EXIT.done;
  }
  // A message of a Task's workroom, a Doc's conversation or a thread: the message with a few around it.
  if (!paging) {
    const limit = values.limit === undefined ? MESSAGES_AROUND_REFERENCED : Number(values.limit);
    // Never so many before it that a small --limit leaves the message itself out.
    const before = Number.isInteger(limit) && limit > 0 ? Math.min(MESSAGES_BEFORE_REFERENCED, limit - 1) : MESSAGES_BEFORE_REFERENCED;
    query.set("after", String(Math.max(0, message.conv_seq - 1 - before)));
    if (values.limit === undefined) query.set("limit", String(MESSAGES_AROUND_REFERENCED));
  }
  const page = await readPage(conversation.target, query);
  show({ ...page, refs }, (shown) => formatMessages(shown, wentOn, { fold: false }) + footer);
  return EXIT.done;
}

/** `pier read T-42:5` shows messages 3 to 9: the message, two before it and four after. `--limit` shows more. */
const MESSAGES_BEFORE_REFERENCED = 2;
const MESSAGES_AROUND_REFERENCED = 7;

const refsPath = (target: string, offset: number, limit: number | string, group?: typeof REFS_GROUP_PLACE): string =>
  `${REFS_PATH}?${new URLSearchParams({ ref: target, offset: String(offset), limit: String(limit), ...(group === undefined ? {} : { group }) })}`;

/** The places that refer to `target`, one row each, the latest first. */
const refsOf = (client: Client, target: string, limit: number): Promise<RefsResponse> =>
  client.get<RefsResponse>(refsPath(target, 0, limit, REFS_GROUP_PLACE));

/**
 * What Pier recorded around `target`. It never fails: the references are printed
 * whether or not this could be read, with why it could not.
 */
const recordedAround = (client: Client, target: string): Promise<{ readonly links: LinksResponse } | { readonly error: string }> =>
  client.get<LinksResponse>(`${LINKS_PATH}?${new URLSearchParams({ center: target })}`).then(
    (links) => ({ links }),
    (error: unknown) => ({ error: error instanceof Error ? error.message : String(error) }),
  );

/** Each reference to `target`, fetched `limit` at a time. */
async function allRefs(client: Client, target: string, limit: string | undefined): Promise<RefsResponse> {
  const step = limit ?? String(MAX_REFS_PAGE);
  const first = await client.get<RefsResponse>(refsPath(target, 0, step));
  const sources = [...first.sources];
  while (sources.length < first.total) {
    const next = await client.get<RefsResponse>(refsPath(target, sources.length, step));
    if (next.sources.length === 0) break;
    sources.push(...next.sources);
  }
  return { ...first, sources };
}

async function standardInput(): Promise<string> {
  if (process.stdin.isTTY) throw new UsageError("Give the message as arguments or on standard input.");
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) chunks.push(chunk as Buffer);
  // A here-document or `echo` ends with a newline that is not part of the message.
  return Buffer.concat(chunks).toString("utf8").replace(/\n+$/, "");
}

/** The thread a send target names (`#general:15`, `@bob:15`): only a thread's target ends in a message's number. */
const threadSentTo = (target: string): ThreadOf => (namesMessage(target) ? threadOf({ kind: "thread", target }) : undefined);

function heldBack(target: string, refusal: UnseenMessagesResponse): string {
  const count = refusal.unseen.length;
  const thread = threadSentTo(target);
  const more = refusal.unseen_truncated
    ? `\n\nThese are the oldest ${count}. \`pier read '${target}' --unread\` shows the rest.`
    : "";
  return `Not sent. ${count === 1 ? "A message" : `${count} messages`} arrived in ${target} that you have not seen:

${refusal.unseen.map((message) => formatMessage(message, thread)).join("\n\n")}${more}

Your message is kept as a draft. Once you have read the above, either
  pier send '${target}' --send-draft       send it as you wrote it
  pier send '${target}' --discard-draft    drop it and write another`;
}

/**
 * `Sent to #general as message 12.`; in a thread, `Sent to #general:12 as reply 12:3.`, a number no one reads as message
 * 3 of #general. In a Task's workroom the reference itself, `Sent as T-42:5.`, to copy into what refers to it: a number
 * written before this is printed may be a claim's or another event's (T-496, D-71 A2).
 */
function sentAs(target: string, seq: number): string {
  if (TASK_REF_PATTERN.test(target)) return `Sent as ${target.toUpperCase()}:${seq}.`;
  const thread = threadSentTo(target);
  return `Sent to ${target} as ${thread === undefined ? "message" : "reply"} ${messageLabel(seq, thread)}.`;
}

/** Drops the draft a sent message leaves behind. Failing to is said beside the receipt, and does not make the send a failure. */
function forgetSent(directory: string, target: string, draft: Draft): void {
  try {
    dropDraft(directory, target, draft);
  } catch (error) {
    process.stderr.write(
      `pier: The message was sent, but its draft could not be removed (${error instanceof Error ? error.message : String(error)}). ` +
        `Do not send it again; to remove the draft: pier send '${target}' --discard-draft\n`,
    );
  }
}

async function send({ client, env, show }: Context, args: string[]): Promise<number> {
  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: {
      force: { type: "boolean", default: false },
      "send-draft": { type: "boolean", default: false },
      "discard-draft": { type: "boolean", default: false },
    },
  });
  const target = targetFrom(positionals[0]);
  const words = positionals.slice(1);
  const directory = stateDirectory(env);

  if (values["send-draft"] || values["discard-draft"]) {
    if (words.length > 0 || (values["send-draft"] && values["discard-draft"])) {
      throw new UsageError("--send-draft and --discard-draft each stand alone: no message, and not both.");
    }
  }
  if (values["discard-draft"]) {
    print(dropDraft(directory, target) ? `Dropped the draft for ${target}.` : `There is no draft for ${target}.`);
    return EXIT.done;
  }

  // The draft this message is, or is sent in place of. One kept while this is on its way is another message's.
  const draft = loadDraft(directory, target);
  let content: string;
  if (values["send-draft"]) {
    if (draft === undefined) throw new UsageError(`There is no draft for ${target}.`);
    content = draft.content;
  } else {
    content = words.length > 0 ? words.join(" ") : await standardInput();
  }
  if (content.trim() === "") throw new UsageError("There is nothing to send: the message is empty.");

  try {
    const sent = await client.post<SendMessageResponse>(messagesPath(target), {
      content,
      ...(values.force ? { force: true } : {}),
    });
    // The receipt first: whatever becomes of the draft, the message was sent.
    show(sent, (response) => withNotWoken(withJoined(sentAs(target, response.message.conv_seq), response), response));
    if (draft !== undefined) forgetSent(directory, target, draft);
    return EXIT.done;
  } catch (error) {
    if (!(error instanceof ApiError) || error.code !== "UNSEEN_MESSAGES") throw error;
    saveDraft(directory, target, content);
    show(error.body as UnseenMessagesResponse, (refusal) => heldBack(target, refusal));
    return EXIT.heldBack;
  }
}

/** Every command but daemon, which main hands to daemon.js before it needs a token. */
const COMMANDS: Record<Exclude<PierCommand, "daemon">, (context: Context, args: string[]) => Promise<number>> = {
  inbox,
  search,
  channels,
  guide,
  watch,
  members,
  actors,
  manual,
  agents: agentsCommand,
  runners: runnersCommand,
  runs,
  bg,
  read,
  send,
  wake: wakeCommand,
  task: taskCommand,
  doc: docCommand,
  debug: (context, args) => debugCommand({ ...context, print }, args),
  attach: (context, args) => attach(context, args, targetFrom(args[0])),
  download,
  usage: usageCommand,
};

interface DaemonModule {
  daemonCommand(args: readonly string[], env: NodeJS.ProcessEnv): Promise<number>;
}

/**
 * `pier daemon …` lives in `daemon.js`, beside this file in the npm package, and is loaded only
 * for it: every other command starts as fast as before. A checkout's `dist/` has no daemon.js.
 */
async function daemon(args: readonly string[], env: NodeJS.ProcessEnv): Promise<number> {
  const entry = new URL("./daemon.js", import.meta.url);
  let loaded: DaemonModule;
  try {
    loaded = (await import(entry.href)) as DaemonModule;
  } catch (error) {
    if ((error as { code?: unknown }).code !== "ERR_MODULE_NOT_FOUND" || !String((error as Error).message).includes(fileURLToPath(entry))) throw error;
    process.stderr.write(
      "pier: pier daemon comes with the installed package, not with a checkout's build. In a checkout, run the daemon with\n" +
        "pnpm --filter @pier/daemon start [command].\n",
    );
    return EXIT.usage;
  }
  return loaded.daemonCommand(args, env);
}

async function main(argv: readonly string[], env: NodeJS.ProcessEnv): Promise<number> {
  // The daemon's commands are its own, help and all, and need no token.
  if (argv[0] === "daemon") return daemon(argv.slice(1), env);

  // After --, everything belongs to the command pier bg starts.
  const split = argv.indexOf("--");
  const own = split === -1 ? argv : argv.slice(0, split);
  const json = own.includes("--json");
  const [name, ...args] = [...own.filter((argument) => argument !== "--json"), ...(split === -1 ? [] : argv.slice(split))];

  if (name === undefined || name === "help" || own.includes("--help") || own.includes("-h")) {
    print(name === "task" ? TASK_HELP : name === "doc" ? DOC_HELP : name === "debug" ? DEBUG_HELP : name === "usage" ? USAGE_HELP : HELP);
    return EXIT.done;
  }
  // Needs no token: what cannot be asked is said to be unknown.
  if (name === "--version") {
    if (args.length > 0) {
      process.stderr.write(`pier: --version takes no arguments, not "${args.join(" ")}".\nRun \`pier --help\` for usage.\n`);
      return EXIT.usage;
    }
    const report = await versionReport({ env });
    print(json ? JSON.stringify(report, null, 2) : formatVersionReport(report));
    return EXIT.done;
  }

  try {
    if (!isPierCommand(name) || name === "daemon") throw new UsageError(`"${name}" is not a pier command.`);
    const command = COMMANDS[name];
    return await command(
      {
        client: connect(env),
        env,
        show: (response, asText) => print(json ? JSON.stringify(response, null, 2) : asText(response)),
        json,
      },
      args,
    );
  } catch (error) {
    const isUsage =
      error instanceof UsageError ||
      (error instanceof TypeError && String((error as { code?: unknown }).code).startsWith("ERR_PARSE_ARGS"));
    if (json && error instanceof ApiError) print(JSON.stringify(error.body, null, 2));
    const message = error instanceof Error ? error.message : String(error);
    const lost = answerLost(error) ? lostAnswerNote(name, args) : undefined;
    process.stderr.write(`pier: ${message}\n${isUsage ? "Run `pier --help` for usage.\n" : ""}${lost === undefined ? "" : `${lost}\n`}`);
    return isUsage ? EXIT.usage : EXIT.failed;
  }
}

process.exitCode = await main(process.argv.slice(2), process.env);
