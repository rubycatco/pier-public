import { asc, eq, inArray } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { formatMessage, type TaskMergedPrDto } from "@pier/shared/protocol";

import type { Database, DbPool } from "../db/client.ts";
import { conversationMembers, conversations, messages, releaseAnnouncements, tasks } from "../db/schema.ts";
import { createActor, createConversation, createPgliteDatabase, seedWorkspace, type Workspace } from "../db/testing.ts";
import { getInbox } from "../inbox/getInbox.ts";
import { toMessageDto } from "../messages/queries.ts";
import type { RuntimeRelease } from "../release.ts";
import { agentsWokenBy } from "../runs/notWoken.ts";
import { announceRelease, startReleaseAnnouncement } from "./announceRelease.ts";

const REPO = "rubycatco/pier";
const FORK = "someone/pier";
const A = "a".repeat(40);
const B = "b".repeat(40);
const sha = (digit: number): string => String(digit).repeat(40);

/** Built at B after A: PR 1 was live already; 2 to 5 went live with B. */
function releaseAt(builtAt = "2026-12-08T12:00:00.000Z", values: Partial<RuntimeRelease> = {}): RuntimeRelease {
  return {
    build: { version: `0.0.0-${B}`, commit: B, built_at: builtAt },
    repo: REPO,
    previous_commit: A,
    added_pr_count: 4,
    pull_requests: [1, 2, 3, 4, 5].map((number) => ({ number, commit: sha(number), notes: [] })),
    checkpoints: { [A]: 1 },
    ...values,
  };
}

const merged = (number: number, repo = REPO): TaskMergedPrDto => ({
  repo,
  number,
  url: `https://github.com/${repo}/pull/${number}`,
  merge_commit: sha(number),
});

let database: Database;
let db: DbPool;
let workspace: Workspace;

beforeEach(async () => {
  database = await createPgliteDatabase();
  db = database.db;
  workspace = await db.transaction((tx) => seedWorkspace(tx));
});
afterEach(async () => {
  await database.close();
});

async function task(homeId: string | null, mergedPrs: readonly TaskMergedPrDto[]): Promise<{ id: string; number: number; workroomId: string }> {
  return db.transaction(async (tx) => {
    const workroom = await createConversation(tx, { kind: "task", parentConversationId: homeId });
    const [row] = await tx
      .insert(tasks)
      .values({ workroomConversationId: workroom.id, title: "Work", status: "done", createdBy: workspace.ownerId, mergedPrs: [...mergedPrs] })
      .returning({ id: tasks.id, number: tasks.taskNumber });
    return { id: row!.id, number: row!.number, workroomId: workroom.id };
  });
}

const messagesIn = (conversationId: string) =>
  db.select().from(messages).where(eq(messages.conversationId, conversationId)).orderBy(asc(messages.convSeq));

