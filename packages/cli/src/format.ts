/**
 * Plain-text output, read by people and by agents alike.
 *
 * Messages are shown as `formatMessage` in `@pier/shared/protocol` writes them,
 * every line of their text set off with a gutter.
 */

import {
  docStructure, formatCredentialLimit, describeStoredEvery, formatSectionLine, lengthWithinTokens, topLevelOf,
  formatDuration, foldWakeReturns, formatMessage, formatMinute as minute, formatWakeReturns, formatNotWoken,
  formatNotWokenArchived, formatNotWokenFollowers, formatWakeWait, QUOTE_GUTTER, SIDE_QUESTION_LIMITS, textWidth, threadOf,
  SOMEDAY, waitingQuestionLines,
  type ActiveRunStatus, type ActorsResponse, type ChannelGuideResponse, type ChannelMembersResponse,
  type ChannelMembershipResponse, type ChannelsResponse, type ConversationDto, type CreateChannelResponse,
  type DocCommentDto, type DocConflictDetails, type DocContentResponse, type DocSection, type EditDocResponse,
  type InboxResponse, type ListedMessage, type MessageDto, type OverwritesOthersDetails, type ReadMessagesResponse,
  type RefSourceDto, type RefsResponse, type RefusedDocEdit, type RenameChannelResponse, type RunLogEntry,
  type RunLogsResponse, type RunsResponse, type SearchResponse, type SendMessageResponse, type SideQuestionDto,
  type SubmitDocResponse, type TaskAskDto,
  type TaskDto, type TasksResponse, type TaskWorkspaceResponse, type WakeDto,
  type WakeResponse, type WakesResponse, type WatchResponse,
} from "@pier/shared/protocol";
import { formatLivePanelRuns, formatTaskActivePanel } from "./panels.ts";

/** A message's receipt, and after it a line naming those its mentions put in the channel, if any. */
export const withJoined = (receipt: string, response: Pick<SendMessageResponse, "joined">): string =>
  response.joined === undefined
    ? receipt
    : `${receipt}\nAdded ${response.joined.handles.map((handle) => `@${handle}`).join(", ")} to #${response.joined.channel}: mentioned there, and not in it until now.`;

/** A receipt, and after it a line when what was sent or done did not wake the agents it would have. */
export const withNotWoken = (receipt: string, response: Pick<SendMessageResponse, "not_woken" | "not_woken_archived" | "not_woken_followers">): string =>
  [receipt, ...(response.not_woken === undefined ? [] : [formatNotWoken(response.not_woken)]), ...(response.not_woken_archived?.length ? [formatNotWokenArchived(response.not_woken_archived)] : []), ...(response.not_woken_followers?.length ? [formatNotWokenFollowers(response.not_woken_followers)] : [])].join("\n");

const fromNow = (wake: WakeDto, now: Date): string => {
  const seconds = (Date.parse(wake.due_at) - now.getTime()) / 1_000;
  return seconds < 1 ? "due now" : `in ${formatDuration(seconds)}`;
};

/** After the next time a wake comes due: the rule it comes back by, if it has one. */
const thenEvery = (wake: WakeDto): string => (wake.every === undefined || wake.every === null ? "" : `, then ${describeStoredEvery(wake.every)}`);

/**
 * What `pier wake --in`, `--at` and `--every` answer: what will happen, and that there is nothing to wait for; then the
 * agent's other wakes still to come in the same conversation, each with the command that calls it off.
 */
export function formatWakeSet({ wake, others = [] }: WakeResponse): string {
  // The time asked for, as the server took it: not what is left of it once the answer is here.
  const ahead = formatDuration((Date.parse(wake.due_at) - Date.parse(wake.created_at)) / 1_000);
  const when =
    wake.every === undefined || wake.every === null
      ? `at ${minute(wake.due_at)}, in ${ahead}, and given your reason back`
      : `${describeStoredEvery(wake.every)}, first at ${minute(wake.due_at)}, and given your reason back each time, until it is called off`;
  const set = `Set wake ${wake.number}: you are woken in ${wake.conversation.target} ${when}.
There is nothing to wait for: end your turn when you are done. pier wake cancel ${wake.number} calls it off.`;
  if (others.length === 0) return set;
  const listed = others.map(
    (other) =>
      `wake ${other.number} at ${minute(other.due_at)}, ${fromNow(other, new Date(wake.created_at))}${thenEvery(other)}: pier wake cancel ${other.number} calls it off\n${gutter(other.reason)}`,
  );
  return `${set}\n\nYou also have ${others.length === 1 ? "this wake" : "these wakes"} still to come in ${wake.conversation.target}. Call off any you no longer need:\n${listed.join("\n")}`;
}

export function formatWakeCanceled(wake: WakeDto): string {
  if (wake.every !== undefined && wake.every !== null) {
    return `Called off wake ${wake.number}: @${wake.agent_handle} is no longer woken in ${wake.conversation.target} ${describeStoredEvery(wake.every)}.`;
  }
  return `Called off wake ${wake.number}: @${wake.agent_handle} is not woken in ${wake.conversation.target} at ${minute(wake.due_at)}.`;
}

export function formatWakes({ wakes }: WakesResponse, now: Date): string {
  if (wakes.length === 0) return "No wakes are set.";
  return wakes
    .map(
      (wake) =>
        `${wake.number}  @${wake.agent_handle} in ${wake.conversation.target} at ${minute(wake.due_at)}, ${fromNow(wake, now)}${thenEvery(wake)}\n${gutter(wake.reason)}`,
    )
    .join("\n");
}

