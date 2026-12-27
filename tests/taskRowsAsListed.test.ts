/**
 * The page works out which of its lists a changed Task is in and where (`tasks/changedRows.ts`, T-2122); the server
 * decides the same in SQL (`listTasks.ts`). Here both answer after each of many changes, over the page's own requests.
 */

import { afterAll, beforeAll, expect, it } from "vitest";

import { SESSION_KEY_HEADER, type TaskDto, type TaskMergedPrDto, type TasksResponse } from "../packages/shared/src/protocol/index.ts";
import type { Database } from "../packages/server/src/db/client.ts";
import { closeWithMergedPrs, createActor, createConversation, createPgliteDatabase, insertTask, seedWorkspace, startRun } from "../packages/server/src/db/testing.ts";
import { createApp } from "../packages/server/src/http/app.ts";
import { apiClient } from "../packages/server/src/http/testing.ts";
import { listRule, placeRows, type ChangedRows } from "../packages/web/src/tasks/changedRows.ts";

/** The page's requests for its lists, loaded by path: their own types name the browser's, which the tests here do without. */
interface PageReads {
  tasks(which: "open" | "closed", limit: number): Promise<TasksResponse>;
  tasksWaitingOnMe(): Promise<TasksResponse>;
  tasksOfOutcome(doc: string): Promise<TasksResponse>;
  tasksUndeployed(): Promise<TasksResponse>;
  tasksByOrigin(messageIds: readonly string[]): Promise<TasksResponse>;
  tasksByRefs(refs: readonly string[]): Promise<TasksResponse>;
}
interface PageClient {
  createApi(token: string, options: { readonly fetch: (input: unknown, init?: RequestInit) => Promise<Response> }): PageReads;
}

let database: Database;
beforeAll(async () => {
  database = await createPgliteDatabase();
});
afterAll(() => database.close());

const REPO = "example/pier";
const pr = (number: number): TaskMergedPrDto => ({ repo: REPO, number, url: `https://github.com/${REPO}/pull/${number}`, merge_commit: String(number).padStart(40, "0") });
/** Pull request 1 is live, 2 is not. */
const release = {
  build: { version: "0.0.0", commit: pr(1).merge_commit, built_at: "2026-12-26T08:00:00.000Z" },
  repo: REPO,
  previous_commit: null,
  added_pr_count: 1,
  checkpoints: {},
  pull_requests: [{ number: 1, commit: pr(1).merge_commit, notes: [] }],
};

const ok = <T extends { readonly status: number; readonly body: { readonly task: TaskDto } }>(answer: T): TaskDto => {
  expect(answer.status, JSON.stringify(answer.body)).toBeLessThan(300);
  return answer.body.task;
};

