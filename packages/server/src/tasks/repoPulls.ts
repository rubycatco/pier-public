/**
 * The pull requests merged or closed in the repositories a channel follows (T-1344, conversations/channelRepos.ts),
 * those without a Task too: each goes into a thread a day in the channel, under an event that names the repository and
 * the day (UTC) it was closed on, so the channel shows one line a repository a day.
 *
 * With each round of the PR watch, one daemon that can (`REPO_PULLS_FEATURE`) lists with its `gh` the pull requests
 * closed in each followed repository since the time each channel is written from (`since`); one that fails, or leaves
 * a repository out, is passed over in the rounds after. What it lists is written channel by channel, each in one
 * transaction that locks the channel and its threads of those days together, and checks under the locks that the
 * channel is open and follows the repository from the same `since` as when it was asked: a change to the list, or a
 * round of another server, in between leaves this one out. Each line carries its key (`<repo>#<n>:merged`, or
 * `:closed:<closed_at>` for one closed, since it may be opened and closed again), looked for in its thread first, so
 * what was written is never written again. `since` moves on in the same transaction, only as far as the list was read
 * whole: to a few minutes before it was asked when read down to `since` (GitHub may list one a little late), to where
 * it stopped when it stopped at the pages' or the frame's end (that gap is said in the thread), and not at all when a
 * read failed, so the next round reads it again.
 *
 * Nobody is woken or told: the lines are the server's events (messages/byServer.ts), mention nobody whatever the
 * titles say, and the threads are followed by nobody. A `T-n` is put on a line only for a Task whose Home is this
 * channel, so no other conversation's Tasks are named here. A repository GitHub says is not there (or not readable
 * with the owner's `gh`) is said once a day in the channel; a failure that may pass is only tried again.
 */