/**
 * How to go on reading after a page. `--unread` goes on from the read position: right when the page moved it to
 * its end, or when the page did not go on from somewhere (the newest messages, or those before one). A page that
 * went on from the read position or from `--after` and did not move it over the page leaves `--unread` starting
 * before the page again: as when a session of the agent's looks at a conversation another session of its is woken
 * in, which moves nothing. Then the next page is the one after this.
 */
function readOn(target: string, lastShownSeq: number, lastReadSeq: number, lastSeq: number, wentOn: boolean): string {
  if (lastReadSeq >= lastShownSeq || !wentOn) {
    return lastReadSeq < lastSeq ? `\n\nRead up to ${lastReadSeq} of ${lastSeq}. \`pier read '${target}' --unread\` continues from there.` : "";
  }
  const stays = `\n\nYour read position stays at ${lastReadSeq} of ${lastSeq}, before this page (\`pier manual reading-and-sending\`).`;
  return lastShownSeq < lastSeq ? `${stays} \`pier read '${target}' --after ${lastShownSeq}\` continues after this page.` : stays;
}

/** `wentOn`: the page was asked for with `--unread` or `--after`, so it goes on from there. */
/**
 * A page of messages. Runs of returns of wakes are folded into one item each (`foldWakeReturns`), unless `fold` is
 * false, as around a message asked for by its number: that one is shown as it is.
 */
export function formatMessages(response: ReadMessagesResponse, wentOn = false, { fold = true }: { readonly fold?: boolean } = {}): string {
  const { conversation, messages, last_seq: lastSeq, last_read_seq: lastReadSeq } = response;
  const first = messages.at(0);
  const last = messages.at(-1);
  // A thread's replies are counted within it: called replies, so that no number reads as a message of the conversation above.
  const thread = threadOf(conversation);
  const noun = thread === undefined ? "message" : "reply";
  if (first === undefined || last === undefined) {
    return `${conversation.target}: nothing to show (${lastSeq} ${thread === undefined ? "messages" : "replies"}, read up to ${lastReadSeq}).`;
  }

  const range = first === last ? `${noun} ${first.conv_seq}` : `${thread === undefined ? "messages" : "replies"} ${first.conv_seq} to ${last.conv_seq}`;
  const unreadLeft = readOn(conversation.target, last.conv_seq, lastReadSeq, lastSeq, wentOn);
  const listed: ListedMessage<MessageDto>[] = fold ? foldWakeReturns(messages) : messages.map((message) => ({ message }));
  const shown = listed.map((item) =>
    item.returns === undefined ? formatMessage(item.message, thread) + threadLine(conversation, item.message) : formatWakeReturns(item.returns, thread),
  );
  return `${conversation.target}: ${range} of ${lastSeq}\n\n${shown.join("\n\n")}${unreadLeft}`;
}

/**
 * One reference, or with `group=place` one place, that refers to something: how to read it, who wrote it, the Doc's
 * title or that a Task was made from it, when, how many references the place holds, and its line.
 */
function formatRefSource(source: RefSourceDto): string {
  const who =
    source.kind === "task"
      ? "made from this message"
      : source.kind === "doc"
        ? `"${source.title ?? ""}"${source.line === undefined || source.count !== undefined ? "" : `  line ${source.line}`}`
        : `@${source.sender_handle ?? "?"}`;
  const notes = [
    ...(source.count !== undefined && source.count > 1 ? [`${source.count} times in ${source.conversation_target}`] : []),
    ...(source.made_from === true && source.kind !== "task" ? [`${source.conversation_target} was made from this message`] : []),
  ];
  const noted = notes.length === 0 ? "" : `  · ${notes.join(", ")}`;
  return `  ${source.ref}  ${who}  ${minute(source.at)}${noted}\n  ${QUOTE_GUTTER}${source.excerpt}`;
}

const placesWord = (count: number): string => (count === 1 ? "1 place" : `${count} places`);

/** After `pier read` of a Task, a Doc or a message: the places that refer to it (`group=place`), and how to list each reference. */
export function formatRefsFooter({ ref, sources, total }: RefsResponse): string {
  if (total === 0) return `\n\nNothing refers to ${ref} yet.`;
  const left = total - sources.length;
  const more = left > 0 ? `\nAnd ${left} more ${left === 1 ? "place" : "places"}: pier read '${ref}' --refs lists each reference, the oldest last.` : "";
  return `\n\nReferenced in ${placesWord(total)}, latest first:\n${sources.map(formatRefSource).join("\n")}${more}`;
}

/** After `pier read <ref> --unread`: the places new since it last listed them (`group=place`); nothing when there are none. */
export function formatNewRefsFooter({ ref, sources, total }: RefsResponse): string {
  if (total === 0) return "";
  const left = total - sources.length;
  const more = left > 0 ? `\nAnd ${left} more ${left === 1 ? "place" : "places"}: pier read '${ref}' --refs lists each reference, the oldest last.` : "";
  return `\n\nNew references to ${ref} since you last read it, in ${placesWord(total)}, latest first:\n${sources.map(formatRefSource).join("\n")}${more}`;
}

/** `pier read <ref> --refs`: each reference to it. */
export function formatAllRefs({ ref, sources, total }: RefsResponse): string {
  if (total === 0) return `Nothing refers to ${ref} yet.`;
  return `${ref} is referred to ${total === 1 ? "once" : `${total} times`}, newest first:\n${sources.map(formatRefSource).join("\n")}`;
}

/** Under the message of a channel or a direct conversation that has a thread: how many replies, and how to read them. */
function threadLine(conversation: ReadMessagesResponse["conversation"], message: MessageDto): string {
  const replies = message.thread_replies;
  if (replies === undefined || (conversation.kind !== "channel" && conversation.kind !== "private" && conversation.kind !== "dm")) return "";
  return `\n  └ ${replies} ${replies === 1 ? "reply" : "replies"} in thread: pier read '${conversation.target}:${message.conv_seq}'`;
}

