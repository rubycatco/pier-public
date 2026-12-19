import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import type { DocResponse, LinkNodeDto, LinksResponse, LinkTaskNodeDto, TaskDto } from "@pier/shared/protocol";

import type { Database } from "../db/client.ts";
import * as schema from "../db/schema.ts";
import { createActor, createConversation, createRealPgDatabase, legacyDirectReply, sayPrResult, seedWorkspace, type RealPgDatabase, type TestActor, type Workspace } from "../db/testing.ts";
import { createApp } from "../http/app.ts";
import { apiClient, type ApiClient } from "../http/testing.ts";

let server: RealPgDatabase;
let database: Database;
let api: ApiClient;
let workspace: Workspace;
let outsider: TestActor;
beforeAll(async () => {
  server = await createRealPgDatabase();
  database = server.connect({ maxConnections: 4 });
  api = apiClient(createApp({ db: database.db, isDraining: () => false }));
  workspace = await database.db.transaction(seedWorkspace);
  outsider = await database.db.transaction((tx) => createActor(tx, "agent"));
});
afterAll(async () => {
  await server.drop();
});

const ok = <T>(response: { status: number; body: T; error?: { code: string } | undefined }): T => {
  expect(response.error).toBeUndefined();
  return response.body;
};

const node = (links: LinksResponse, id: string): LinkNodeDto | undefined => links.nodes.find((each) => each.id === id);
const taskAt = (links: LinksResponse, ref: string): LinkTaskNodeDto => {
  const found = node(links, ref);
  if (found?.kind !== "task") throw new Error(`${ref} is not in the graph: ${links.nodes.map((each) => each.id).join(", ")}`);
  return found;
};
const edge = (links: LinksResponse, from: string, to: string) => links.edges.find((each) => each.from === from && each.to === to);
const ids = (links: LinksResponse): string[] => links.nodes.map((each) => each.id);

/** The number of the last report of `ref` among `messages`. */
const posted = (messages: readonly { kind: string; content: string; conv_seq: number }[], ref: string) =>
  messages.findLast((message) => message.kind === "projection" && message.content.startsWith(`${ref} `))?.conv_seq;

async function say(target: string, content: string, by: TestActor = workspace.owner): Promise<number> {
  return ok(await api.send(by, target, content)).message.conv_seq;
}

async function task(body: Record<string, unknown>): Promise<TaskDto> {
  return ok(await api.createTask(workspace.owner, { assignee: workspace.agent.handle, ...body })).task;
}

async function finish(ref: string, result: string): Promise<void> {
  ok(await api.updateTask(workspace.agent, ref, { status: "in_progress" }));
  ok(await api.updateTask(workspace.agent, ref, { status: "done", result }));
}

