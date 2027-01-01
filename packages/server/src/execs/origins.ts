/**
 * Whether a piece of material may be given to a model called with `pier exec` (D-385 §7.2). Two questions, asked of every
 * piece by itself, whether the server picked it or the agent named it:
 *
 * 1. May the agent that calls pass it on where it calls from? It sees it, and it has the same Home, or everyone sees it
 *    (`allowsScopedReference`), since the report is read there. Asked of the conversation it stands in and, of a report, of
 *    all that it was made from: its Task may have moved out of a private channel with it.
 * 2. May the runtime see where it comes from? Claude and Codex may. Any other only what the computer's owner lists for it:
 *    the channel its Home is and, of a Task, the repository that Task names. What cannot be told is not given. Asked of the
 *    conversation it stands in and of whatever it was made from (`sourcesOf`): written with another project's material in
 *    hand, a report is of that project too, wherever it was posted.
 */

import { eq, inArray } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";

import { EXEC_TRUSTED_RUNTIMES, TASK_REPO_LABEL, taskNumberOf, type ExecOriginDto, type ExecSourceDto } from "@pier/shared/protocol";

import type { DbPool, DbTx } from "../db/client.ts";
import { conversations, messages, tasks } from "../db/schema.ts";
import { allowsScopedReference, panelConclusionOf } from "../panels/materials.ts";
import { PASSED_REPLY_KEY } from "../runs/wake.ts";
import { PR_RESULT_KEY } from "../tasks/prWatch.ts";
import { REPO_PULL_KEY } from "../tasks/repoPulls.ts";

/** The conversation it was said or written in. */
export interface Place {
  readonly homeId: string | null;
  readonly homeKind: string | null;
  readonly homeName: string | null;
  readonly homeArchivedAt: Date | null;
  /** The `repo` label of the Task it is of: null when that Task has none, undefined when it is of no Task. */
  readonly repo: string | null | undefined;
}

/** A place; the repository whose code it tells of, by its remote; or a review, of which not all that was read is recorded. */
export type Origin = Place | { readonly code: string } | { readonly review: string };

/** Of what is not there any more. */
const NOWHERE: Place = { homeId: null, homeKind: null, homeName: null, homeArchivedAt: null, repo: undefined };

const parent = alias(conversations, "exec_origin_home");

/** Where what is said in each of these conversations comes from. A channel is its own Home, as a direct conversation is. */
export async function originsOf(db: DbPool | DbTx, conversationIds: readonly string[]): Promise<ReadonlyMap<string, Place>> {
  if (conversationIds.length === 0) return new Map();
  const rows = await db
    .select({
      id: conversations.id,
      kind: conversations.kind,
      name: conversations.name,
      archivedAt: conversations.archivedAt,
      parentId: parent.id,
      parentKind: parent.kind,
      parentName: parent.name,
      parentArchivedAt: parent.archivedAt,
      taskId: tasks.id,
      labels: tasks.labels,
    })
    .from(conversations)
    .leftJoin(parent, eq(parent.id, conversations.parentConversationId))
    .leftJoin(tasks, eq(tasks.workroomConversationId, conversations.id))
    .where(inArray(conversations.id, [...new Set(conversationIds)]));
  return new Map(
    rows.map((row) => {
      const within = row.kind === "thread" || row.kind === "task" || row.kind === "doc";
      const home = within
        ? { homeId: row.parentId, homeKind: row.parentKind, homeName: row.parentName, homeArchivedAt: row.parentArchivedAt }
        : { homeId: row.id, homeKind: row.kind, homeName: row.name, homeArchivedAt: row.archivedAt };
      return [row.id, { ...home, repo: row.taskId === null ? undefined : (row.labels?.[TASK_REPO_LABEL] ?? null) }];
    }),
  );
}

export const originDto = (origin: Origin): ExecOriginDto => (!("homeId" in origin) ? origin : { home: origin.homeId, ...(origin.repo === undefined ? {} : { repo: origin.repo }) });

/** Each once. */
export const distinctOrigins = (origins: readonly ExecOriginDto[]): ExecOriginDto[] =>
  [...new Map(origins.map((origin) => [JSON.stringify("home" in origin ? [origin.home, origin.repo ?? null, "repo" in origin] : origin), origin])).values()];

/** What an earlier call was given, as its record keeps it, with its Homes as they are now. One that is gone is of no Home. */
export async function originsKept(db: DbPool | DbTx, kept: readonly ExecOriginDto[]): Promise<Origin[]> {
  const homes = await originsOf(db, kept.flatMap((origin) => ("home" in origin ? (origin.home ?? []) : [])));
  return kept.map((origin) => {
    if (!("home" in origin)) return origin;
    const { home, repo } = origin;
    const { homeId, homeKind, homeName, homeArchivedAt } = homes.get(home ?? "") ?? { homeId: home, homeKind: null, homeName: null, homeArchivedAt: null };
    return { homeId, homeKind, homeName, homeArchivedAt, repo };
  });
}