import { and, eq, gte, inArray, isNull, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";

import { REPO_PULLS_MAX_REPOS, type RepoPullsFrame } from "@pier/shared/protocol";

import { humanOwnerRows } from "../auth/permissions.ts";
import { threadOfKnownMessage } from "../conversations/access.ts";
import type { DbPool, DbTx } from "../db/client.ts";
import { lockConversationsInOrder } from "../db/locks.ts";
import { actors, conversations, messages, tasks, type ChannelRepo } from "../db/schema.ts";
import { appendMessage } from "../messages/appendMessage.ts";
import { BY_SERVER } from "../messages/byServer.ts";
import { isPrResultEvent, PR_RESULT_KEY } from "./prWatch.ts";
import { inTurns } from "./releaseWatch.ts";
import type { TaskPrs } from "./taskPrs.ts";

/** In a root's metadata: the repository and the day (UTC) of its thread. */
export const REPO_DAY_KEY = "repo_day";
/** In a line's metadata: which pull request it says what of, by its key. */
export const REPO_PULL_KEY = "repo_pull";
/** In a channel event's metadata: a repository that could not be read, and the day it was said. */
const REPO_PULLS_ERROR_KEY = "repo_pulls_error";

/** How long before it was asked a list read down to `since` is taken as whole: GitHub may list one closed late. */
export const LIST_LAG_MS = 5 * 60_000;
/** How far back a Task's watched pull requests are looked at for a `T-n`. */
const TASK_DAYS = 30;

type RepoAnswer = RepoPullsFrame["repos"][number];
type Pull = RepoAnswer["pulls"][number];

/** A channel following a repository, as it was when the round began. */
export interface Following {
  readonly channelId: string;
  readonly repo: string;
  readonly since: string;
}

/** The day (UTC) a time is in, as `YYYY-MM-DD`. */
export const dayOf = (time: string): string => new Date(time).toISOString().slice(0, 10);

/** A line's key: merged once, closed each time it was closed. */
export const pullKey = (repo: string, pull: Pick<Pull, "number" | "merged" | "closed_at">): string =>
  `${repo}#${pull.number}:${pull.merged ? "merged" : `closed:${new Date(pull.closed_at).toISOString()}`}`;

export const rootContent = (repo: string, day: string): string => `${repo}: pull requests merged or closed on ${day} (UTC).`;

/**
 * What a line says of a pull request. The title is the author's own words: it names nobody in Pier. The web (T-1346)
 * makes only the `[#n](…)` a link and draws the rest as written, so keep this shape.
 */
export function lineOf(repo: string, pull: Pull, taskNumber: number | undefined): string {
  const link = `[#${pull.number}](https://github.com/${repo}/pull/${pull.number})`;
  const title = pull.title.trim() === "" ? "" : ` ${pull.title.trim()}`;
  const by = `, by ${pull.author}`;
  const task = taskNumber === undefined ? "" : ` (T-${taskNumber})`;
  return pull.merged ? `Merged ${link}${title}${by}${task}.` : `Closed ${link}${title} without merging${by}${task}.`;
}

/** The title in a line that says a pull request was merged (`lineOf`); null when it has none. */
export const titleOf = (line: string): string | null => /^Merged \[#\d+\]\([^)\s]*\) (.+), by \S+(?: \(T-\d+\))?\.$/s.exec(line)?.[1] ?? null;

const minute = (time: string): string => `${new Date(time).toISOString().slice(0, 16).replace("T", " ")} UTC`;

export const gapContent = (repo: string, from: string, to: string): string =>
  `Pull requests of ${repo} closed between ${minute(from)} and ${minute(to)} were not all read: there were more than one read could list.`;

/**
 * Where `since` moves to after an answer: as far as it was read whole, never back. A read down to `since` was whole up
 * to a few minutes before it was asked; one cut short, up to where it stopped; one that failed, nowhere.
 */
export function nextSince(since: string, answer: Pick<RepoAnswer, "read" | "cut_at">, askedAt: Date): string {
  const whole = askedAt.getTime() - LIST_LAG_MS;
  const to = answer.read === "all" ? whole : answer.read === "cut" && answer.cut_at !== undefined ? Math.min(Date.parse(answer.cut_at), whole) : undefined;
  return to === undefined || to <= Date.parse(since) ? since : new Date(to).toISOString();
}

/** Every channel following a repository now, open ones only. */
export async function readFollowing(db: DbPool | DbTx): Promise<Following[]> {
  const rows = await db
    .select({ id: conversations.id, githubRepos: conversations.githubRepos })
    .from(conversations)
    .where(and(inArray(conversations.kind, ["channel", "private"]), isNull(conversations.archivedAt), sql`${conversations.githubRepos} <> '[]'::jsonb`));
  return rows.flatMap((row) => row.githubRepos.map((each) => ({ channelId: row.id, repo: each.repo, since: each.since })));
}

/** What each repository is asked from: the earliest `since` of the channels following it. */
export function askedSince(following: readonly Following[]): Map<string, string> {
  const since = new Map<string, string>();
  for (const each of following) {
    const before = since.get(each.repo);
    if (before === undefined || Date.parse(each.since) < Date.parse(before)) since.set(each.repo, each.since);
  }
  return since;
}

const workroom = alias(conversations, "workroom");

/**
 * The Tasks whose Home is the channel that have these pull requests, by number: merged ones recorded with the Task,
 * or ones the PR watch watches for it. The lowest Task number when two have one.
 */
async function tasksOf(db: DbPool, channelId: string, repo: string, numbers: readonly number[], now: Date): Promise<Map<number, number>> {
  const found = new Map<number, number>();
  if (numbers.length === 0) return found;
  const keep = (number: number, taskNumber: number): void => {
    const before = found.get(number);
    if (before === undefined || taskNumber < before) found.set(number, taskNumber);
  };
  const asked = new Set(numbers);
  const merged = await db
    .select({ taskNumber: tasks.taskNumber, mergedPrs: tasks.mergedPrs })
    .from(tasks)
    .innerJoin(workroom, eq(workroom.id, tasks.workroomConversationId))
    .where(and(
      eq(workroom.parentConversationId, channelId),
      sql`EXISTS (SELECT 1 FROM jsonb_array_elements(${tasks.mergedPrs}) AS pr
        WHERE lower(pr->>'repo') = ${repo} AND (pr->>'number')::bigint IN (${sql.join(numbers.map((number) => sql`${number}`), sql`, `)}))`,
    ));
  for (const row of merged) {
    for (const pr of row.mergedPrs) if (pr.repo.toLowerCase() === repo && asked.has(pr.number)) keep(pr.number, row.taskNumber);
  }
  const watched = await db
    .select({ taskNumber: tasks.taskNumber, pr: sql<string>`${messages.metadata} -> ${PR_RESULT_KEY} ->> 'pr'` })
    .from(messages)
    .innerJoin(tasks, eq(tasks.workroomConversationId, messages.conversationId))
    .innerJoin(workroom, eq(workroom.id, tasks.workroomConversationId))
    .where(and(
      eq(workroom.parentConversationId, channelId),
      gte(tasks.updatedAt, new Date(now.getTime() - TASK_DAYS * 24 * 60 * 60_000)),
      isPrResultEvent,
      sql`${messages.metadata} -> ${PR_RESULT_KEY} ->> 'pr' IN (${sql.join(numbers.map((number) => sql`${`${repo}#${number}`}`), sql`, `)})`,
    ));
  for (const row of watched) keep(Number(row.pr.slice(row.pr.lastIndexOf("#") + 1)), row.taskNumber);
  return found;
}

/** The roots of the repository's threads of these days in the channel, with their threads, by day. */
async function threadsOf(db: DbPool | DbTx, channelId: string, repo: string, days: readonly string[]): Promise<Map<string, { rootId: string; threadId: string | undefined }>> {
  const found = new Map<string, { rootId: string; threadId: string | undefined }>();
  if (days.length === 0) return found;
  // A day's root is written on that day or later: no earlier message is looked at.
  const from = new Date(`${days.toSorted()[0]}T00:00:00.000Z`);
  const thread = alias(conversations, "thread");
  const rows = await db
    .select({ rootId: messages.id, day: sql<string>`${messages.metadata} -> ${REPO_DAY_KEY} ->> 'day'`, threadId: thread.id })
    .from(messages)
    .leftJoin(thread, and(eq(thread.parentMessageId, messages.id), eq(thread.kind, "thread")))
    .where(and(
      eq(messages.conversationId, channelId),
      eq(messages.kind, "event"),
      gte(messages.createdAt, from),
      sql`${messages.metadata} @> ${JSON.stringify({ [REPO_DAY_KEY]: { repo } })}::jsonb`,
    ));
  for (const row of rows) if (days.includes(row.day) && !found.has(row.day)) found.set(row.day, { rootId: row.rootId, threadId: row.threadId ?? undefined });
  return found;
}

/** The keys already written in a thread, of those given. */
async function keysIn(tx: DbTx, threadId: string, keys: readonly string[]): Promise<Set<string>> {
  if (keys.length === 0) return new Set();
  const rows = await tx
    .select({ key: sql<string>`${messages.metadata} -> ${REPO_PULL_KEY} ->> 'key'` })
    .from(messages)
    .where(and(
      eq(messages.conversationId, threadId),
      sql`${messages.metadata} -> ${REPO_PULL_KEY} ->> 'key' IN (${sql.join(keys.map((key) => sql`${key}`), sql`, `)})`,
    ));
  return new Set(rows.map((row) => row.key));
}

async function ownerId(db: DbPool): Promise<string> {
  // Messages need a sender, and Pier has no actor of its own: the owner stands in (messages/byServer.ts).
  const [owner] = await db.select({ id: actors.id }).from(actors).where(humanOwnerRows).limit(1);
  if (owner === undefined) throw new Error("No owner to write the pull requests under.");
  return owner.id;
}

const event = (conversationId: string, senderId: string, content: string, metadata: Record<string, unknown>) => ({
  conversationId,
  senderId,
  kind: "event" as const,
  content,
  metadata: { ...BY_SERVER, ...metadata },
  // No one's turn led to it, it is news for nobody, and nothing an agent must have read before it speaks.
  wakeDepth: 0,
  countsUnread: false,
  breaksFreshness: false,
});

/**
 * Writes what one answer lists of one repository in one channel that follows it, and moves `since` on. Resolves to
 * the conversations it wrote in: none when the channel no longer follows the repository from `following.since`, or a
 * thread of those days was begun after it was looked for (the next round writes it then).
 */
export async function writeChannelPulls(
  db: DbPool,
  following: Following,
  answer: RepoAnswer,
  { askedAt, now, senderId }: { readonly askedAt: Date; readonly now: Date; readonly senderId: string },
): Promise<string[]> {
  const { channelId, repo, since } = following;
  const pulls = answer.pulls
    .filter((pull) => Date.parse(pull.closed_at) >= Date.parse(since))
    .toSorted((a, b) => Date.parse(a.closed_at) - Date.parse(b.closed_at) || a.number - b.number);
  const gap = answer.read === "cut" && answer.cut_at !== undefined && Date.parse(answer.cut_at) > Date.parse(since) ? answer.cut_at : undefined;
  const days = [...new Set([...pulls.map((pull) => dayOf(pull.closed_at)), ...(gap === undefined ? [] : [dayOf(gap)])])].toSorted();
  const to = nextSince(since, answer, askedAt);
  if (days.length === 0 && to === since) return [];
  const taskNumbers = await tasksOf(db, channelId, repo, pulls.map((pull) => pull.number), now);
  const seen = await threadsOf(db, channelId, repo, days);

  return db.transaction(async (tx) => {
    const known = [...seen.values()].flatMap((each) => (each.threadId === undefined ? [] : [each.threadId]));
    await lockConversationsInOrder(tx, [channelId, ...known]);
    const [channel] = await tx
      .select({ archivedAt: conversations.archivedAt, githubRepos: conversations.githubRepos })
      .from(conversations)
      .where(eq(conversations.id, channelId))
      .for("no key update");
    const followed = channel?.githubRepos.find((each) => each.repo === repo);
    if (channel === undefined || channel.archivedAt !== null || followed?.since !== since) return [];
    const threads = await threadsOf(tx, channelId, repo, days);
    // A thread begun since it was looked for is not locked here: the next round writes in it.
    for (const [day, each] of threads) if (seen.get(day)?.threadId !== each.threadId || each.threadId === undefined) return [];

    const written = new Set<string>();
    const threadOf = async (day: string): Promise<string> => {
      const found = threads.get(day)?.threadId;
      if (found !== undefined) return found;
      const root = await appendMessage(tx, event(channelId, senderId, rootContent(repo, day), { [REPO_DAY_KEY]: { repo, day } }));
      written.add(channelId);
      // Followed by nobody: the server's root would otherwise have the owner follow it.
      const thread = await threadOfKnownMessage(tx, channelId, { id: root.id, senderId }, { deferFollow: true });
      // Nobody else knows of it before this commits.
      await lockConversationsInOrder(tx, [thread.id]);
      threads.set(day, { rootId: root.id, threadId: thread.id });
      return thread.id;
    };

    for (const day of days) {
      const ofDay = pulls.filter((pull) => dayOf(pull.closed_at) === day);
      const gapHere = gap !== undefined && dayOf(gap) === day;
      const keys = ofDay.map((pull) => pullKey(repo, pull));
      const existing = threads.get(day)?.threadId;
      // oxlint-disable-next-line no-await-in-loop -- the days in order, each thread's lines in the one transaction.
      const done = existing === undefined ? new Set<string>() : await keysIn(tx, existing, [...keys, ...(gapHere ? [`${repo} gap ${since}`] : [])]);
      const left = ofDay.filter((pull) => !done.has(pullKey(repo, pull)));
      if (left.length === 0 && !(gapHere && !done.has(`${repo} gap ${since}`))) continue;
      // oxlint-disable-next-line no-await-in-loop -- as above.
      const threadId = await threadOf(day);
      if (gapHere && !done.has(`${repo} gap ${since}`)) {
        // oxlint-disable-next-line no-await-in-loop -- as above.
        await appendMessage(tx, event(threadId, senderId, gapContent(repo, since, gap), { [REPO_PULL_KEY]: { repo, key: `${repo} gap ${since}` } }));
        written.add(threadId);
      }
      for (const pull of left) {
        const key = pullKey(repo, pull);
        const metadata = { [REPO_PULL_KEY]: { repo, key, number: pull.number, merged: pull.merged } };
        // oxlint-disable-next-line no-await-in-loop -- one line after the other, in the order they were closed.
        await appendMessage(tx, event(threadId, senderId, lineOf(repo, pull, taskNumbers.get(pull.number)), metadata));
        written.add(threadId);
      }
    }

    if (to !== since) {
      const githubRepos: ChannelRepo[] = channel.githubRepos.map((each) => (each.repo === repo ? { repo, since: to } : each));
      await tx.update(conversations).set({ githubRepos }).where(eq(conversations.id, channelId));
    }
    return [...written];
  });
}

/** Says once a day in the channel that the repository could not be read, and why. Resolves to whether it did now. */
export async function tellUnreadable(db: DbPool, following: Following, error: string, { now, senderId }: { readonly now: Date; readonly senderId: string }): Promise<boolean> {
  const day = dayOf(now.toISOString());
  const key = `${following.repo} ${day}`;
  return db.transaction(async (tx) => {
    await lockConversationsInOrder(tx, [following.channelId]);
    const [channel] = await tx
      .select({ archivedAt: conversations.archivedAt, githubRepos: conversations.githubRepos })
      .from(conversations)
      .where(eq(conversations.id, following.channelId));
    if (channel === undefined || channel.archivedAt !== null || !channel.githubRepos.some((each) => each.repo === following.repo)) return false;
    const [told] = await tx
      .select({ id: messages.id })
      .from(messages)
      .where(and(
        eq(messages.conversationId, following.channelId),
        gte(messages.createdAt, new Date(`${day}T00:00:00.000Z`)),
        sql`${messages.metadata} @> ${JSON.stringify({ [REPO_PULLS_ERROR_KEY]: key })}::jsonb`,
      ))
      .limit(1);
    if (told !== undefined) return false;
    const content = `could not read the pull requests of ${following.repo}: ${error.split("\n")[0]?.slice(0, 300)}. Check the name, and that the owner's gh can read it.`;
    await appendMessage(tx, event(following.channelId, senderId, content, { [REPO_PULLS_ERROR_KEY]: key }));
    return true;
  });
}

/**
 * One round: asks a daemon about the followed repositories, in turns past `REPO_PULLS_MAX_REPOS`, and writes what it
 * lists in each channel following each. Resolves to whether the daemon failed or left a repository out, so the next
 * round asks another.
 */
export async function readRepoPullsOnce(options: {
  readonly db: DbPool;
  readonly taskPrs: TaskPrs;
  readonly now: () => Date;
  readonly turn?: number | undefined;
  readonly round?: number | undefined;
  readonly halted?: Promise<void> | undefined;
  readonly onWritten: (conversationId: string) => void;
}): Promise<{ readonly failed: boolean }> {
  const readers = options.taskPrs.repoPullsReaders?.() ?? [];
  if (readers.length === 0 || options.taskPrs.readRepoPulls === undefined) return { failed: false };
  const following = await readFollowing(options.db);
  if (following.length === 0) return { failed: false };
  const since = askedSince(following);
  const asked = inTurns([...since].toSorted(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)), REPO_PULLS_MAX_REPOS, options.round ?? 0);

  let stopped = false;
  void options.halted?.then(() => {
    stopped = true;
  });
  const askedAt = options.now();
  let answer: RepoPullsFrame | undefined;
  try {
    const reading = options.taskPrs.readRepoPulls(readers[(options.turn ?? 0) % readers.length]!, { repos: asked.map(([repo, from]) => ({ repo, since: from })) });
    answer = await (options.halted === undefined ? reading : Promise.race([reading, options.halted.then(() => undefined)]));
  } catch {
    return { failed: true };
  }
  if (answer === undefined || stopped) return { failed: false };

  const senderId = await ownerId(options.db);
  const answers = new Map(answer.repos.map((each) => [each.repo.toLowerCase(), each]));
  let failed = asked.some(([repo]) => !answers.has(repo));
  for (const [repo] of asked) {
    const each = answers.get(repo);
    if (each === undefined) continue;
    // Another daemon may read what this one could not, with a login of its own.
    if (each.error !== undefined) failed = true;
    for (const one of following.filter((item) => item.repo === repo)) {
      if (stopped) return { failed };
      try {
        // oxlint-disable-next-line no-await-in-loop -- channel after channel, each in a transaction of its own.
        if (each.missing === true && each.error !== undefined && (await tellUnreadable(options.db, one, each.error, { now: options.now(), senderId }))) options.onWritten(one.channelId);
        // oxlint-disable-next-line no-await-in-loop -- as above.
        for (const conversationId of await writeChannelPulls(options.db, one, each, { askedAt, now: options.now(), senderId })) options.onWritten(conversationId);
      } catch (error) {
        console.error(`Writing the pull requests of ${repo} failed; the next round tries again:`, error);
      }
    }
  }
  return { failed };
}

/** The rounds' own state: which daemon's turn it is, and which repositories come first. One per server process. */
export function repoPullRounds(
  options: Omit<Parameters<typeof readRepoPullsOnce>[0], "turn" | "round" | "halted">,
): (halted?: Promise<void>) => Promise<void> {
  let turn = 0;
  let round = 0;
  return async (halted) => {
    const { failed } = await readRepoPullsOnce({ ...options, turn, round, halted });
    round += 1;
    if (failed) turn += 1;
  };
}

/** Runs each of a round's other readings after the one before, each whatever became of the one before. */
export function eachInTurn(...rounds: readonly ((halted?: Promise<void>) => Promise<void>)[]): (halted?: Promise<void>) => Promise<void> {
  return async (halted) => {
    let stopped = false;
    void halted?.then(() => {
      stopped = true;
    });
    for (const round of rounds) {
      if (stopped) return;
      try {
        // oxlint-disable-next-line no-await-in-loop -- one reading after the other, as the PR watch's own.
        await round(halted);
      } catch (error) {
        console.error("A reading of other repositories failed; the next round tries again:", error);
      }
    }
  };
}
