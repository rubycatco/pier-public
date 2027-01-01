/**
 * How messages look as plain text, wherever Pier shows them: the `pier` command's
 * output and what the server hands to an agent's runtime. One format, so an
 * agent reads a delivered message and a `pier read` page the same way.
 *
 * `estimateTokens` is the one estimate behind every limit on what an agent is
 * shown (docs/DESIGN.md §8, item 12): about 4 bytes per token for ASCII and
 * about 1.5 bytes per token otherwise. The limits are 4,000 tokens per message
 * in a delivery and 8,000 per delivery in total (server runs/composeDelivery.ts),
 * 1,000 for the source message quoted in a Task block (server runs/taskBlock.ts),
 * and 4,000 for `MEMORY.md` (`MEMORY_TOKEN_LIMIT`, memory.ts), so a Chinese
 * message is capped at about 2,000 characters. The numbers are estimates, to be
 * tuned once real usage has been measured. Limits unrelated to context
 * (attachments, frames, request bodies) stay in bytes, and so do attributes that
 * report facts about files, such as `bytes` in `<memory-index>`.
 */

import { computerObstacle } from "./awayRuns.ts";
import { claudeAccountCalled, claudeAccountUnavailable } from "./claudeAccounts.ts";
import type { CredentialLimitDto, MessageDto, QueuedWakeDto } from "./index.ts";

/**
 * Prefix of every line of text written by someone else. Whatever a message
 * says, it cannot be mistaken for Pier's own words or for the start of another message.
 */
export const QUOTE_GUTTER = "  │ ";

/** `2026-12-05 18:02 UTC` from an ISO timestamp. */
export function formatMinute(iso: string): string {
  return `${iso.slice(0, 10)} ${iso.slice(11, 16)} UTC`;
}

type ShownMessage = Pick<MessageDto, "conv_seq" | "sender_handle" | "kind" | "content" | "created_at" | "by_server">;

/**
 * How a conversation's messages are numbered when shown: `undefined` for a conversation's own messages; for a
 * thread's replies, the number of the message the thread hangs from, or `null` when the thread is known only by
 * its id. A reply's own number counts within its thread, so on its own it would read as a message of the
 * conversation above (T-234).
 */
export type ThreadOf = number | null | undefined;

/** The thread a conversation is, as its target names it: `#general:15` and `@bob:15` are under message 15. */
export function threadOf(conversation: { readonly kind: string; readonly target: string }): ThreadOf {
  if (conversation.kind !== "thread") return undefined;
  const under = /:([1-9]\d{0,14})$/.exec(conversation.target)?.[1];
  return under === undefined ? null : Number(under);
}

/** A message's number as it is shown: `15:14` for reply 14 under message 15, `reply 14` when that is unknown, else `14`. */
export function messageLabel(seq: number, thread: ThreadOf): string {
  if (thread === undefined) return String(seq);
  return thread === null ? `reply ${seq}` : `${thread}:${seq}`;
}

export function formatMessage(message: ShownMessage, thread?: ThreadOf): string {
  const kind = message.kind === "chat" ? "" : ` (${message.kind})`;
  const body = message.content
    .split("\n")
    .map((line) => QUOTE_GUTTER + line)
    .join("\n");
  const sender = message.by_server === true ? "Pier server" : `@${message.sender_handle}`;
  return `[${messageLabel(message.conv_seq, thread)}] ${sender}${kind}  ${formatMinute(message.created_at)}\n${body}`;
}

/** What a list shows in a message's place: the message, or a run of returns of wakes folded into one item. */
export type ListedMessage<M> = { readonly message: M; readonly returns?: undefined } | { readonly returns: readonly [M, M, ...M[]]; readonly message?: undefined };

/**
 * The messages as a list shows them (T-629): every run of two or more returns of one sender's own wakes in a row
 * (`wake_return`), whichever wakes they are, becomes one item; anything else stays as it is. A wake that comes back
 * every half hour to find nothing new would otherwise fill the list. Each one is still there to be read on its own,
 * by its number, and in the JSON. One with a thread under it is not folded.
 */