describe("what a new build says went live with it", () => {
  it("tells each Task's workroom and each Home once, naming only that Home's Tasks, and wakes no agent", async () => {
    // The agent watches the channel: a person's new topic there would wake it.
    await db.update(conversationMembers).set({ watchFromSeq: 0 }).where(eq(conversationMembers.actorId, workspace.agentId));
    const secret = await db.transaction((tx) => createConversation(tx, { kind: "private" }, [workspace.ownerId]));
    const dm = await db.transaction((tx) => createConversation(tx, { kind: "dm", dmKey: "a:b" }, [workspace.ownerId, workspace.agentId]));
    const archived = await db.transaction((tx) => createConversation(tx, { kind: "channel", archivedAt: new Date() }, [workspace.ownerId]));

    const two = await task(workspace.channelId, [merged(2), merged(3)]);
    const four = await task(workspace.channelId, [merged(4)]);
    const hidden = await task(secret.id, [merged(5)]);
    const direct = await task(dm.id, [merged(2)]);
    const homeless = await task(null, [merged(3)]);
    const shelved = await task(archived.id, [merged(4)]);
    // Live already before this build; and a fork's PR with the same number and merge commit.
    const earlier = await task(workspace.channelId, [merged(1)]);
    const fork = await task(workspace.channelId, [merged(2, FORK)]);

    const written = await announceRelease(db, releaseAt());

    expect((await messagesIn(two.workroomId)).map((m) => m.content)).toEqual(["is live at bbbbbbb, with PRs #2, #3 of this Task."]);
    for (const shipped of [four, hidden, direct, homeless, shelved]) expect(await messagesIn(shipped.workroomId)).toHaveLength(1);
    expect(await messagesIn(earlier.workroomId)).toEqual([]);
    expect(await messagesIn(fork.workroomId)).toEqual([]);

    const [summary, ...more] = await messagesIn(workspace.channelId);
    expect(more).toEqual([]);
    expect(summary).toMatchObject({
      kind: "event",
      content: `is live at bbbbbbb, with 4 new pull requests. From Tasks here: T-${two.number} (PRs #2, #3), T-${four.number} (PR #4).`,
      countsUnread: true,
      breaksFreshness: false,
      wakeDepth: 0,
      senderId: workspace.ownerId,
    });
    expect((await messagesIn(secret.id)).map((m) => m.content)).toEqual([
      `is live at bbbbbbb, with 4 new pull requests. From Tasks here: T-${hidden.number} (PR #5).`,
    ]);
    expect((await messagesIn(dm.id)).map((m) => m.content)).toEqual([
      `is live at bbbbbbb, with 4 new pull requests. From Tasks here: T-${direct.number} (PR #2).`,
    ]);
    expect(await messagesIn(archived.id)).toEqual([]);
    expect(written).toHaveLength(6 + 3);

    const all = await db.select().from(messages).where(inArray(messages.conversationId, written));
    expect(all.filter((m) => m.countsUnread).map((m) => m.conversationId).toSorted()).toEqual([workspace.channelId, secret.id, dm.id].toSorted());
    for (const message of all) expect(await agentsWokenBy(db, message.id)).toEqual([]);
  });

  it("is shown as Pier server's, and is news for the owner it is stored under, but not in the workroom", async () => {
    const shipped = await task(workspace.channelId, [merged(2)]);
    const owner = { id: workspace.ownerId, kind: "human" as const, handle: workspace.owner.handle, role: "owner" as const };
    // Followed, as whoever follows the Task would.
    await announceRelease(db, releaseAt());

    const [summary] = await messagesIn(workspace.channelId);
    const dto = toMessageDto({ ...summary!, senderHandle: workspace.owner.handle });
    expect(dto.by_server).toBe(true);
    expect(formatMessage(dto)).toMatch(/^\[1\] Pier server \(event\) {2}\d{4}-\d\d-\d\d \d\d:\d\d UTC\n {2}│ is live at bbbbbbb/);

    const inbox = await getInbox(db, owner);
    expect(inbox.entries.find((entry) => entry.conversation.id === workspace.channelId)).toMatchObject({ unread: 1 });
    expect(inbox.entries.find((entry) => entry.conversation.id === shipped.workroomId)).toBeUndefined();
  });

  it("says nothing again when the same build starts again, even about a Task done since", async () => {
    await task(workspace.channelId, [merged(2)]);
    expect(await announceRelease(db, releaseAt())).toHaveLength(2);
    // Done the next day, with a PR that went live with this build.
    const later = await task(workspace.channelId, [merged(3)]);

    expect(await announceRelease(db, releaseAt())).toEqual([]);
    expect(await messagesIn(later.workroomId)).toEqual([]);
    expect(await messagesIn(workspace.channelId)).toHaveLength(1);
  });

  it("remembers a start that found no Task, so a Task done after it is not reported as going live", async () => {
    expect(await announceRelease(db, releaseAt())).toEqual([]);
    expect(await db.select().from(releaseAnnouncements)).toMatchObject([{ commit: B, tasks: [] }]);
    const later = await task(workspace.channelId, [merged(2)]);

    expect(await announceRelease(db, releaseAt())).toEqual([]);
    expect(await messagesIn(later.workroomId)).toEqual([]);
  });

  it("says it again for the same commit built anew, as after a rollback: it went live again", async () => {
    const shipped = await task(workspace.channelId, [merged(2)]);
    await announceRelease(db, releaseAt("2026-12-08T12:00:00.000Z"));
    // Rolled back to A, then B built again from A and deployed.
    await announceRelease(db, releaseAt("2026-12-09T09:00:00.000Z"));

    expect(await messagesIn(shipped.workroomId)).toHaveLength(2);
    expect(await messagesIn(workspace.channelId)).toHaveLength(2);
  });

  it("completes what a failed start began, about the Tasks it found then", async () => {
    const first = await task(workspace.channelId, [merged(2)]);
    const second = await task(workspace.channelId, [merged(3)]);
    const build = `${B} 2026-12-08T12:00:00.000Z`;
    // The first start kept its batch, told the first workroom, and stopped. The second Task was found then;
    // a third, done since, was not.
    await db.insert(releaseAnnouncements).values({
      commit: B,
      builtAt: "2026-12-08T12:00:00.000Z",
      tasks: [
        { task_id: first.id, prs: [2] },
        { task_id: second.id, prs: [3] },
      ],
    });
    await db.insert(messages).values({
      conversationId: first.workroomId,
      convSeq: 1,
      senderId: workspace.ownerId,
      kind: "event",
      content: "is live at bbbbbbb, with PR #2 of this Task.",
      metadata: { by_server: true, release_build: build },
      countsUnread: false,
      breaksFreshness: false,
    });
    await db.update(conversations).set({ lastSeq: 1 }).where(eq(conversations.id, first.workroomId));
    const since = await task(workspace.channelId, [merged(4)]);

    expect((await announceRelease(db, releaseAt())).toSorted()).toEqual([second.workroomId, workspace.channelId].toSorted());
    expect(await messagesIn(first.workroomId)).toHaveLength(1);
    expect(await messagesIn(since.workroomId)).toEqual([]);
    expect((await messagesIn(workspace.channelId)).map((m) => m.content)).toEqual([
      `is live at bbbbbbb, with 4 new pull requests. From Tasks here: T-${first.number} (PR #2), T-${second.number} (PR #3).`,
    ]);
  });

  it("says nothing without a repository, a build time or new pull requests, and keeps no record then", async () => {
    await task(workspace.channelId, [merged(2)]);
    const { repo: _repo, ...withoutRepo } = releaseAt();
    expect(await announceRelease(db, withoutRepo)).toEqual([]);
    expect(await announceRelease(db, releaseAt(undefined, { added_pr_count: 0 }))).toEqual([]);
    expect(await announceRelease(db, { ...releaseAt(), build: { commit: B } })).toEqual([]);
    expect(await announceRelease(db, undefined)).toEqual([]);
    expect(await db.select().from(releaseAnnouncements)).toEqual([]);
  });

  it("names a tagged version with its commit, and matches the repository whatever its case", async () => {
    await task(workspace.channelId, [merged(2, "RubyCatCo/Pier")]);
    await announceRelease(db, releaseAt(undefined, { build: { version: "v1.4.0", commit: B, built_at: "2026-12-08T12:00:00.000Z" } }));
    expect((await messagesIn(workspace.channelId)).map((m) => m.content)).toEqual([
      expect.stringMatching(/^is live at v1\.4\.0 \(bbbbbbb\), with 4 new pull requests\./),
    ]);
  });

  it("retries after a failure in the background, and tells the page of each conversation written", async () => {
    await task(workspace.channelId, [merged(2)]);
    const told: string[] = [];
    let failures = 1;
    const flaky = new Proxy(db, {
      get(target, property, receiver) {
        if (property === "transaction" && failures > 0) {
          failures -= 1;
          return () => Promise.reject(new Error("connection lost"));
        }
        return Reflect.get(target, property, receiver) as unknown;
      },
    });
    const errors: unknown[] = [];
    const original = console.error;
    console.error = (...args: unknown[]) => void errors.push(args);
    try {
      const announcement = startReleaseAnnouncement({ db: flaky, release: releaseAt(), onConversationUpdated: (id) => told.push(id), retryDelaysMs: [1] });
      await announcement.done;
    } finally {
      console.error = original;
    }
    expect(errors).toHaveLength(1);
    expect(told).toHaveLength(2);
    expect(told).toContain(workspace.channelId);
  });

  it("tells the page of what an attempt wrote before it failed, once, and of the rest when it is retried", async () => {
    const shipped = await task(workspace.channelId, [merged(2)]);
    const told: string[] = [];
    // The attempt keeps its batch and tells the workroom, then fails on the way to the channel.
    let transactions = 0;
    const flaky = new Proxy(db, {
      get(target, property, receiver) {
        if (property === "transaction") {
          transactions += 1;
          if (transactions === 3) return () => Promise.reject(new Error("connection lost"));
        }
        return Reflect.get(target, property, receiver) as unknown;
      },
    });
    const original = console.error;
    console.error = () => {};
    try {
      await startReleaseAnnouncement({ db: flaky, release: releaseAt(), onConversationUpdated: (id) => told.push(id), retryDelaysMs: [1] }).done;
    } finally {
      console.error = original;
    }
    expect(told).toEqual([shipped.workroomId, workspace.channelId]);
    expect(await messagesIn(workspace.channelId)).toHaveLength(1);
  });

  it("gives up after the last retry until the next start, and stops at once when the server closes", async () => {
    const failing = new Proxy(db, {
      get(target, property, receiver) {
        if (property === "transaction") return () => Promise.reject(new Error("down"));
        return Reflect.get(target, property, receiver) as unknown;
      },
    });
    await task(workspace.channelId, [merged(2)]);
    const original = console.error;
    console.error = () => {};
    try {
      await startReleaseAnnouncement({ db: failing, release: releaseAt(), onConversationUpdated: () => {}, retryDelaysMs: [1, 1] }).done;
      const waiting = startReleaseAnnouncement({ db: failing, release: releaseAt(), onConversationUpdated: () => {}, retryDelaysMs: [60_000] });
      await new Promise((resolve) => setTimeout(resolve, 10));
      await waiting.stop();
    } finally {
      console.error = original;
    }
    expect(await messagesIn(workspace.channelId)).toEqual([]);
  });

  it("is stored under the first owner when there are several", async () => {
    await db.transaction((tx) => createActor(tx, "human", { role: "owner" }));
    await task(workspace.channelId, [merged(2)]);
    await announceRelease(db, releaseAt());
    expect((await messagesIn(workspace.channelId))[0]?.senderId).toBe(workspace.ownerId);
  });
});
