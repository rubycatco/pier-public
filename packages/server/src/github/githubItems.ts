/**
 * What the owner's page shows of the pull requests and issues its texts name (T-2720, `GET /api/github/items`).
 *
 * One is shown only while a channel the caller may see, not archived, follows its repository; of any other, nothing is
 * said, and GitHub is not asked. That is looked up for each request, before what is in memory is used and again after
 * GitHub was waited for: following may have ended meanwhile.
 *
 * What is known without GitHub is said without waiting for it: a Task's workroom was told of its pull request, and a
 * done Task keeps those merged for it. With any of that to say, or anything in memory, the answer comes at once and the
 * others are `pending`; only when there is nothing to say yet is GitHub waited for, a few seconds. It is asked in
 * either case, and what comes later is there for the next to ask.
 *
 * Titles go to the owner's page and nowhere else: into no message, no reference, no notification and no wake, so what
 * an outsider writes on GitHub reaches no agent by them. Naming a pull request makes no Task watch it.
 */

import { and, asc, eq, inArray, isNull, sql } from "drizzle-orm";

import { NO_REPO_ITEM_AUTHOR, taskRef, type GithubItemDto, type GithubItemsResponse, type RepoItemDto } from "@pier/shared/protocol";

import type { Actor } from "../auth/tokens.ts";
import { isRootOfConversation, root, visibleTo } from "../conversations/access.ts";
import type { DbPool } from "../db/client.ts";
import { actors, conversations, messages, tasks, taskWorkspaces } from "../db/schema.ts";
import { BY_SERVER } from "../messages/byServer.ts";
import { isPrResultEvent, isWatched, PR_RESULT_KEY, prTransition, WATCHED_STATUSES } from "../tasks/prWatch.ts";
import type { ItemRead, ItemReader } from "./itemReader.ts";

/** How long the page is kept waiting for GitHub. */
export const ITEMS_WAIT_MS = 4_000;

/** Those of the repositories that a channel the actor may see follows; an archived channel follows none. */
async function followedOf(db: DbPool, actorId: string, repos: readonly string[]): Promise<Set<string>> {
  if (repos.length === 0) return new Set();
  const followed = sql<string>`followed.value ->> 'repo'`;
  const rows = await db
    .selectDistinct({ repo: followed })
    .from(root)
    .innerJoin(sql`jsonb_array_elements(${root.githubRepos}) AS followed(value)`, sql`${followed} IN (${sql.join(repos.map((repo) => sql`${repo}`), sql`, `)})`)
    .where(and(isNull(root.archivedAt), visibleTo(actorId)));
  return new Set(rows.map((row) => row.repo));
}

/** What Pier knows of a pull request by its Tasks. */
interface OfTasks {
  readonly state: "open" | "merged" | "closed" | undefined;
  readonly tasks: readonly string[];
}

/**
 * The Tasks the actor may see whose pull requests these are, those that merged one first: by what was recorded with a
 * done Task (`merged_prs`), and by what the workroom of one still open was told (`pr_result`). A merge there is for good,
 * but whether one is open or closed is taken only while the Task is watched (`isWatched`), as nobody tells it of a
 * change afterwards. The workrooms of closed Tasks are not read, as there are many: a merge that only the workroom of a
 * canceled Task was told of is not found. Only by the repository and the number: a branch may be named alike in two.
 */