const padEndWidth = (text: string, width: number): string => `${text}${" ".repeat(Math.max(0, width - textWidth(text)))}`;

/** Rows as columns, each as wide as its widest cell, two spaces apart. */
export function table(rows: readonly (readonly string[])[]): string {
  const widths = rows.reduce<number[]>(
    (widest, row) => row.map((cell, column) => Math.max(widest[column] ?? 0, textWidth(cell))),
    [],
  );
  return rows
    .map((row) =>
      row
        .map((cell, column) => padEndWidth(cell, widths[column] ?? 0))
        .join("  ")
        .trimEnd(),
    )
    .join("\n");
}

/** The Docs, with their lines that hold a word; then each message under the conversation it is in, and how to read on from it. */
export function formatSearch({ results, truncated, docs, docs_truncated: docsTruncated }: SearchResponse): string {
  if (results.length === 0 && docs.length === 0) return "Nothing matches.";
  const sections: string[] = [];
  if (docs.length > 0) {
    const found = docs.map(({ doc, lines }) => [`${doc.ref}  ${doc.title}  (version ${doc.version})`, ...lines.map((line) => QUOTE_GUTTER + line)].join("\n"));
    const more = docsTruncated ? "\nMore Docs match." : "";
    sections.push(`${found.join("\n\n")}${more}\n\n\`pier doc show D-<n>\` shows a Doc.`);
  }
  if (results.length > 0) {
    const found = results.map(({ conversation, message }) => `${conversation.target}\n${formatMessage(message, threadOf(conversation))}`).join("\n\n");
    const best = results[0];
    const more = truncated ? "\n\nMore messages match." : "";
    const around = best === undefined ? "" : `\n\n\`pier read '${best.conversation.target}' --after ${best.message.conv_seq - 1}\` reads on from a message.`;
    sections.push(`${found}${more}${around}`);
  }
  const narrow = truncated || docsTruncated ? "\n\nTo see fewer, add words or narrow it with --in; to see more, raise --limit." : "";
  return `${sections.join("\n\n")}${narrow}`;
}

/** Everything a Task asks now, or, from a server that lists none, the one thing it says it asks. */
const asksOf = (task: TaskDto): readonly (TaskAskDto | TaskDto)[] => (task.asks === undefined || task.asks.length === 0 ? [task] : task.asks);

/** How one of the things a Task asks is named: `T-42`, and `T-42:12` when it asks several. */
const askRef = (task: TaskDto, ask: TaskAskDto | TaskDto): string =>
  (task.asks ?? []).length > 1 && "waiting_seq" in ask && ask.waiting_seq !== null ? `${task.ref}:${ask.waiting_seq}` : task.ref;

/**
 * `pier inbox`: conversations with something unread, and the Tasks that wait for the caller's answer or approval.
 * `owed`: the entries are an agent's, only those where it owes a response (T-1262), so none does not mean nothing is new.
 * `me`: the caller's handle, by which the questions of a Task that asks several are told apart.
 */
export function formatInbox(
  response: Pick<InboxResponse, "entries"> & { readonly waiting_on_you?: readonly TaskDto[] },
  { owed = false, me }: { readonly owed?: boolean; readonly me?: string | undefined } = {},
): string {
  const waiting = response.waiting_on_you ?? [];
  const asked =
    waiting.length === 0
      ? ""
      : `Waiting on you:\n${table(
          waiting.flatMap((task) =>
            asksOf(task)
              .filter((ask) => me === undefined || ask.waiting_for === me || ask.waiting_for === null)
              .map((ask) => [`  ${askRef(task, ask)}`, WAITING_FOR[ask.waiting_on ?? "answer"], ask.waiting_note ?? task.title]),
          ),
        )}\n\n`;
  if (response.entries.length === 0 && owed) {
    return `${asked}No ${asked === "" ? "" : "other "}unread conversation waits on you. \`pier inbox --all\` lists every one with something new.`;
  }
  if (response.entries.length === 0) return `${asked}${asked === "" ? "Nothing new." : "Nothing else new."}`;
  return asked + table(
    response.entries.map((entry) => [
      entry.conversation.kind === "thread" ? `thread ${entry.conversation.target}` : entry.conversation.target,
      `${entry.unread}${entry.unread_capped ? "+" : ""} unread`,
      entry.mentioned ? "mentions you" : "",
    ]),
  );
}

export function formatChannels(response: ChannelsResponse): string {
  if (response.channels.length === 0) return "No channels.";
  return table(
    response.channels.map((channel) => [
      channel.target,
      channel.kind === "private" ? "private" : "",
      channel.member ? "joined" : "",
      channel.watching_count === undefined || channel.standby_count === undefined || channel.watching_count + channel.standby_count === 0
        ? ""
        : `${channel.watching_count} watching, ${channel.standby_count} on standby`,
      channel.guide === undefined || channel.guide === null ? "" : `guide ${channel.guide.doc}`,
    ]),
  );
}

/** `pier channels rename`: what the channel is called now, and that its old names still work. */
export function formatRenamed(response: RenameChannelResponse): string {
  const { name, former_names: former } = response.channel;
  const old = former.at(-1);
  return old === undefined
    ? `The channel is #${name} now.`
    : `#${old} is #${name} now. '#${old}' and '#${old}:<number>' still name it while it is open.`;
}