describe("GET /api/links", () => {
  it("follows a chain from where it came from to what it led to, recorded relations apart from names", async () => {
    const channel = `#${workspace.channelName}`;
    const asked = await say(channel, "Plan the iOS app.");
    const plan = await task({ title: "plan", from_message: { target: channel, seq: asked }, brief: "Plan it." });
    const split = await say(plan.ref, "Two pieces of work follow.");
    const first = await task({ title: "first piece", from_message: { target: plan.ref, seq: split }, brief: `The first piece of ${plan.ref}.` });
    const needs = await task({ title: "after the first", depends_on: [first.ref] });
    const unrelated = await task({ title: "only an example" });
    const followUp = await task({
      title: "follow-up",
      brief: `After ${first.ref} went live, two things look wrong; ${unrelated.ref} shows the same.\n\n\`${needs.ref}\` in code is no reference.`,
    });
    // Named by a Task that was itself only named: two names in a row are not a path.
    const second = await task({ title: "named twice over", brief: `Goes on from ${followUp.ref}.` });
    await finish(plan.ref, `Done: ${first.ref} does the work; see D-999 and ${second.ref}.`);

    const fromPlan = ok(await api.links(workspace.owner, plan.ref));
    expect(fromPlan.center).toBe(plan.ref);
    expect(fromPlan.nodes[0]?.id).toBe(plan.ref);
    expect(node(fromPlan, `${channel}:${asked}`)).toMatchObject({ kind: "message", side: "up", sender_handle: workspace.owner.handle });
    expect(edge(fromPlan, `${channel}:${asked}`, plan.ref)).toEqual({ from: `${channel}:${asked}`, to: plan.ref, relations: ["made_from"], at: `${channel}:${asked}` });
    expect(edge(fromPlan, plan.ref, first.ref)).toEqual({ from: plan.ref, to: first.ref, relations: ["made_from", "named_in_brief", "named_in_result"], at: `${plan.ref}:${split}` });
    expect(taskAt(fromPlan, first.ref)).toMatchObject({ side: "down", depth: 1 });
    expect(edge(fromPlan, first.ref, needs.ref)?.relations).toEqual(["needed_by"]);
    expect(taskAt(fromPlan, needs.ref).depth).toBe(2);
    expect(edge(fromPlan, first.ref, followUp.ref)).toEqual({ from: first.ref, to: followUp.ref, relations: ["named_in_brief"], at: `${followUp.ref}:2` });
    // Its result named `second`: one name, then nothing further by name.
    expect(edge(fromPlan, plan.ref, second.ref)?.relations).toEqual(["named_in_result"]);
    // Not followed: what the follow-up names besides (upstream of a downstream node), the code span, a name after a name,
    // and a Doc that does not exist.
    expect(ids(fromPlan)).not.toContain(unrelated.ref);
    expect(edge(fromPlan, needs.ref, followUp.ref)).toBeUndefined();
    expect(edge(fromPlan, followUp.ref, second.ref)).toBeUndefined();
    expect(ids(fromPlan)).not.toContain("D-999");
    expect(fromPlan.truncated).toBe(false);

    // From the follow-up, what its brief names is upstream, and from there only recorded relations go further up.
    const fromFollowUp = ok(await api.links(workspace.owner, followUp.ref));
    expect(edge(fromFollowUp, first.ref, followUp.ref)?.relations).toEqual(["named_in_brief"]);
    expect(edge(fromFollowUp, unrelated.ref, followUp.ref)?.relations).toEqual(["named_in_brief"]);
    expect(edge(fromFollowUp, plan.ref, first.ref)?.relations).toEqual(["made_from"]);
    expect(taskAt(fromFollowUp, plan.ref)).toMatchObject({ side: "up", depth: 2 });
    expect(edge(fromFollowUp, followUp.ref, second.ref)?.relations).toEqual(["named_in_brief"]);
  });

  it("follows a Task again once a recorded path reaches what a name reached first", async () => {
    const start = await task({ title: "start" });
    const between = await task({ title: "between", depends_on: [start.ref] });
    const named = await task({ title: "named, then needed", depends_on: [between.ref] });
    const further = await task({ title: "names it", brief: `Goes on from ${named.ref}.` });
    await finish(start.ref, `See ${named.ref}.`);

    const links = ok(await api.links(workspace.owner, start.ref));
    expect(edge(links, start.ref, named.ref)?.relations).toEqual(["named_in_result"]);
    expect(edge(links, between.ref, named.ref)?.relations).toEqual(["needed_by"]);
    // start → between → named is recorded, so the one name after it is still a path.
    expect(edge(links, named.ref, further.ref)?.relations).toEqual(["named_in_brief"]);
  });

  it("reports where each report was actually posted: under a channel's message, in a direct conversation, or where a reply is", async () => {
    const { owner, agent } = workspace;
    const channel = `#${workspace.channelName}`;
    const root = await say(channel, "Fix the sign-in.");
    const fromChannel = await task({ title: "from a channel", from_message: { target: channel, seq: root } });
    await finish(fromChannel.ref, "fixed");
    const reply = await say(`${channel}:${root}`, "And the sign-out.");
    const fromReply = await task({ title: "from a reply", from_message: { target: `${channel}:${root}`, seq: reply } });
    await finish(fromReply.ref, "fixed too");
    const direct = await say(`@${agent.handle}`, "Look at the push.");
    const fromDirect = await task({ title: "from a direct message", from_message: { target: `@${agent.handle}`, seq: direct } });
    await finish(fromDirect.ref, "looked");
    const inWorkroom = await say(fromChannel.ref, "One more thing.");
    const fromWorkroom = await task({ title: "from a workroom", from_message: { target: fromChannel.ref, seq: inWorkroom } });
    await finish(fromWorkroom.ref, "done here");

    const resultOf = (links: LinksResponse, ref: string) => taskAt(links, ref).reports.find((report) => report.kind === "result")?.ref;
    const channelThread = ok(await api.read(owner, `${channel}:${root}`)).messages;

    const links = ok(await api.links(owner, fromChannel.ref));
    expect(resultOf(links, fromChannel.ref)).toBe(`${channel}:${root}:${posted(channelThread, fromChannel.ref)}`);
    expect(taskAt(links, fromChannel.ref).reports.map((report) => report.kind)).toEqual(["created", "result"]);
    const workroom = ok(await api.read(owner, fromChannel.ref)).messages;
    expect(resultOf(links, fromWorkroom.ref)).toBe(`${fromChannel.ref}:${posted(workroom, fromWorkroom.ref)}`);

    expect(resultOf(ok(await api.links(owner, fromReply.ref)), fromReply.ref)).toBe(`${channel}:${root}:${posted(channelThread, fromReply.ref)}`);
    const dm = ok(await api.read(owner, `@${agent.handle}`)).messages;
    const pair = [owner.handle, agent.handle].map((handle) => handle.toLowerCase()).toSorted().join("+");
    expect(resultOf(ok(await api.links(owner, fromDirect.ref)), fromDirect.ref)).toBe(`dm:${pair}:${posted(dm, fromDirect.ref)}`);

    // The thread at the center: made here and reported here are each found, not inferred from one another.
    const thread = ok(await api.links(owner, `${channel}:${root}`));
    expect(thread.center).toBe(`thread:${channel}:${root}`);
    expect(thread.nodes[0]).toMatchObject({ kind: "thread", root: `${channel}:${root}`, conversation_target: channel, seq: root });
    expect(edge(thread, thread.center, fromChannel.ref)).toEqual({ from: thread.center, to: fromChannel.ref, relations: ["made_from", "reports_here"], at: `${channel}:${root}` });
    expect(edge(thread, thread.center, fromReply.ref)).toMatchObject({ relations: ["made_from", "reports_here"], at: `${channel}:${root}:${reply}` });
    expect(edge(thread, fromChannel.ref, fromWorkroom.ref)?.relations).toEqual(["made_from"]);
    expect([taskAt(thread, fromChannel.ref).depth, taskAt(thread, fromWorkroom.ref).depth]).toEqual([1, 2]);

    // Under a direct message, the Task made from it reports in the conversation: a thread kept there from before
    // T-669 is only where it came from.
    const dmId = ok(await api.read(owner, `@${agent.handle}`)).conversation.id;
    await database.db.transaction((tx) => legacyDirectReply(tx, dmId, direct, { senderId: owner.id, content: "a reply" }));
    const dmThread = ok(await api.links(owner, `@${agent.handle}:${direct}`));
    expect(edge(dmThread, dmThread.center, fromDirect.ref)?.relations).toEqual(["made_from"]);
  });

  it("claims no report when none was posted, and a thread with no reply yet is a center too", async () => {
    const { owner } = workspace;
    const closed = await database.db.transaction((tx) => createConversation(tx, { kind: "channel" }, [owner.id, workspace.agent.id]));
    const channel = `#${closed.name}`;
    const root = await say(channel, "Archive me.");
    const made = await task({ title: "from a channel about to close", from_message: { target: channel, seq: root } });
    await database.db.update(schema.conversations).set({ archivedAt: new Date() }).where(eq(schema.conversations.id, closed.id));
    await finish(made.ref, "done after the channel closed");
    const links = ok(await api.links(owner, made.ref));
    expect(taskAt(links, made.ref).reports.map((report) => report.kind)).toEqual(["created"]);

    const quiet = await say(`#${workspace.channelName}`, "Nobody replies to this.");
    const empty = ok(await api.links(owner, `${workspace.channelId}:${quiet}`));
    expect(empty).toMatchObject({ center: `thread:#${workspace.channelName}:${quiet}`, edges: [], truncated: false });
    expect(empty.nodes).toHaveLength(1);
  });

  it("keeps a Task a name put nearer the center where the name put it, and still draws the recorded path to it past the last hop", async () => {
    const a = await task({ title: "A" });
    const b = await task({ title: "B", depends_on: [a.ref] });
    const c = await task({ title: "C", depends_on: [b.ref] });
    const d = await task({ title: "D", depends_on: [c.ref] });
    const e = await task({ title: "E", depends_on: [d.ref] });
    await finish(a.ref, `See ${e.ref}.`);

    const links = ok(await api.links(workspace.owner, a.ref));
    expect(edge(links, a.ref, e.ref)?.relations).toEqual(["named_in_result"]);
    expect(edge(links, d.ref, e.ref)?.relations).toEqual(["needed_by"]);
    expect(taskAt(links, e.ref)).toMatchObject({ side: "down", depth: 1 });
    expect(taskAt(links, d.ref)).toMatchObject({ side: "down", depth: 3 });
    expect(links.truncated).toBe(false);
  });

  it("stops at three Task hops and at sixty nodes, and says so without counting what it left out", async () => {
    let parent = await task({ title: "chain 0" });
    const chain = [parent];
    for (let depth = 1; depth <= 4; depth += 1) {
      const said = await say(parent.ref, `step ${depth}`);
      parent = await task({ title: `chain ${depth}`, from_message: { target: parent.ref, seq: said } });
      chain.push(parent);
    }
    const [head, , , third, fourth] = chain.map((each) => each.ref);
    const deep = ok(await api.links(workspace.owner, head ?? ""));
    expect(taskAt(deep, third ?? "").depth).toBe(3);
    expect(ids(deep)).not.toContain(fourth);
    expect(deep.truncated).toBe(true);

    const wide = await task({ title: "many children" });
    const said = await say(wide.ref, "split it up");
    for (let child = 0; child < 60; child += 1) await task({ title: `child ${child}`, from_message: { target: wide.ref, seq: said } });
    const crowded = ok(await api.links(workspace.owner, wide.ref));
    expect(crowded.nodes).toHaveLength(60);
    expect(crowded.truncated).toBe(true);
  });

  it("shows only what the reader may see, and what it may not see is as missing as what does not exist", async () => {
    const { owner, agent } = workspace;
    const secret = await database.db.transaction((tx) => createConversation(tx, { kind: "private" }, [owner.id, agent.id]));
    const hidden = await task({ title: "in private", home: `#${secret.name}` });
    const open = await task({ title: "needs the private one", home: null, depends_on: [hidden.ref] });
    const named = await task({ title: "names it", home: null, brief: `Goes on from ${hidden.ref}.` });

    const seen = ok(await api.links(outsider, open.ref));
    // A dependency it may not see: its number and status, as the Task itself lists it, and nothing further.
    expect(taskAt(seen, hidden.ref)).toMatchObject({ title: null, status: "todo", assignee: null, prs: [], reports: [] });
    const fromNamed = ok(await api.links(outsider, named.ref));
    expect(ids(fromNamed)).toEqual([named.ref]);

    const missing = await api.links(outsider, hidden.ref);
    const nonexistent = await api.links(outsider, "T-999999");
    expect([missing.status, missing.error?.code]).toEqual([404, "TASK_NOT_FOUND"]);
    expect([nonexistent.status, nonexistent.error?.code]).toEqual([404, "TASK_NOT_FOUND"]);

    const privateRoot = await say(`#${secret.name}`, "secret plans");
    const thread = await api.links(outsider, `${secret.id}:${privateRoot}`);
    const noThread = await api.links(outsider, `${secret.id}:999`);
    expect(thread.error?.code).toBe("CONVERSATION_NOT_FOUND");
    expect(noThread.error?.code).toBe("CONVERSATION_NOT_FOUND");
    expect((await api.links(owner, "#general")).error?.code).toBe("INVALID_REQUEST");
  });
});