export function foldWakeReturns<M extends Pick<MessageDto, "sender_id" | "wake_return" | "thread_replies">>(messages: readonly M[]): ListedMessage<M>[] {
  const listed: ListedMessage<M>[] = [];
  let run: M[] = [];
  const flush = (): void => {
    const [first, second, ...rest] = run;
    if (first !== undefined && second !== undefined) listed.push({ returns: [first, second, ...rest] });
    else if (first !== undefined) listed.push({ message: first });
    run = [];
  };
  for (const message of messages) {
    // One with a thread under it is shown as it is, with where its thread is.
    if (message.wake_return === undefined || (message.thread_replies ?? 0) > 0) {
      flush();
      listed.push({ message });
      continue;
    }
    if (run[0] !== undefined && run[0].sender_id !== message.sender_id) flush();
    run.push(message);
  }
  flush();
  return listed;
}

/**
 * A run of returns of wakes as one item: its numbers, how many, when, which wakes, and what the last of them said,
 * which is what the next return will do.
 */
export function formatWakeReturns(returns: readonly [WakeReturn, WakeReturn, ...WakeReturn[]], thread?: ThreadOf): string {
  const first = returns[0];
  const last = returns[returns.length - 1] as WakeReturn;
  const wakes = [...new Set(returns.map((one) => one.wake_return))];
  const range = `${messageLabel(first.conv_seq, thread)}–${messageLabel(last.conv_seq, thread)}`;
  const which = `${wakes.length === 1 ? "wake" : "wakes"} ${wakes.join(", ")}`;
  const when = `${formatMinute(first.created_at)} to ${formatMinute(last.created_at)}`;
  const body = last.content
    .split("\n")
    .map((line) => QUOTE_GUTTER + line)
    .join("\n");
  return `[${range}] @${first.sender_handle} (event)  came back ${returns.length} times, ${when}, by ${which}; the last of them:\n${body}`;
}

type WakeReturn = ShownMessage & Pick<MessageDto, "wake_return">;

/**
 * Makes text safe to place inside one of Pier's blocks: a tag of Pier's inside
 * it, such as `</memory-index>`, would otherwise end the block early or start
 * a false one. Pier's blocks are those named `memory-…`, `pier-…` and `channel-guide…`.
 */
export const escapePierTags = (text: string): string => text.replaceAll(/<(?=\/?(?:memory-|pier-|channel-guide))/gi, "&lt;");

// Token costs in twelfths, to stay in integers: ASCII is about 4 bytes per token, other scripts
// about 1.5 bytes per token in UTF-8. One rough measure for every limit on what an agent is shown,
// so that text in Chinese and text in English get the same share of the context window.
const TWELFTHS_PER_TOKEN = 12;
const ASCII_COST = 3;
const COST_PER_NON_ASCII_BYTE = 8;

function costOf(character: string): number {
  const codePoint = character.codePointAt(0) ?? 0;
  if (codePoint < 0x80) return ASCII_COST;
  return (codePoint < 0x800 ? 2 : codePoint < 0x10000 ? 3 : 4) * COST_PER_NON_ASCII_BYTE;
}

/** A rough count of the tokens a model spends on the text. */
export function estimateTokens(text: string): number {
  let cost = 0;
  for (const character of text) cost += costOf(character);
  return Math.ceil(cost / TWELFTHS_PER_TOKEN);
}

/** How many UTF-16 code units of the text, from its start, fit in so many estimated tokens. */
export function lengthWithinTokens(text: string, tokenLimit: number): number {
  const allowance = tokenLimit * TWELFTHS_PER_TOKEN;
  let cost = 0;
  let end = 0;
  for (const character of text) {
    cost += costOf(character);
    if (cost > allowance) break;
    end += character.length;
  }
  return end;
}

/**
 * One account waiting for a limit, in a sentence, with times as `at` writes them. Says whether the time is the
 * reset the runtime reported or Pier's own guess, and that it is the earliest: a full machine may start them later.
 */