/** `pier watch`: whether the one it was for now watches the channel, or follows the thread. */
export function formatWatch(response: WatchResponse): string {
  const thread = response.target.includes(":");
  if (thread) {
    return response.watching
      ? `@${response.handle} follows ${response.target}: its replies wake an agent, and reach the inbox.`
      : `@${response.handle} no longer follows ${response.target}: only a mention there wakes an agent. A mention, or writing there, follows it again.`;
  }
  return response.watching
    ? `@${response.handle} watches ${response.target}: a person's new message there wakes it.`
    : `@${response.handle} is on standby in ${response.target}: a mention, a Task, or a reply in a thread it follows wakes it there.`;
}

/** `pier guide`: the channel's guide now. */
export function formatGuide(response: ChannelGuideResponse): string {
  if (response.guide === null) return `${response.channel} has no guide.`;
  const { doc, version, title } = response.guide;
  return `${response.channel} has ${doc} (version ${version}) as its guide: an agent's new session there is shown it.\n${QUOTE_GUTTER}${title}`;
}

const KIND = { human: "person", agent: "agent" } as const;
/** A renamed agent's old handles, which still name it; without the one it has now, which it may have had before too. */
const formerly = ({ handle, former_handles }: ActorsResponse["actors"][number]): string => ((former_handles ?? []).some((old) => old !== handle) ? `formerly ${(former_handles ?? []).filter((old) => old !== handle).map((old) => `@${old}`).join(", ")}` : "");

/** `pier actors`: who is here. What an agent is for is its owner's text, so it is set off like message text. */
export function formatActors({ actors }: ActorsResponse): string {
  if (actors.length === 0) return "Nobody is here.";
  // The role says who can help with channels: owners, and agents an owner made admins. Older servers send none.
  const rows = table(
    actors.map((actor) => [`@${actor.handle}`, KIND[actor.kind], actor.display_name, actor.runtime ?? "", actor.role === "member" ? "" : (actor.role ?? ""), formerly(actor)]),
  ).split("\n");
  return actors
    .flatMap((actor, index) => [
      rows[index] ?? "",
      // A server older than this command sends no description.
      ...(actor.description == null || actor.description.trim() === "" ? [] : actor.description.trim().split("\n").map((line) => QUOTE_GUTTER + line)),
    ])
    .join("\n");
}

/** `pier channels create`: the channel made, and who is in it. */
export function formatCreatedChannel({ channel }: CreateChannelResponse): string {
  return `Created ${channel.private ? "private " : ""}#${channel.name}, with ${channel.members.map((handle) => `@${handle}`).join(", ")} in it.`;
}

/** `pier channels add` and `remove`: what changed. A server older than these commands says only who is in it. */
export function formatMembership(response: ChannelMembershipResponse): string {
  const channel = response.channel ?? "the channel";
  const lines: string[] = [];
  if (response.added !== undefined && response.added.length > 0) lines.push(`Added ${handles(response.added)} to ${channel}.`);
  if (response.already_in !== undefined && response.already_in.length > 0) lines.push(`Already in ${channel}: ${handles(response.already_in)}.`);
  if (response.removed !== undefined) lines.push(`@${response.removed} is no longer in ${channel}.`);
  if (response.members === null) lines.push(`You no longer see who is in ${channel}.`);
  else if (lines.length === 0) lines.push(formatMembers({ members: response.members }));
  return lines.join("\n");
}

/** `pier members`: who is in a channel, its admins first. */
export function formatMembers({ members }: ChannelMembersResponse): string {
  if (members.length === 0) return "Nobody is in it.";
  return table(members.map((member) => [`@${member.handle}`, KIND[member.kind], member.display_name ?? "", member.role === "admin" ? "admin" : ""]));
}

/**
 * Who sees a Task or Doc with this Home, as a sentence about "it". Read from what the server answered, never
 * from what was asked for: the server decides the Home that is left out.
 */
export function audienceOf(home: ConversationDto | null): string {
  if (home === null) return "Everyone here sees it.";
  if (home.kind === "dm") return `Only you and ${home.target} see it.`;
  if (home.kind === "private") return `Only those in ${home.target} see it.`;
  // Anything else an actor can name as a Home is a public channel.
  return `Everyone here sees it: its Home, ${home.target}, is a public channel.`;
}

/**
 * The line a new Task or Doc is shown with: who sees it, and, when nobody chose that, where it came from and
 * how to choose. `inherited`: made in a Run with neither a Home nor everyone named.
 */
export function formatAudience(what: "Task" | "Doc", home: ConversationDto | null, inherited: boolean): string {
  const whence =
    inherited && home !== null
      ? ` A ${what} made in a session gets the Home of the conversation the session is in; --home <target> names another, --everyone none.`
      : "";
  return `${audienceOf(home)}${whence}`;
}

/**
 * What a Run at work is doing and how long since its runtime last reported:
 * seconds under one minute (`12 s ago`), `no activity for N min` from one minute on.
 * Undefined for an idle Run or when neither summary nor timestamp was reported.
 */
export function formatRunActivity(
  run: {
    readonly status: ActiveRunStatus;
    readonly activity?: string | null | undefined;
    readonly last_activity_at?: string | null | undefined;
  },
  now: Date = new Date(),
): string | undefined {
  if (run.status === "idle") return undefined;
  const summary = run.activity ?? null;
  const age = runActivityAge(run.last_activity_at ?? null, now);
  if (summary === null && age === undefined) return undefined;
  if (summary !== null && age !== undefined) return `${summary} (${age})`;
  return summary ?? age;
}

function runActivityAge(lastActivityAt: string | null, now: Date): string | undefined {
  if (lastActivityAt === null) return undefined;
  const parsed = Date.parse(lastActivityAt);
  if (Number.isNaN(parsed)) return undefined;
  const seconds = Math.max(0, Math.floor((now.getTime() - parsed) / 1_000));
  if (seconds < 60) return `${seconds} s ago`;
  return `no activity for ${Math.floor(seconds / 60)} min`;
}