it("puts each changed Task where the server lists it, in every list the page holds", { timeout: 60_000 }, async () => {
  const app = createApp({ db: database.db, isDraining: () => false, release });
  const server = apiClient(app);
  const inTx = database.db.transaction.bind(database.db);
  const workspace = await inTx((tx) => seedWorkspace(tx));
  const { owner, agent, channelId, channelName } = workspace;
  const other = await inTx((tx) => createActor(tx, "human"));
  const hidden = await inTx((tx) => createConversation(tx, { kind: "private", name: "elsewhere" }, [other.id]));
  const { asRun: asAgent } = await inTx((tx) => startRun(tx, workspace));
  const { createApi } = (await import(new URL("../packages/web/src/api/client.ts", import.meta.url).href)) as PageClient;
  const page = createApi(owner.token, { fetch: async (input, init) => app.request(String(input), init) });
  const said = await server.send(owner, `#${channelName}`, { content: "Something to do" });
  const origin: string = said.body.message.id;

  const lists: { readonly key: readonly unknown[]; read(): Promise<TasksResponse>; data: TasksResponse }[] = [];
  const show = async (key: readonly unknown[], read: () => Promise<TasksResponse>) => void lists.push({ key: ["tasks", ...key], read, data: await read() });
  await show(["open"], () => page.tasks("open", 200));
  await show(["closed"], () => page.tasks("closed", 30));
  await show(["closed", "completion"], () => page.tasks("closed", 200));
  await show(["waiting on me"], () => page.tasksWaitingOnMe());
  await show(["outcome", "D-1"], () => page.tasksOfOutcome("D-1"));
  await show(["undeployed", "build"], () => page.tasksUndeployed());
  await show(["origin", 0, origin], () => page.tasksByOrigin([origin]));
  await show(["refs", "T-2,T-5,T-32"], () => page.tasksByRefs(["T-2", "T-5", "T-32"]));

  const seen = new Map(lists.map(({ key }) => [key.slice(1).join("/"), { most: 0, least: Infinity, placed: 0 }]));
  /** After a change to these Tasks. */
  const changed = async (what: string, ...refs: string[]): Promise<void> => {
    const { tasks } = await page.tasksByRefs(refs);
    const rows: ChangedRows = new Map(refs.map((ref) => [ref, tasks.find((task) => task.ref === ref) ?? null]));
    const before = new Map(lists.flatMap(({ data }) => data.tasks.map((task) => [task.ref, task] as const)));
    for (const list of lists) {
      const placed = placeRows(list.data, rows, listRule(list.key, owner.handle)!, (ref) => before.get(ref));
      const whole = await list.read();
      const counts = seen.get(list.key.slice(1).join("/"))!;
      if (placed !== undefined) {
        const shown = ({ tasks: all, truncated }: TasksResponse) => ({ refs: all.map(({ ref }) => ref), changed: all.filter(({ ref }) => refs.includes(ref)), truncated });
        expect(shown(placed), `${what}, ${list.key.join("/")}`).toEqual(shown(whole));
        counts.placed += 1;
      }
      counts.most = Math.max(counts.most, whole.tasks.length);
      counts.least = Math.min(counts.least, whole.tasks.length);
      list.data = whole;
    }
  };
  const update = async (caller: Parameters<typeof server.updateTask>[0], ref: string, body: Record<string, unknown>) => {
    ok(await server.updateTask(caller, ref, body));
    await changed(`${ref} ${JSON.stringify(body)}`, ref);
  };

  // Enough closed ones that the list of them is cut, a few of them with a pull request.
  for (let number = 1; number <= 31; number++) {
    const made = await inTx((tx) => insertTask(tx, owner.id, { homeId: channelId, status: "canceled" }));
    if (number % 10 === 0) await closeWithMergedPrs(database.db, made.number, [pr(number / 10)]);
    if (number === 28) for (const list of lists) list.data = await list.read();
    if (number > 28) await changed(`T-${made.number} made closed`, `T-${made.number}`);
  }

  const first = ok(await server.createTask(owner, { title: "From a message", home: `#${channelName}`, from_message: { target: `#${channelName}`, seq: said.body.message.conv_seq }, assignee: agent.handle }));
  await changed("made from a message", first.ref);
  await update(owner, first.ref, { labels: { outcome: "D-1" } });
  await update(asAgent, first.ref, { status: "in_progress" });
  await update(asAgent, first.ref, { status: "waiting", waiting_on: "answer", waiting_for: other.handle, waiting_note: "Which one?" });
  await update(asAgent, first.ref, { status: "waiting", waiting_on: "answer", waiting_for: owner.handle, waiting_note: "And this?" });
  const asked = (await page.tasksWaitingOnMe()).tasks[0]!;
  // Only someone signed in to the web app can put it off.
  const { cookie, sessionKey, host = "", origin: site = "" } = await server.webLogin(owner);
  const later = await server.call(undefined, "PUT", `/api/inbox/later/${first.workroom_conversation_id}`, {
    body: { for: "1h", waiting_event_id: asked.waiting_event_id },
    headers: { cookie, host, origin: site, [SESSION_KEY_HEADER]: sessionKey },
  });
  expect(later.status, JSON.stringify(later.body)).toBeLessThan(300);
  await changed("put off with Later", first.ref);
  await update(asAgent, first.ref, { status: "in_progress" });
  await update(owner, first.ref, { labels: { outcome: null } });
  await update(owner, first.ref, { status: "canceled" });
  await update(owner, first.ref, { status: "todo" });
  // Older than any the list of closed ones shows, opened and closed again.
  await update(owner, "T-1", { status: "todo" });
  await update(owner, "T-1", { status: "canceled" });
  await update(owner, "T-5", { status: "todo" });
  await update(owner, "T-5", { status: "backlog" });
  await update(owner, "T-31", { status: "todo" });
  await closeWithMergedPrs(database.db, 31, [pr(1), pr(2)]);
  await changed("T-31 done with one that is not live", "T-31");
  await update(owner, "T-31", { status: "todo" });
  // One the reader cannot see, named by mistake or no longer theirs to see.
  const away = await inTx((tx) => insertTask(tx, other.id, { homeId: hidden.id }));
  await changed("made where the reader is not", `T-${away.number}`, first.ref);

  for (const [key, { most, least, placed }] of seen) expect([key, most > least, placed > 10], `${key}: ${least} to ${most}, placed ${placed} times`).toEqual([key, true, true]);
});