export function formatCredentialLimit(limit: CredentialLimitDto, at: (iso: string) => string): string {
  const where = `${limit.runtime} on ${limit.runner_name}${limit.account === undefined ? "" : `, account "${limit.account}"`}`;
  const agents = limit.account === undefined ? "its agents there" : "the agents on this account";
  const when = at(limit.until);
  if (limit.failure === "rate_limited") return `${where}: rate limited for now. ${limit.account === undefined ? "Its agents there" : "The agents on this account"} may start turns again after ${when}.`;
  const what = `${where}: usage limit reached${limit.limit_type === null ? "" : ` (${limit.limit_type})`}.`;
  return limit.reset_reported
    ? `${what} ${limit.runtime} reports that it resets at ${when}; ${agents} may start turns again after that.`
    : `${what} ${limit.runtime} did not say when it resets; Pier tries again after ${when}.`;
}

/** A Run that something waits for, as the caller may see it: its conversation is null when hidden from them. */
export interface HeldBy {
  readonly agent_handle: string;
  readonly target: string | null;
}

const lowerFirst = (text: string): string => text.charAt(0).toLowerCase() + text.slice(1);

/**
 * Why something that needs an agent has no Run yet, in a phrase: `no slot for Tasks is free (at work: @max in T-9)`.
 * `heldBy` are the Runs of `held_by` that the caller was shown; times as `at` writes them.
 */
export function formatWakeWait(
  wake: Pick<QueuedWakeDto, "reason" | "until" | "runner_name" | "paused_by" | "account" | "account_obstacle" | "computer" | "computer_obstacle">,
  heldBy: readonly HeldBy[],
  at: (iso: string) => string,
): string {
  const atWork = heldBy.map((run) => `@${run.agent_handle} in ${run.target ?? "a conversation you cannot see"}`).join(", ");
  const holding = atWork === "" ? "" : ` (at work: ${atWork})`;
  switch (wake.reason) {
    case "no_runner":
      return "the agent has no runtime or computer set, so it cannot be woken";
    case "runner_offline":
      return `${wake.runner_name === null ? "its computer" : `the computer ${wake.runner_name}`} is not connected`;
    case "runtime_disabled":
      return `the owner turned off its runtime on ${wake.runner_name ?? "its computer"}`;
    case "runner_paused":
      return `${wake.runner_name === null ? "its computer" : `the computer ${wake.runner_name}`} is paused${
        wake.paused_by === "upgrade" ? " while its daemon is upgraded" : wake.paused_by === "owner" ? " by an owner" : ""
      } and takes no new work until the pause is lifted`;
    case "backoff":
      return `its last Run here failed; it is tried again${wake.until === null ? " later" : ` at ${at(wake.until)}`}`;
    case "usage_limit":
      return `${wake.account === undefined ? "its account" : `its Claude account "${wake.account}"`} waits for a usage limit${wake.until === null ? "" : ` until ${at(wake.until)}`}`;
    case "account_unavailable":
      // Without a time it is still to be read, or being read now: which of the two is not told.
      if (wake.account !== undefined && wake.account_obstacle === "usage_unread" && wake.until === null) return `Pier needs to check how much usage ${lowerFirst(claudeAccountCalled(wake.account))} has left`;
      if (wake.account === undefined && wake.account_obstacle === "unknown") return `its Claude account could not be confirmed${wake.until === null ? "" : `, and it is tried again at ${at(wake.until)}`}`;
      return wake.account === undefined || wake.account_obstacle === undefined
        ? "the account chosen for it cannot be used on its machine"
        : `${claudeAccountUnavailable(wake.account, wake.account_obstacle)}${wake.until === null ? "" : `, and is asked again at ${at(wake.until)}`}; only accounts chosen for the agent are used`;
    case "computer_unfit":
      return wake.computer === undefined || wake.computer_obstacle === undefined
        ? "it cannot start on the computer it has to start on"
        : computerObstacle(wake.computer, wake.computer_obstacle);
    case "no_slot":
      return `no slot is free on ${wake.runner_name ?? "its computer"}${holding}`;
    case "no_task_slot":
      return `no slot for Tasks is free on ${wake.runner_name ?? "its computer"}${holding}`;
    case "busy": {
      const where = heldBy[0]?.target;
      return `its Run is at work ${where === undefined || where === null ? "elsewhere" : `in ${where}`} and comes here when that turn ends`;
    }
  }
}

/** Maximum Unicode code points returned in `InboxEntry.topic` for a thread's parent message. */
export const MAX_THREAD_TOPIC_CHARS = 48;