export function formatRuns(response: RunsResponse, now: Date = new Date()): string {
  // Accounts waiting for a limit have no live Run, so they are said apart. A server older than this says none.
  const limits = (response.limits ?? []).map((limit) => formatCredentialLimit(limit, minute));
  const atWork = response.runs.length === 0 ? "No agent is at work." : runsTable(response, now);
  return [atWork, ...formatLivePanelRuns(response.panels, now), ...limits, ...queuedTable(response)].join("\n");
}

/** What needs an agent but has no Run yet, and why: `@pick  queued  in T-8  since …  no slot for Tasks is free …`. */
function queuedTable(response: RunsResponse): string[] {
  const queued = response.queued ?? [];
  if (queued.length === 0) return [];
  const rows = queued.map((wake) => {
    const heldBy = wake.held_by.flatMap((id) => {
      const run = response.runs.find((candidate) => candidate.id === id);
      return run === undefined ? [] : [{ agent_handle: run.agent_handle, target: run.conversation?.target ?? null }];
    });
    return [
      `@${wake.agent_handle}`,
      "queued",
      wake.conversation === null ? "(a conversation you cannot see)" : `in ${wake.conversation.target}`,
      `since ${minute(wake.since)}`,
      formatWakeWait(wake, heldBy, minute),
    ];
  });
  return ["", "Waiting for a Run:", table(rows)];
}

function runsTable(response: RunsResponse, now: Date): string {
  const rows = table(
    response.runs.map((run) => [
      `@${run.agent_handle}`,
      run.status,
      run.conversation === null ? "(a conversation you cannot see)" : `in ${run.conversation.target}`,
      `on ${run.runner_name}`,
      `since ${minute(run.started_at)}`,
      run.id,
    ]),
  ).split("\n");
  return response.runs
    .flatMap((run, index) => {
      const activity = run.conversation === null ? undefined : formatRunActivity(run, now);
      return [rows[index] ?? "", ...(activity === undefined ? [] : [`  ${activity}`])];
    })
    .join("\n");
}

/** A side question's answer as it stands; the CLI waits until it is no longer pending. */
export function formatSideAnswer(asked: SideQuestionDto): string {
  if (asked.status === "pending") return `Asked; no answer yet (question ${asked.id}).`;
  if (asked.status === "answered" && asked.answer !== undefined) {
    return asked.truncated === true ? `${asked.answer}\n[Cut short: the answer was longer than ${SIDE_QUESTION_LIMITS.answerLength} characters.]` : asked.answer;
  }
  const why = asked.reason ?? "No reason was given.";
  return asked.status === "answered" ? `The answer is no longer kept. ${why}` : `No answer${asked.status === "timed_out" ? " in time" : ""}. ${why}`;
}

const gutter = (text: string): string =>
  text
    .split("\n")
    .map((line) => QUOTE_GUTTER + line)
    .join("\n");

/** One transcript entry: a line saying what it is, then its text set off with a gutter. */
export function formatLogEntry(entry: RunLogEntry): string {
  const head = `${entry.at.slice(11, 19)}${entry.sub_agent === undefined ? "" : ` [${entry.sub_agent}]`}`;
  switch (entry.kind) {
    case "input":
      return `${head} given\n${gutter(entry.text)}`;
    case "text":
      return `${head} said\n${gutter(entry.text)}`;
    case "reasoning":
      return `${head} thought\n${gutter(entry.text)}`;
    case "tool": {
      const verdict = entry.ok === undefined ? "" : entry.ok ? "  ok" : "  failed";
      const exit = entry.exit_code === undefined ? "" : `  (exit ${entry.exit_code ?? "unknown"})`;
      const body = [entry.input === undefined ? [] : [gutter(entry.input)], entry.output === undefined ? [] : [gutter(`→ ${entry.output}`)]].flat();
      return [`${head} ran ${entry.tool}${verdict}${exit}`, ...body].join("\n");
    }
    case "turn_ended":
      return `${head} turn ended: ${entry.outcome}${entry.reason === undefined ? "" : `\n${gutter(entry.reason)}`}`;
    case "compacted":
      return `${head} context compacted`;
    case "exited":
      return `${head} runtime exited (code ${entry.code ?? "none"})`;
  }
}

export function formatRunLogs({ run_id: runId, first, entries, total }: RunLogsResponse): string {
  if (total === 0) return `Run ${runId} has no transcript on its machine.`;
  const shown = entries.map(formatLogEntry).join("\n\n");
  const last = first + entries.length;
  const earlier = first > 0 ? `Entries ${first + 1}–${last} of ${total}; \`--after ${Math.max(0, first - entries.length)}\` shows earlier ones.\n\n` : "";
  const later = last < total ? `\n\nEntries ${first + 1}–${last} of ${total}; \`--after ${last}\` shows the rest.` : "";
  return `${earlier}${shown}${later}`;
}

const WAITING_FOR = { answer: "an answer", approval: "approval", external: "something outside Pier" } as const;

/** `in progress`, `waiting for an answer`, `todo (held up)`: how far a Task is. */
export function taskState(task: TaskDto): string {
  const status =
    task.status === "waiting" && task.waiting_on !== null
      ? `waiting for ${asksOf(task).map((ask) => `${WAITING_FOR[ask.waiting_on ?? "answer"]}${ask.waiting_for === null ? "" : ` from @${ask.waiting_for}`}`).join(" and ")}`
      : task.status.replace("_", " ");
  return `${status}${task.blocked && task.status !== "done" && task.status !== "canceled" ? " (held up)" : ""}`;
}