async function tasksOf(db: DbPool, actorId: string, keys: readonly string[]): Promise<Map<string, OfTasks>> {
  const found = new Map<string, OfTasks>();
  if (keys.length === 0) return found;
  const asked = new Set(keys);
  const list = sql.join(keys.map((key) => sql`${key}`), sql`, `);
  const numbers = sql.join([...new Set(keys.map((key) => key.slice(key.lastIndexOf("#") + 1)))].map((number) => sql`${number}::bigint`), sql`, `);
  const [recorded, said] = await Promise.all([
    db
      .select({ number: tasks.taskNumber, merged: tasks.mergedPrs })
      .from(tasks)
      .innerJoin(conversations, eq(conversations.id, tasks.workroomConversationId))
      .innerJoin(root, isRootOfConversation)
      .where(and(
        sql`${tasks.mergedPrs} <> '[]'::jsonb`,
        // By number alone, which every Task is looked through for; of which repository is seen to below.
        sql`EXISTS (SELECT 1 FROM jsonb_array_elements(${tasks.mergedPrs}) AS pr WHERE (pr ->> 'number')::bigint IN (${numbers}))`,
        visibleTo(actorId),
      )),
    db
      .select({
        number: tasks.taskNumber,
        status: tasks.status,
        assigneeKind: actors.kind,
        hasWorktree: sql<boolean>`EXISTS (${db.select({ one: sql`1` }).from(taskWorkspaces).where(and(eq(taskWorkspaces.taskId, tasks.id), isNull(taskWorkspaces.keptAt)))})`,
        mark: sql<unknown>`${messages.metadata} -> ${PR_RESULT_KEY}`,
      })
      .from(messages)
      .innerJoin(tasks, eq(tasks.workroomConversationId, messages.conversationId))
      .innerJoin(conversations, eq(conversations.id, tasks.workroomConversationId))
      .innerJoin(root, isRootOfConversation)
      .leftJoin(actors, eq(actors.id, tasks.assigneeId))
      .where(and(
        inArray(tasks.status, [...WATCHED_STATUSES]),
        isPrResultEvent,
        sql`${messages.metadata} -> ${PR_RESULT_KEY} ->> 'pr' IN (${list})`,
        sql`${messages.metadata} @> ${JSON.stringify(BY_SERVER)}::jsonb`,
        visibleTo(actorId),
      ))
      .orderBy(asc(messages.conversationId), asc(messages.convSeq)),
  ]);

  /** By pull request, how each of its Tasks last saw it. */
  const seen = new Map<string, Map<number, "watching" | "merged" | "closed">>();
  const note = (key: string, task: number, how: "watching" | "merged" | "closed"): void => {
    const by = seen.get(key) ?? new Map<number, typeof how>();
    seen.set(key, by);
    by.set(task, how);
  };
  for (const { number, mark, ...task } of said) {
    const change = prTransition(mark);
    if (change !== undefined && asked.has(change.pr) && (change.seen === "merged" || isWatched(task))) note(change.pr, number, change.seen);
  }
  for (const { number, merged } of recorded) {
    for (const pr of merged) if (asked.has(`${pr.repo.toLowerCase()}#${pr.number}`)) note(`${pr.repo.toLowerCase()}#${pr.number}`, number, "merged");
  }
  for (const [key, by] of seen) {
    const how = new Set(by.values());
    const ordered = [...by].toSorted(([a, x], [b, y]) => Number(y === "merged") - Number(x === "merged") || a - b);
    found.set(key, {
      // One Task may have seen it closed and another open again: then only GitHub can tell.
      state: how.has("merged") ? "merged" : how.has("watching") ? (how.has("closed") ? undefined : "open") : "closed",
      tasks: ordered.map(([number]) => taskRef(number)),
    });
  }
  return found;
}

/** Those GitHub counts as of the repository. */
const INSIDE = new Set(["OWNER", "MEMBER", "COLLABORATOR"]);
const isInside = ({ author, association }: RepoItemDto): boolean => author !== NO_REPO_ITEM_AUTHOR && INSIDE.has(association);

function dtoOf(ref: string, read: ItemRead | undefined, known: OfTasks | undefined): GithubItemDto | undefined {
  const ofTasks = known?.tasks ?? [];
  if (read === undefined || read === "absent") return known?.state === undefined ? undefined : { ref, kind: "pull", state: known.state, tasks: ofTasks };
  const { item } = read;
  // A workroom may have been told of the merge since GitHub was read; a merge is for good.
  const state = known?.state === "merged" ? "merged" : item.state;
  return {
    ref,
    kind: item.kind,
    state,
    title: item.title,
    author: item.author,
    outside: read.public && !isInside(item),
    labels: item.labels,
    ...(item.checks === undefined || state === "merged" ? {} : { checks: item.checks }),
    tasks: ofTasks,
  };
}

const repoOf = (key: string): string => key.slice(0, key.lastIndexOf("#"));

export async function githubItems(
  db: DbPool,
  reader: ItemReader,
  actor: Pick<Actor, "id">,
  refs: readonly string[],
  { waitMs = ITEMS_WAIT_MS, onReadFailed, onUnanswered }: {
    readonly waitMs?: number;
    readonly onReadFailed?: (error: unknown) => void;
    /** GitHub was asked, and some of it was not answered within `waitMs`, whether this answer waited for it or not. */
    readonly onUnanswered?: () => void;
  } = {},
): Promise<GithubItemsResponse> {
  const asked = [...new Set(refs.map((ref) => ref.toLowerCase()))];
  const look = async (keys: readonly string[]): Promise<{ readonly keys: string[]; readonly byTasks: Map<string, OfTasks> }> => {
    const followed = await followedOf(db, actor.id, [...new Set(keys.map(repoOf))]);
    const shown = keys.filter((key) => followed.has(repoOf(key)));
    return { keys: shown, byTasks: await tasksOf(db, actor.id, shown) };
  };

  let { keys, byTasks } = await look(asked);
  const unread = keys.filter((key) => !reader.known([key]).has(key));
  if (unread.length > 0) {
    const tooLong = Promise.withResolvers<false>();
    const timer = setTimeout(() => tooLong.resolve(false), waitMs);
    const reading = reader.read(unread)
      .catch((error: unknown) => {
        onReadFailed?.(error);
        return false;
      })
      .finally(() => clearTimeout(timer));
    const waited = Promise.race([reading, tooLong.promise]).then((answered) => {
      if (!answered) onUnanswered?.();
    });
    if (unread.length === keys.length && keys.every((key) => byTasks.get(key)?.state === undefined)) {
      await waited;
      ({ keys, byTasks } = await look(keys));
    }
  }

  const read = reader.known(keys);
  const items = keys.map((key) => dtoOf(key, read.get(key), byTasks.get(key))).filter((item) => item !== undefined);
  const shown = new Set(items.map((item) => item.ref));
  return {
    items,
    absent: keys.filter((key) => read.get(key) === "absent" && !shown.has(key)),
    pending: keys.filter((key) => !read.has(key)),
  };
}