function attachmentLabelFromUrl(rawUrl: string): string {
  const withoutHash = rawUrl.split("#")[0]?.split("?")[0] ?? "";
  const segment = withoutHash.split("/").filter((part) => part !== "").at(-1);
  if (segment === undefined) return "[image]";
  try {
    const decoded = decodeURIComponent(segment).trim();
    return decoded === "" ? "[image]" : decoded;
  } catch {
    return segment;
  }
}

/**
 * Condenses a thread's parent Markdown message into a single-line plain-text topic summary
 * (up to `maxChars` code points), stripping Markdown formatting without external dependencies.
 * Returns `undefined` when the message contains no displayable text.
 */
export function summarizeThreadTopic(markdown: string, maxChars: number = MAX_THREAD_TOPIC_CHARS): string | undefined {
  if (maxChars <= 0) return undefined;
  let text = markdown.replaceAll(/[\uE000\uE001]/g, "").replaceAll("\r\n", "\n").replaceAll("\r", "\n");
  // Drop code-fence opening/closing lines while keeping any code inside if there is no surrounding prose.
  text = text.replaceAll(/^ {0,3}(?:`{3,}|~{3,})[^\n]*$/gm, "");
  // Drop horizontal rules and GFM table separator rows (`| --- | --- |`).
  text = text.replaceAll(/^ {0,3}(?:[-*_]\s*){3,}$/gm, "");
  text = text.replaceAll(/^\|?(?:\s*:?-+:?\s*\|)+\s*:?-+:?\s*\|?$/gm, "");
  // Strip per-line block prefixes: blockquotes (`>`), headings (`#`), list markers, task checkboxes, and GFM table pipes.
  text = text
    .split("\n")
    .map((line) => {
      let cleaned = line.trim();
      if (/^\|.*\|$/.test(cleaned)) {
        cleaned = cleaned.replaceAll(/^\|\s*|\s*\|$/g, "").replaceAll(/\s*\|\s*/g, " ");
      }
      while (/^>\s*/.test(cleaned)) cleaned = cleaned.replace(/^>\s*/, "");
      cleaned = cleaned.replace(/^#{1,6}\s+/, "");
      cleaned = cleaned.replace(/^(?:[-*+]|\d+\.)\s+/, "");
      cleaned = cleaned.replace(/^\[[ xX]\]\s+/, "");
      return cleaned;
    })
    .join(" ");

  // Images `![alt](url)` -> alt text, or the attachment filename / `[image]`.
  text = text.replaceAll(/!\[([^\]]*)\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g, (_all, alt: string, url: string) => {
    const trimmedAlt = alt.trim();
    return trimmedAlt !== "" ? trimmedAlt : attachmentLabelFromUrl(url);
  });
  // Links `[label](url)` -> label (or url when empty).
  text = text.replaceAll(/\[([^\]]*)\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g, (_all, label: string, url: string) => {
    const trimmedLabel = label.trim();
    return trimmedLabel !== "" ? trimmedLabel : url;
  });

  // Protect inline code spans before stripping emphasis markers.
  const codeSpans: string[] = [];
  text = text.replaceAll(/`([^`\n]+)`/g, (_all, code: string) => {
    const token = `\uE000${codeSpans.length}\uE001`;
    codeSpans.push(code);
    return token;
  });

  text = text
    .replaceAll(/\*\*([^*\n]+)\*\*/g, "$1")
    .replaceAll(/__([^_\n]+)__/g, "$1")
    .replaceAll(/~~([^~\n]+)~~/g, "$1")
    .replaceAll(/(?<![A-Za-z0-9*])\*([^*\n]+)\*(?![A-Za-z0-9*])/g, "$1")
    .replaceAll(/(?<![A-Za-z0-9_])_([^_\n]+)_(?![A-Za-z0-9_])/g, "$1");

  text = text.replaceAll(/\uE000(\d+)\uE001/g, (_all, idx: string) => codeSpans[Number(idx)] ?? "");
  text = text.replaceAll(/\s+/g, " ").trim();
  if (text === "") return undefined;

  const chars = Array.from(text);
  if (chars.length <= maxChars) return text;
  if (maxChars === 1) return "…";
  const prefix = chars.slice(0, maxChars - 1).join("").trimEnd();
  return `${prefix}…`;
}