export function formatTasks(response: TasksResponse): string {
  if (response.tasks.length === 0) return "No Tasks.";
  const more = response.truncated ? "\n\nThere are more. Narrow the list with --status, --mine or --label." : "";
  return (
    table(
      response.tasks.map((task) => [
        task.ref,
        taskState(task),
        task.assignee === null ? "" : `@${task.assignee}`,
        task.home === null ? "" : task.home.target,
        task.title,
      ]),
    ) + more
  );
}

/** One thing a Task asks, or what else it waits for. `named` when it asks several: what an answer to this one names. */
function askLines(ask: TaskAskDto | TaskDto, named: string | undefined): string[] {
  return [
    ...(named === undefined ? [] : [`  ${named.padEnd(10)}  ${WAITING_FOR[ask.waiting_on ?? "answer"]}${ask.waiting_for === null ? "" : ` from @${ask.waiting_for}`}`]),
    ...(ask.waiting_note === null ? [] : [`  waits for   ${ask.waiting_note}`]),
    ...((ask.waiting_options ?? []).length === 0
      ? []
      : [`  options     ${(ask.waiting_options ?? []).map((option) => `"${option.text}"${option.decision === undefined ? "" : ` (${option.decision === "approved" ? "approves" : "declines"})`}`).join(", ")}`]),
    ...((ask.waiting_questions ?? []).length === 0 ? [] : ["  questions", ...waitingQuestionLines(ask.waiting_questions ?? []).map((line) => `    ${line}`)]),
    ...(ask.waiting_since === null ? [] : [`  asked       ${minute(ask.waiting_since)}`]),
    ...(ask.waiting_later_until == null || ask.waiting_for === null
      ? []
      : [ask.waiting_later_until === SOMEDAY
        ? `  later       @${ask.waiting_for} chose Someday with no reminder. Asking anew brings it back.`
        : `  later       @${ask.waiting_for} put it off until ${minute(ask.waiting_later_until)}. Asking anew brings it back.`]),
  ];
}

/** One Task in full. Text that people wrote is set off like message text. */
export function formatTask(task: TaskDto, now: Date = new Date()): string {
  const activeRun = task.active_run ?? null;
  const activity = activeRun === null ? undefined : formatRunActivity(activeRun, now);
  const activeWho = activeRun !== null && activeRun.agent_handle !== task.assignee ? `@${activeRun.agent_handle}: ` : "";
  const queued = task.queued_wake ?? null;
  const nowLine =
    activeRun === null
      ? queued === null
        ? []
        : [`  now         @${queued.agent_handle} waits for a Run since ${minute(queued.since)}: ${formatWakeWait({ ...queued, runner_name: null }, [], minute)}`]
      : activity !== undefined
        ? [`  now         ${activeWho}${activity}`]
        : [`  now         @${activeRun.agent_handle} (${activeRun.status})`];
  const lines = [
    `${task.ref}  ${task.title}`,
    `  status      ${taskState(task)}`,
    ...nowLine,
    ...formatTaskActivePanel(task.active_panel),
    ...asksOf(task).flatMap((ask) => askLines(ask, askRef(task, ask) === task.ref ? undefined : askRef(task, ask))),
    `  assignee    ${task.assignee === null ? "nobody" : `@${task.assignee}`}`,
    `  home        ${task.home === null ? "none: everyone sees it" : task.home.target}`,
    `  created     ${minute(task.created_at)} by @${task.created_by}`,
    ...(Object.keys(task.labels).length === 0
      ? []
      : [`  labels      ${Object.entries(task.labels).map(([name, value]) => `${name}=${value}`).join(" ")}`]),
    ...(task.depends_on.length === 0
      ? []
      : [
          "  needs first",
          ...task.depends_on.map((other) => `    ${other.ref}  ${other.status.replace("_", " ")}  ${other.title ?? "(a Task you cannot see)"}`),
        ]),
    ...(task.result === null ? [] : ["  result", ...task.result.summary.split("\n").map((line) => `  │ ${line}`)]),
    ...(task.merged_prs ?? []).map((pr) => `  merged      ${pr.repo}#${pr.number} ${pr.merge_commit.slice(0, 7)} ${pr.url}`),
    ...(task.decisions.length === 0
      ? []
      : [
          "  decisions",
          ...task.decisions.flatMap((each) => [
            `    ${minute(each.decided_at)} @${each.decided_by} ${each.decision}${each.requested_by === null ? "" : ` what @${each.requested_by} asked`}`,
            ...(each.request === null ? [] : each.request.split("\n").map((line) => `    │ ${line}`)),
            ...(each.note === null ? [] : [`    ${each.decision === "approved" ? "note" : "reason"}: ${each.note}`]),
          ]),
        ]),
    ...task.workspaces.map((workspace) => `  workspace   ${workspace.path} (branch ${workspace.branch} of ${workspace.repo_path})`),
    `  workroom    pier read ${task.ref}`,
  ];
  return lines.join("\n");
}

/** What `pier task workspace` answers: where to work, its state, and its AGENTS.md, which no runtime loads by itself. */
export const formatTaskWorkspace = (response: TaskWorkspaceResponse, guide?: string): string =>
  guide === undefined ? workspaceState(response) : `${workspaceState(response)}\nRead ${guide} before editing this worktree.`;