async function doc(title: string, home?: string): Promise<DocResponse["doc"]> {
  return ok(await api.createDoc(workspace.owner, { title, content: `# ${title}\n`, ...(home === undefined ? {} : { home }) })).doc;
}

describe("GET /api/links around a Doc (T-593)", () => {
  it("puts the Tasks labelled outcome=<it> under it as recorded, beside those made from it or naming it, and the Doc above such a Task", async () => {
    const { owner } = workspace;
    const route = await doc("The iOS route");
    const planned = await task({ title: "planned", labels: { outcome: route.ref } });
    const later = await task({ title: "a follow-up made elsewhere", labels: { outcome: route.ref }, brief: `Fixes what ${route.ref} left.` });
    const asked = await say(route.ref, "Who measures the cold start?");
    const fromDiscussion = await task({ title: "made from its discussion", from_message: { target: route.ref, seq: asked } });
    const naming = await task({ title: "only names it", brief: `Background: ${route.ref}.` });
    const lowercase = await task({ title: "labelled in lower case", labels: { outcome: route.ref.toLowerCase() } });
    const said = await say(planned.ref, "one more piece");
    const child = await task({ title: "a piece of the planned one", from_message: { target: planned.ref, seq: said } });
    const labelledChild = await task({ title: "a labelled piece of it", from_message: { target: planned.ref, seq: said }, labels: { outcome: route.ref } });

    const links = ok(await api.links(owner, route.ref));
    expect(links.center).toBe(route.ref);
    expect(links.nodes[0]).toMatchObject({ id: route.ref, kind: "doc", side: "center", depth: 0, title: "The iOS route" });
    expect(edge(links, route.ref, planned.ref)).toEqual({ from: route.ref, to: planned.ref, relations: ["outcome"] });
    // Labelled and named in its brief: the label is the recorded relation, listed first.
    expect(edge(links, route.ref, later.ref)?.relations).toEqual(["outcome", "named_in_brief"]);
    expect(edge(links, route.ref, fromDiscussion.ref)).toEqual({ from: route.ref, to: fromDiscussion.ref, relations: ["made_from"], at: `${route.ref}:${asked}` });
    expect(edge(links, route.ref, naming.ref)?.relations).toEqual(["named_in_brief"]);
    expect(ids(links)).not.toContain(lowercase.ref);
    // What the labelled Tasks led to is followed as from any Task.
    expect(edge(links, planned.ref, child.ref)?.relations).toEqual(["made_from"]);
    expect(taskAt(links, child.ref)).toMatchObject({ side: "down", depth: 2 });

    // From a labelled Task, the Doc is above it, and its siblings under the Doc are not followed.
    const fromTask = ok(await api.links(owner, planned.ref));
    expect(node(fromTask, route.ref)).toMatchObject({ kind: "doc", side: "up", depth: 1 });
    expect(edge(fromTask, route.ref, planned.ref)?.relations).toEqual(["outcome"]);
    expect(ids(fromTask)).not.toContain(later.ref);
    // Below the center, a Task of the same Doc is drawn by what it came from, not by a second edge from the Doc.
    expect(edge(fromTask, planned.ref, labelledChild.ref)?.relations).toEqual(["made_from"]);
    expect(edge(fromTask, route.ref, labelledChild.ref)).toBeUndefined();
    // From the Doc, it is under the Doc and under the Task it was made from.
    expect(edge(links, route.ref, labelledChild.ref)?.relations).toEqual(["outcome"]);
    expect(edge(links, planned.ref, labelledChild.ref)?.relations).toEqual(["made_from"]);
  });

  it("gives the pull requests seen merged while a Task is open, not only those recorded when it is done", async () => {
    const { owner, agent } = workspace;
    const route = await doc("Pull requests");
    const open = await task({ title: "open with a merged pull request", labels: { outcome: route.ref } });
    ok(await api.updateTask(agent, open.ref, { status: "in_progress" }));
    await database.db.insert(schema.taskWorkspaces).values({ taskId: open.id, runnerId: workspace.runnerId, repoPath: "/r", path: "/r/w", branch: "pier/x", madeBy: agent.id });
    const merged = "c".repeat(40);
    await sayPrResult(database.db, Number(open.ref.slice(2)), "o/r#8", "watching", "d".repeat(40), "watches o/r#8");
    await sayPrResult(database.db, Number(open.ref.slice(2)), "o/r#8", `merged:${merged}`, "d".repeat(40), "sees o/r#8 merged");
    await sayPrResult(database.db, Number(open.ref.slice(2)), "o/r#9", "watching", "e".repeat(40), "watches o/r#9");

    expect(taskAt(ok(await api.links(owner, route.ref)), open.ref).prs).toEqual([
      { pr: "o/r#8", url: "https://github.com/o/r/pull/8", state: "merged" },
      { pr: "o/r#9", url: "https://github.com/o/r/pull/9", state: "open" },
    ]);
    const shown = ok(await api.task(owner, open.ref)).task;
    expect(shown.merged_prs).toEqual([{ repo: "o/r", number: 8, url: "https://github.com/o/r/pull/8", merge_commit: merged, while_open: true }]);
    expect(shown.watched_prs?.map((each) => each.pr)).toEqual(["o/r#9"]);
    // Handed to a person, it is no longer watched, but what was merged for it stays merged.
    ok(await api.updateTask(owner, open.ref, { assignee: owner.handle }));
    const handed = ok(await api.task(owner, open.ref)).task;
    expect(handed.merged_prs?.map((each) => each.number)).toEqual([8]);
    expect(handed.watched_prs).toEqual([]);
  });

  it("stops at sixty nodes under a Doc and says so", async () => {
    const crowded = await doc("Crowded");
    for (let each = 0; each < 61; each += 1) await task({ title: `part ${each}`, labels: { outcome: crowded.ref } });
    const links = ok(await api.links(workspace.owner, crowded.ref));
    expect(links.nodes).toHaveLength(60);
    expect(links.truncated).toBe(true);
    expect(links.edges.every((each) => each.from === crowded.ref && each.relations[0] === "outcome")).toBe(true);
  });

  it("keeps what a Doc's own Task led to when the Tasks only naming the Doc would fill the graph (T-625)", async () => {
    const named = await doc("Named everywhere");
    const own = await task({ title: "its own Task", labels: { outcome: named.ref } });
    const said = await say(own.ref, "one piece of it");
    const piece = await task({ title: "a piece", from_message: { target: own.ref, seq: said } });
    const after = await task({ title: "after it", depends_on: [own.ref] });
    const after2 = await task({ title: "after that", depends_on: [after.ref] });
    for (let each = 0; each < 58; each += 1) await task({ title: `names it ${each}`, brief: `Background: ${named.ref}.` });

    const links = ok(await api.links(workspace.owner, named.ref));
    expect(links.nodes).toHaveLength(60);
    expect(links.truncated).toBe(true);
    expect(edge(links, named.ref, own.ref)?.relations).toEqual(["outcome"]);
    expect(edge(links, own.ref, piece.ref)?.relations).toEqual(["made_from"]);
    expect(edge(links, own.ref, after.ref)?.relations).toEqual(["needed_by"]);
    expect(edge(links, after.ref, after2.ref)?.relations).toEqual(["needed_by"]);
    expect(taskAt(links, after2.ref)).toMatchObject({ side: "down", depth: 3 });
    // The names fill what is left, nearest first, and are drawn as names.
    const naming = links.edges.filter((each) => each.relations.includes("named_in_brief"));
    expect(naming).toHaveLength(60 - 5);
    expect(naming.every((each) => each.from === named.ref && each.relations.length === 1)).toBe(true);
  });

  it("shows a Doc and its Tasks only to who may see them", async () => {
    const { owner, agent } = workspace;
    const secret = await database.db.transaction((tx) => createConversation(tx, { kind: "private" }, [owner.id, agent.id]));
    const hiddenDoc = await doc("Private route", `#${secret.name}`);
    const seenDoc = await doc("Open route");
    const hiddenTask = await task({ title: "private part", home: `#${secret.name}`, labels: { outcome: seenDoc.ref } });
    const openTask = await task({ title: "open part", home: null, labels: { outcome: hiddenDoc.ref } });

    const missing = await api.links(outsider, hiddenDoc.ref);
    const nonexistent = await api.links(outsider, "D-999999");
    expect([missing.status, missing.error?.code]).toEqual([404, "DOC_NOT_FOUND"]);
    expect([nonexistent.status, nonexistent.error?.code]).toEqual([404, "DOC_NOT_FOUND"]);
    // The open Doc: the private Task labelled with it is not there.
    expect(ids(ok(await api.links(outsider, seenDoc.ref)))).toEqual([seenDoc.ref]);
    // The open Task: the private Doc of its label is not drawn above it.
    expect(ids(ok(await api.links(outsider, openTask.ref)))).toEqual([openTask.ref]);
    expect(ids(ok(await api.links(owner, seenDoc.ref)))).toContain(hiddenTask.ref);
  });

  it("lists a Doc's Tasks page by page, open and closed, as the Doc page reads them", async () => {
    const paged = await doc("Paged");
    const made = [];
    for (let each = 0; each < 5; each += 1) made.push(await task({ title: `paged ${each}`, labels: { outcome: paged.ref } }));
    await finish(made[0]?.ref ?? "", "closed early");
    const refs: string[] = [];
    let before: string | undefined;
    for (let page = 0; page < 5; page += 1) {
      const query = `?status=all&label=outcome=${paged.ref}&limit=2${before === undefined ? "" : `&before=${before}`}`;
      const { tasks, truncated } = ok(await api.tasks(workspace.owner, query));
      refs.push(...tasks.map((each) => each.ref));
      before = tasks.at(-1)?.ref;
      if (!truncated) break;
    }
    expect(refs).toEqual(made.map((each) => each.ref).toReversed());
  });
});
