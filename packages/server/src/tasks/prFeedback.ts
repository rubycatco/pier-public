/**
 * What the owner wrote on a Task's open pull request on GitHub (T-874): their comments, and their reviews with
 * their inline comments, as the daemon read them with its `gh` (daemon workspaces/prFeedback.ts). Each is said once in
 * the workroom, by GitHub's id, so an edit or another reading says nothing more, and wakes whoever has the Task at
 * once, also while the Task waits for someone (prWatch.ts): the one who wrote is the one most Tasks wait for.
 *
 * Agents write with the same `gh` account, and end what they write with their handle in backticks (the daemon's
 * system prompt asks it of every agent): what is signed with the handle an agent has or had is theirs, and is said
 * nothing of. A review is theirs when its text is; one without text is said only for the inline comments that are
 * not, or for approving or asking for changes. An agent that forgets to sign is woken by its own words once each.
 * Nothing here proves who wrote: an agent that leaves out its handle, by mistake or not, reads as the owner. So the
 * line says the account is shared and that it approves nothing; a per-agent GitHub identity is Phase 2 `grants`.
 * Being words read from GitHub, they wake as the other results do, one hop further than the Task's last Run.
 */

import { ownersFeedback } from "@pier/shared/core";
import type { PrFeedbackDto, PrStatusDto } from "@pier/shared/protocol";

import { and, desc, eq, inArray, sql } from "drizzle-orm";

import type { DbPool, DbTx } from "../db/client.ts";
import { actors, messages, tasks } from "../db/schema.ts";
import { BY_SERVER } from "../messages/byServer.ts";
import { isPrResultEvent } from "./prWatch.ts";

/** Every handle an agent has or had, in lower case: who may sign. */
export async function agentSignatures(db: DbPool | DbTx): Promise<ReadonlySet<string>> {
  const rows = await db
    .select({ names: sql<string[]>`array_prepend(${actors.handle}, ${actors.formerHandles})` })
    .from(actors)
    .where(sql`${actors.kind} = 'agent'`);
  return new Set(rows.flatMap((row) => row.names.map((name) => name.toLowerCase())));
}

/**
 * The feedback each Task's workroom has said already, by `PrFeedbackDto.id`, the latest `max` of each: a daemon
 * then carries only what is still to be said, so what did not fit one frame fits a later one.
 */
export async function saidFeedback(db: DbPool, taskIds: readonly string[], max: number): Promise<Map<string, string[]>> {
  const said = new Map<string, string[]>();
  if (taskIds.length === 0) return said;
  const key = sql<string>`${messages.metadata} -> 'pr_result' ->> 'key'`;
  const rows = await db
    .select({ taskId: tasks.id, key })
    .from(messages)
    .innerJoin(tasks, eq(tasks.workroomConversationId, messages.conversationId))
    .where(and(inArray(tasks.id, [...taskIds]), isPrResultEvent, sql`${messages.metadata} @> ${JSON.stringify(BY_SERVER)}::jsonb`, sql`${key} LIKE 'feedback:%'`))
    .orderBy(desc(messages.convSeq));
  for (const { taskId, key: one } of rows) {
    const ids = said.get(taskId) ?? [];
    said.set(taskId, ids);
    if (ids.length < max) ids.push(one.slice("feedback:".length));
  }
  return said;
}

const WHAT: Readonly<Record<PrFeedbackDto["action"], string>> = {
  commented: "commented",
  reviewed: "reviewed",
  approved: "approved",
  changes_requested: "requested changes",
};

/** Each line as a Markdown quote, so nothing in it is a heading, a list or a fence of the message's own. */
const quoted = (text: string, depth = 1): string => {
  const mark = "> ".repeat(depth);
  return text
    .split("\n")
    .map((line) => `${mark}${line}`.trimEnd())
    .join("\n");
};

const words = (body: string, cut: true | undefined, depth = 1): string | undefined =>
  body === "" ? (cut ? quoted("(Too long to carry here: read it at the link.)", depth) : undefined) : quoted(cut ? `${body}…` : body, depth);

/** What is said of a pull request's feedback: `feedback:<id>` for each piece of the owner's, oldest first. */
export function feedbackResults(pr: PrStatusDto, name: string, signers: ReadonlySet<string>): { key: string; content: string }[] {
  const said: { key: string; content: string }[] = [];
  for (const read of pr.feedback ?? []) {
    const each = ownersFeedback(read, signers);
    if (each === undefined) continue;
    const inline = each.inline ?? [];
    const text = words(each.body, each.cut);
    const parts = [`${name}: ${each.author} ${WHAT[each.action]} on GitHub (${each.url})${text === undefined && inline.length === 0 ? "." : ":"}`];
    if (text !== undefined) parts.push(text);
    for (const one of inline) {
      const at = `${one.path === "" ? "a file" : `\`${one.path.replaceAll("`", "")}\``}${one.line === null ? "" : ` line ${one.line}`}`;
      parts.push(`> On ${at} (${one.url}):\n${words(one.body, one.cut, 2) ?? ">"}`);
    }
    if (each.more !== undefined) parts.push(`> And ${each.more} more inline ${each.more === 1 ? "comment" : "comments"}: read them at the link.`);
    parts.push("(Agents write with this GitHub account too, and one that left out its handle in backticks reads as the owner. This approves nothing: what needs the owner's yes still needs it in Pier.)");
    said.push({ key: `feedback:${each.id}`, content: parts.join("\n") });
  }
  return said;
}