function workspaceState({ task_ref: ref, workspace, created, setup, started_from: start, setup_skipped: skipped }: TaskWorkspaceResponse): string {
  const at = start === undefined || start === null ? "" : `${start.commit.slice(0, 10)} ${start.subject}`;
  const where = [
    `${ref} works in ${workspace.path}`,
    `  branch      ${workspace.branch}`,
    `  repository  ${workspace.repo_path}`,
    // A daemon older than this command does not say where the branch starts.
    ...(start === undefined || start === null
      ? []
      : start.from === "branch"
        ? [`  continues   at ${at}: the branch was there already, and is as it was left`]
        : [`  starts at   ${start.from === "remote" ? `${start.name}, fetched just now` : "the main checkout's HEAD"}: ${at}`]),
    "",
  ];
  if (!created) return [...where, `${ref} had this worktree already. It is as it was left.`].join("\n");

  const notes = [
    ...(start?.remote_skipped == null
      ? []
      : [`The branch does not start at the remote's default branch: ${start.remote_skipped}. The main checkout may be behind the remote: compare before you build on it.`]),
    ...(start === undefined || start === null || start.local_ahead === 0
      ? []
      : [
          `The main checkout has ${start.local_ahead === 1 ? "1 commit" : `${start.local_ahead} commits`} that ${start.name} does not have. ${start.local_ahead === 1 ? "It is" : "They are"} not in this branch.`,
        ]),
  ];
  const fresh = "It is a new checkout: it holds what git tracks and nothing else, so no installed dependencies and no untracked files such as .env.";
  if (setup === null) return [...where, ...notes, fresh, ...(skipped == null ? [] : [`The repository's setup was not run: ${skipped}.`])].join("\n");
  const output = setup.output === "" ? [] : ["Its output ended with:", ...setup.output.split("\n").map((line) => `  │ ${line}`)];
  return [
    ...where,
    ...notes,
    fresh,
    setup.exit_code === 0
      ? "The repository's .pier/worktree-setup ran in it and succeeded."
      : `The repository's .pier/worktree-setup ran in it and ${
          setup.exit_code === null ? "was stopped before it finished" : `failed with exit status ${setup.exit_code}`
        }. The worktree is there all the same.`,
    ...(setup.exit_code === 0 ? [] : output),
  ].join("\n");
}

/** A Doc's text, each line in a gutter; with `blame`, each block's gutter names who last changed it. */
const docHeader = ({ doc }: DocContentResponse): string =>
  `${doc.ref}  ${doc.title}  (version ${doc.version}, ${doc.status}${doc.home === null ? "" : `, home ${doc.home.target}`}${
    doc.folder == null ? "" : `, in ${doc.folder}/`
  })`;

const docGutter = (text: string): string => text.split("\n").map((line) => `│ ${line}`).join("\n");

/** The Doc's text from `start` to `end` with a gutter, or with who last changed each block in front of it. */
function docText({ content, blocks }: DocContentResponse, blame: boolean, start = 0, end = content.length): string {
  const whole = start === 0 && end === content.length;
  if (!blame) return docGutter(whole ? content : content.slice(start, end).trimEnd());
  const shown = blocks.filter((block) => block.start < end && block.end > start);
  const width = Math.max(...shown.map((block) => `@${block.author} v${block.version}`.length));
  const lines = shown.flatMap((block) => {
    const who = `@${block.author} v${block.version}`;
    return content
      .slice(Math.max(block.start, start), Math.min(block.end, end))
      .replace(/\n$/, "")
      .split("\n")
      .map((line, index) => `${(index === 0 ? who : "").padEnd(width)} │ ${line}`);
  });
  // Blank lines that end the part are no part of what is read.
  if (!whole) while (lines.length > 0 && /^\s*│ \s*$/.test(lines.at(-1)!)) lines.pop();
  return lines.join("\n");
}

export function formatDoc(response: DocContentResponse, blame: boolean): string {
  if (response.content === "") return `${docHeader(response)}\n\nThe Doc is empty.`;
  return `${docHeader(response)}\n\n${docText(response, blame)}`;
}

/** How much of a Doc's opening `pier doc show --outline` prints: about 1,500 bytes of Chinese, 4,000 of English. */
export const OUTLINE_OPENING_TOKEN_LIMIT = 1_000;

/** The longest prefix of the text within the allowance, ending at a line end when one is in it. */
function openingWithin(text: string, tokenLimit: number): string {
  const end = lengthWithinTokens(text, tokenLimit);
  if (end >= text.length) return text;
  const lineEnd = text.lastIndexOf("\n", end);
  return text.slice(0, lineEnd > 0 ? lineEnd : end).trimEnd();
}

const threadsLine = (ref: string, threads: number): string[] =>
  threads === 0 ? [] : ["", `${threads} open comment ${threads === 1 ? "thread" : "threads"} on this Doc: pier doc comments ${ref}`];

/**
 * `pier doc show D-n --outline`: the opening and the numbered sections. A Doc without sections is its opening
 * whole: only its first paragraph is printed, and where to read the rest.
 */
export function formatDocOutline(response: DocContentResponse, threads: number): string {
  const { doc, content } = response;
  if (content.trim() === "") return `${docHeader(response)}\n\nThe Doc is empty.`;
  const { opening, sections } = docStructure(content);
  const lines = [docHeader(response), ""];
  if (sections.length === 0) {
    const paragraph = openingWithin(opening.split(/\n[ \t]*\n/)[0] ?? "", OUTLINE_OPENING_TOKEN_LIMIT);
    const total = content.trimEnd().split("\n").length;
    lines.push(docGutter(paragraph), "", `No sections: pier doc show ${doc.ref} prints it whole (${total} ${total === 1 ? "line" : "lines"}).`);
    return [...lines, ...threadsLine(doc.ref, threads)].join("\n");
  }
  if (opening !== "") {
    const shown = openingWithin(opening, OUTLINE_OPENING_TOKEN_LIMIT);
    lines.push(docGutter(shown), ...(shown.length < opening.length ? [`[The opening goes on: pier doc show ${doc.ref}]`] : []), "");
  }
  const top = topLevelOf(sections);
  lines.push(`Sections, one at a time with pier doc show ${doc.ref} --section <n>:`, ...sections.map((section) => formatSectionLine(section, top)));
  return [...lines, ...threadsLine(doc.ref, threads)].join("\n");
}