/**
 * What these messages were made from besides being said where they stand. The server writes some from elsewhere:
 *
 * - what called models reported: from all that their call was given, the code they looked at included, and so is a picture
 *   that one of them made (`madeFrom` in madePictures.ts);
 * - the card of a review, or of what there was before reviews: its models read the Docs, Tasks and messages that were named
 *   there too, and which those were is not recorded;
 * - a reply passed to a Task: from the thread it was said in (messages/passToTask.ts);
 * - how a pull request stands and what is said on it: from its repository (tasks/prWatch.ts, tasks/repoPulls.ts);
 * - what a Task reports in a thread: from that Task (tasks/projection.ts).
 *
 * What an agent or a person writes counts as said where they write it, also when they retell something.
 */
export async function sourcesOf(db: DbPool | DbTx, said: readonly { readonly ref: string; readonly metadata: Readonly<Record<string, unknown>> }[]): Promise<Origin[]> {
  const sources: Origin[] = [];
  const kept: ExecOriginDto[] = [];
  const replies: string[] = [];
  const reporting: number[] = [];
  for (const { ref, metadata } of said) {
    const card = panelConclusionOf(metadata);
    if (card?.subject.kind === "exec") kept.push(...card.subject.origins);
    else if (card !== undefined) sources.push({ review: ref });
    const repo = textIn(metadata[PR_RESULT_KEY], "pr")?.replace(/#\d+$/u, "") ?? textIn(metadata[REPO_PULL_KEY], "repo");
    if (repo !== undefined) sources.push({ code: repo.toLowerCase() });
    const reply = textIn(metadata, PASSED_REPLY_KEY);
    if (reply !== undefined) replies.push(reply);
    const task = taskNumberOf(textIn(metadata, "task_ref") ?? "");
    if (task !== undefined) reporting.push(task);
  }
  sources.push(...(await originsKept(db, kept)));
  if (replies.length === 0 && reporting.length === 0) return sources;
  const saidIn = replies.length === 0 ? [] : await db.select({ id: messages.id, room: messages.conversationId }).from(messages).where(inArray(messages.id, replies));
  const workrooms = reporting.length === 0 ? [] : await db.select({ id: tasks.taskNumber, room: tasks.workroomConversationId }).from(tasks).where(inArray(tasks.taskNumber, reporting));
  const rooms = new Map<string | number, string>([...saidIn, ...workrooms].map(({ id, room }) => [id, room]));
  const places = await originsOf(db, [...rooms.values()]);
  return [...sources, ...[...replies, ...reporting].map((id) => places.get(rooms.get(id) ?? "") ?? NOWHERE)];
}

const textIn = (value: unknown, key: string): string | undefined => {
  const found = typeof value === "object" && value !== null ? (value as Readonly<Record<string, unknown>>)[key] : undefined;
  return typeof found === "string" ? found : undefined;
};

/** Why it may not be passed on where it is called from; undefined when it may. The agent is known to see it. Pier keeps no code from anyone who reads the report. */
export function whyNotHere(origin: Origin, calledFrom: Place): string | undefined {
  if (!("homeId" in origin)) return undefined;
  if (allowsScopedReference(calledFrom.homeId, origin.homeId, origin.homeKind, origin.homeArchivedAt)) return undefined;
  return origin.homeKind === "dm" ? "it was said in a direct conversation" : "not everyone who reads the report could see it";
}

/** Why the runtime may not be given it, by what the computer's owner lists for it there; undefined when it may. */
export function whyNotFor(runtime: string, origin: Origin, listed: readonly ExecSourceDto[]): string | undefined {
  if (EXEC_TRUSTED_RUNTIMES.includes(runtime)) return undefined;
  if ("code" in origin) return listed.some((source) => source.key === origin.code) ? undefined : `${runtime} may not see the code of ${origin.code}`;
  if ("review" in origin) return `not all that was read for the review ${origin.review} is recorded, so ${runtime} is not given what it says`;
  // An archived channel gives its name up: the one listed may be another by now.
  if (origin.homeName === null || origin.homeArchivedAt !== null || (origin.homeKind !== "channel" && origin.homeKind !== "private")) {
    return `it is in no channel, so ${runtime} is not given it`;
  }
  const channel = `#${origin.homeName}`;
  const there = listed.filter((source) => source.channels.includes(channel));
  if (there.length === 0) return `${runtime} may not read what is in ${channel}`;
  if (origin.repo === undefined) return undefined;
  if (origin.repo === null) return `its Task names no repository, so ${runtime} is not given it`;
  return there.some((source) => source.repo === origin.repo) ? undefined : `${runtime} may not see the repository ${origin.repo}`;
}