/** `pier doc show D-n --section <n>`: where the section is, then its text as it is in the Doc, subsections included. */
export function formatDocSection(response: DocContentResponse, section: DocSection, blame: boolean, threads: number): string {
  const { sections } = docStructure(response.content);
  const within = sections.filter((outer) => outer.start < section.start && outer.end >= section.end && outer.level < section.level);
  const where = [`§${section.number} of ${sections.length}`, ...within.map((outer) => `in §${outer.number} ${outer.heading}`)].join(", ");
  return [docHeader(response), where, "", docText(response, blame, section.start, section.end), ...threadsLine(response.doc.ref, threads)].join("\n");
}

/** What a reader is told when no one section has the name they gave: the candidates, or the whole outline. */
export function formatSectionNotFound(ref: string, name: string, content: string, candidates: readonly DocSection[]): string {
  const { sections } = docStructure(content);
  if (sections.length === 0) return `${ref} has no sections: pier doc show ${ref} prints it whole.`;
  const top = topLevelOf(sections);
  const listed = candidates.length > 0 ? candidates : sections;
  const said = candidates.length > 0 ? `"${name}" names more than one section of ${ref}; give its number:` : `${ref} has no section "${name}". Its sections:`;
  return [said, ...listed.map((section) => formatSectionLine(section, top))].join("\n");
}

const REFUSAL: Record<RefusedDocEdit["reason"], string> = {
  not_found: "its --old is not in the Doc",
  ambiguous: "its --old occurs more than once; quote more of the text around it",
  unchanged: "its --new is the same as its --old",
};

export function formatRefusedEdits(refused: readonly RefusedDocEdit[]): string {
  return refused.map((edit) => `Edit ${edit.index + 1} was refused: ${REFUSAL[edit.reason]}.`).join(" ");
}

export function formatDocEdit({ doc, applied, refused }: EditDocResponse): string {
  const made = `${doc.ref} is now version ${doc.version}: ${applied} ${applied === 1 ? "edit" : "edits"} applied.`;
  return refused.length === 0 ? made : `${made} ${formatRefusedEdits(refused)}`;
}

const quoted = (text: string): string[] => (text === "" ? ["  (nothing)"] : text.split("\n").map((line) => `  │ ${line}`));
const handles = (authors: readonly string[]): string => authors.map((author) => `@${author}`).join(", ");

export function formatDocSubmission({ doc, changed, merged, kept }: SubmitDocResponse): string {
  if (!changed) return `${doc.ref} already reads like that: nothing changed (version ${doc.version}).`;
  const lines = [`${doc.ref} is now version ${doc.version}.${merged ? " Changes others made since your base were merged in." : ""}`];
  for (const block of kept) {
    lines.push("", `Kept as ${handles(block.authors)} wrote it:`, ...quoted(block.text), "where your text had:", ...quoted(block.yours));
  }
  return lines.join("\n");
}

export function formatDocConflicts(refusal: { readonly error: { readonly message: string } } & DocConflictDetails): string {
  return [
    `Nothing changed. ${refusal.error.message}`,
    ...refusal.conflicts.flatMap((conflict) => [
      "",
      "It was:",
      ...quoted(conflict.base),
      `${handles(conflict.their_authors)} made it:`,
      ...quoted(conflict.theirs),
      "Yours has:",
      ...quoted(conflict.yours),
    ]),
  ].join("\n");
}

export function formatOverwrites(refusal: { readonly error: { readonly message: string } } & OverwritesOthersDetails): string {
  return [
    `Nothing changed. ${refusal.error.message.replace("submit with keep_others", "add --keep-others")}`,
    ...refusal.overwrites.flatMap((block) => ["", `${handles(block.authors)} wrote:`, ...quoted(block.text), "Yours has:", ...quoted(block.yours)]),
  ].join("\n");
}

/** One comment: its number, who, what it is on, and its text in a gutter. */
export function formatComment(comment: DocCommentDto): string {
  const anchor = comment.anchor;
  const on =
    comment.reply_to !== null
      ? ""
      : anchor === null
        ? " on the whole Doc"
        : ` on "${anchor.quote}"${anchor.heading === null ? "" : ` (under ${anchor.heading})`}${
            anchor.changed_in_version === null ? "" : `, which changed in version ${anchor.changed_in_version}`
          }`;
  const state = [
    ...(comment.state === "draft" ? ["draft"] : []),
    ...(comment.resolved === null ? [] : [`resolved by @${comment.resolved.by}`]),
  ];
  const indent = comment.reply_to === null ? "" : "  ";
  return [
    `${indent}[${comment.number}] @${comment.author}${on}${state.length === 0 ? "" : ` (${state.join(", ")})`}:`,
    ...comment.body.split("\n").map((line) => `${indent}  │ ${line}`),
  ].join("\n");
}

/** Threads, each with its replies under it; with `openOnly`, the threads not resolved, under a heading. */
export function formatComments(comments: readonly DocCommentDto[], { openOnly }: { readonly openOnly: boolean }): string {
  const closed = new Set(comments.filter((comment) => comment.reply_to === null && comment.resolved !== null).map((comment) => comment.number));
  const shown = openOnly ? comments.filter((comment) => !closed.has(comment.reply_to ?? comment.number)) : comments;
  if (shown.length === 0) return "";
  const threads = shown.filter((comment) => comment.reply_to === null).length;
  const body = shown.map(formatComment).join("\n");
  return openOnly ? `Open comments (${threads}):\n${body}` : body;
}
