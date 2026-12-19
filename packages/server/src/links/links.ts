/**
 * `GET /api/links?center=<T-n, D-n or a thread>` (T-591): the work around one Task, one Doc or one thread, as a
 * graph read when asked from what is recorded. See `LinksResponse` for what it holds.
 *
 * From a Task, upstream is what it came from (its origin message, or the Task or Doc whose conversation that message
 * is in), what it needs done first, and what its brief names; downstream, the Tasks made in its workroom, those that
 * need it, the Tasks whose briefs name it, and what its result names. A Doc is upstream of the Tasks labelled
 * `outcome=<it>` (T-593): from a Doc, downstream is those Tasks, the Tasks made from its conversation and those whose
 * briefs name it. Upstream nodes are followed only upstream and
 * downstream ones only downstream, Task by Task up to `LINKS_MAX_DEPTH` hops, so siblings and cousins stay out.
 *
 * A name written in a text is a weaker link than a recorded one: a path follows at most one. The graph is walked
 * twice (T-625): first only along paths that took no name, as far as they go, then level by level the paths that
 * took one, and what lies past the last hop. As the graph stops growing at `LINKS_MAX_NODES`, what is cut is what
 * the second walk adds, so a Doc named in many briefs still shows the work its own Tasks led to. A graph that is not cut is the same as
 * when walked once: each node sits where its shortest path puts it, a recorded one on a tie. Only what the reader
 * may see is read, before anything is followed, ordered or counted; a dependency the reader may not see stays a
 * number and a status, as on the Task itself, and leads nowhere.
 */

import { and, eq, inArray, or, sql } from "drizzle-orm";

import {
  LINK_RELATIONS,
  LINKS_MAX_DEPTH,
  LINKS_MAX_NODES,
  OUTCOME_LABEL,
  docNumberOf,
  outcomeOf,
  taskNumberOf,
  type LinkEdgeDto,
  type LinkNodeDto,
  type LinkRelation,
  type LinksResponse,
  type LinkSide,
  type LinkTaskNodeDto,
  type TaskDto,
  type TaskLinkDto,
} from "@pier/shared/protocol";

import type { Actor } from "../auth/tokens.ts";
import { findConversation, parseTarget, threadParentOf } from "../conversations/access.ts";
import type { DbPool } from "../db/client.ts";
import { conversations, docs, messages, tasks } from "../db/schema.ts";
import { findDocs } from "../docs/docView.ts";
import { ConversationNotFoundError, DocNotFoundError, InvalidRequestError, TaskNotFoundError } from "../errors.ts";
import type { RuntimeRelease } from "../release.ts";
import { writtenForms } from "../refs/refs.ts";
import { findTasks, namedBy } from "../tasks/taskView.ts";
import {
  briefsNaming,
  briefsOf,
  dependentsOf,
  docsByConversation,
  excerptOf,
  messageAt,
  messagesById,
  namesIn,
  prsOf,
  refOfRow,
  reportedIn,
  reportsOf,
  resolveNames,
  tasksByWorkroom,
  tasksMadeIn,
  type MessageRow,
  type Named,
} from "./linkReads.ts";

/** Replies of a thread whose references are looked for in briefs. */
const MAX_THREAD_REPLY_FORMS = 200;

/** A Task to follow further: which way, and whether its path already took a name. */
interface Pending {
  readonly task: TaskDto;
  readonly side: "up" | "down";
  readonly named: boolean;
}

/** Something found next to a node of the graph, to add in order. */
interface Found {
  readonly node: LinkNodeDto;
  /** Set when it is a Task the reader may see, to follow further. */
  readonly task?: TaskDto | undefined;
  readonly from: string;
  readonly to: string;
  readonly relation: LinkRelation;
  readonly at?: string | undefined;
  readonly side: "up" | "down";
  readonly named: boolean;
}

const isNamed = (relation: LinkRelation): boolean => relation === "named_in_brief" || relation === "named_in_result";

function taskNode(task: TaskDto, side: LinkSide, depth: number): LinkTaskNodeDto {
  return {
    id: task.ref,
    kind: "task",
    side,
    depth,
    ref: task.ref,
    title: task.title,
    status: task.status,
    assignee: task.assignee,
    created_by: task.created_by,
    prs: prsOf(task),
    reports: [],
  };
}

/** A dependency the reader may not see: its number and status, as `depends_on` gives them. */
function hiddenTaskNode(link: TaskLinkDto, side: LinkSide, depth: number): LinkTaskNodeDto {
  return { id: link.ref, kind: "task", side, depth, ref: link.ref, title: null, status: link.status, assignee: null, created_by: null, prs: [], reports: [] };
}

function messageNode(row: MessageRow, reader: Actor, side: LinkSide, depth: number): LinkNodeDto {
  const ref = refOfRow(row, reader);
  return {
    id: ref,
    kind: "message",
    side,
    depth,
    ref,
    conversation_target: row.target,
    seq: row.seq,
    conversation_kind: row.conversationKind,
    sender_handle: row.senderHandle,
    excerpt: excerptOf(row.content),
  };
}

const sideOrder = (node: LinkNodeDto): number => (node.side === "center" ? 0 : node.side === "up" ? 1 : 2);

class Graph {
  readonly nodes = new Map<string, LinkNodeDto>();
  /** The Tasks shown that the reader may see, by reference. */
  readonly tasks = new Map<string, TaskDto>();
  /**
   * How each Task has been followed, by side and reference: whether its path took a name, and how far it was. Kept
   * apart from the nodes shown, so that a Task is followed again when a path reaches it that is shorter, or that
   * took no name where the one before took one.
   */
  readonly followed = new Map<string, { readonly named: boolean; readonly depth: number }>();
  readonly edges = new Map<string, { from: string; to: string; relations: Set<LinkRelation>; at?: string | undefined }>();
  truncated = false;

  add(node: LinkNodeDto): boolean {
    if (this.nodes.has(node.id)) return true;
    if (this.nodes.size >= LINKS_MAX_NODES) {
      this.truncated = true;
      return false;
    }
    this.nodes.set(node.id, node);
    return true;
  }

  link(from: string, to: string, relation: LinkRelation, at: string | undefined): void {
    if (from === to || !this.nodes.has(from) || !this.nodes.has(to)) return;
    const key = `${from}\n${to}`;
    const edge = this.edges.get(key) ?? { from, to, relations: new Set<LinkRelation>() };
    edge.relations.add(relation);
    edge.at ??= at;
    this.edges.set(key, edge);
  }

  response(center: string): LinksResponse {
    const nodes = [...this.nodes.values()].map((node, index) => ({ node, index }));
    const sorted = nodes.toSorted((a, b) => sideOrder(a.node) - sideOrder(b.node) || a.node.depth - b.node.depth || a.index - b.index);
    const edges: LinkEdgeDto[] = [...this.edges.values()].map(({ from, to, relations, at }) => ({
      from,
      to,
      relations: LINK_RELATIONS.filter((relation) => relations.has(relation)),
      ...(at === undefined ? {} : { at }),
    }));
    return { center, nodes: sorted.map(({ node }) => node), edges, truncated: this.truncated };
  }
}

export async function getLinks(
  db: DbPool,
  reader: Actor,
  centerText: string,
  { release }: { readonly release?: RuntimeRelease | undefined } = {},
): Promise<LinksResponse> {
  const center = centerText.trim();
  const graph = new Graph();
  /** What the first walk found but leaves for the second, by depth. */
  const later = new Map<number, Found[]>();
  const defer = (found: readonly Found[], depth: number): void => {
    if (found.length > 0) later.set(depth, [...(later.get(depth) ?? []), ...found]);
  };
  /** Of what was found at `depth`, what the first walk places now: recorded paths within the last hop. */
  const recordedNow = (found: readonly Found[], depth: number): Found[] => {
    const placed: Found[] = [];
    const rest: Found[] = [];
    for (const each of found) (!each.named && depth <= LINKS_MAX_DEPTH ? placed : rest).push(each);
    defer(rest, depth);
    return placed;
  };
  let frontier: Pending[];
  let centerId: string;
  /** How many Task hops from the center the frontier is. */
  let reached: number;
  if (taskNumberOf(center) !== undefined) {
    const where = namedBy(center);
    const [task] = where === undefined ? [] : await findTasks(db, reader.id, where, 1);
    if (task === undefined) throw new TaskNotFoundError(center);
    centerId = task.ref;
    graph.add(taskNode(task, "center", 0));
    graph.tasks.set(task.ref, task);
    graph.followed.set(`up ${task.ref}`, { named: false, depth: 0 }).set(`down ${task.ref}`, { named: false, depth: 0 });
    frontier = [
      { task, side: "up", named: false },
      { task, side: "down", named: false },
    ];
    reached = 0;
  } else if (docNumberOf(center) !== undefined) {
    const doc = await docCenter(db, reader, center);
    centerId = doc.id;
    graph.add(doc.node);
    frontier = place(graph, recordedNow(await doc.found(), 1), 1);
    reached = 1;
  } else {
    const thread = await threadCenter(db, reader, center);
    centerId = thread.id;
    graph.add(thread.node);
    // What leads from the thread is one hop away: the Tasks made or reporting there, or naming it.
    frontier = place(graph, recordedNow(await thread.found(), 1), 1);
    reached = 1;
  }

  // First the paths that took no name, as far as they go.
  for (let depth = reached; frontier.length > 0; depth += 1) {
    frontier = place(graph, recordedNow(await around(db, reader, frontier, depth + 1), depth + 1), depth + 1);
  }
  // Then, level by level, what was left for later: the names, what they lead to, and what lies past the last hop.
  for (let depth = 1; [...later.keys()].some((each) => each >= depth); depth += 1) {
    const pending = place(graph, later.get(depth) ?? [], depth);
    later.delete(depth);
    defer(await around(db, reader, pending, depth + 1), depth + 1);
  }

  linkOutcomes(graph);
  addPrs(graph, release);
  await addReports(db, reader, graph);
  return graph.response(centerId);
}

/** What was found next to the pending Tasks, each at `depth`. */
async function around(db: DbPool, reader: Actor, pending: readonly Pending[], depth: number): Promise<Found[]> {
  return [
    ...(await upstreamOf(db, reader, pending.filter((each) => each.side === "up"), depth)),
    ...(await downstreamOf(db, reader, pending.filter((each) => each.side === "down"), depth)),
  ];
}

/**
 * Adds what was found at `depth`, recorded relations first, and returns the Tasks to follow from there: each Task
 * once per side, or again when a path reaches it that is shorter, or that took no name where the one before took
 * one. A node already in the graph moves up to `depth` when that is nearer the center, even when the graph is full.
 * A Task found past `LINKS_MAX_DEPTH` is not added: the answer only says something was left out.
 */
function place(graph: Graph, found: readonly Found[], depth: number): Pending[] {
  const next: Pending[] = [];
  const ordered = found.toSorted((a, b) => Number(a.named) - Number(b.named));
  for (const each of ordered) {
    const placed = graph.nodes.get(each.node.id);
    if (placed === undefined && each.node.kind === "task" && depth > LINKS_MAX_DEPTH) {
      graph.truncated = true;
      continue;
    }
    if (placed !== undefined && placed.side !== "center" && depth < placed.depth) {
      graph.nodes.set(placed.id, { ...placed, side: each.node.side, depth });
    }
    if (!graph.add(each.node)) continue;
    if (each.task !== undefined) graph.tasks.set(each.task.ref, each.task);
    graph.link(each.from, each.to, each.relation, each.at);
    if (each.task === undefined || depth > LINKS_MAX_DEPTH) continue;
    const key = `${each.side} ${each.task.ref}`;
    const before = graph.followed.get(key);
    if (before === undefined || depth < before.depth || (before.named && !each.named)) {
      graph.followed.set(key, { named: each.named, depth });
      next.push({ task: each.task, side: each.side, named: each.named });
    }
  }
  return next;
}

/** A node for what a name turned out to be. */
function namedNode(named: Named, reader: Actor, side: "up" | "down", depth: number): { node: LinkNodeDto; task?: TaskDto } {
  if (named.kind === "task") return { node: taskNode(named.task, side, depth), task: named.task };
  if (named.kind === "doc") return { node: { id: named.ref, kind: "doc", side, depth, ref: named.ref, title: named.title } };
  return { node: messageNode(named.row, reader, side, depth) };
}

async function upstreamOf(db: DbPool, reader: Actor, pending: readonly Pending[], depth: number): Promise<Found[]> {
  if (pending.length === 0) return [];
  const found: Found[] = [];
  const named = (each: Pending, relation: LinkRelation): boolean => each.named || isNamed(relation);

  // What each came from.
  const origins = await messagesById(db, reader, pending.flatMap(({ task }) => (task.origin_message_id === null ? [] : [task.origin_message_id])));
  const inConversations = [...origins.values()];
  const parents = await tasksByWorkroom(db, reader, inConversations.filter((row) => row.conversationKind === "task").map((row) => row.conversationId));
  const parentDocs = await docsByConversation(db, reader, inConversations.filter((row) => row.conversationKind === "doc").map((row) => row.conversationId));
  for (const each of pending) {
    const origin = each.task.origin_message_id === null ? undefined : origins.get(each.task.origin_message_id);
    if (origin === undefined) continue;
    const at = refOfRow(origin, reader);
    const parent = parents.get(origin.conversationId);
    const doc = parentDocs.get(origin.conversationId);
    const node =
      parent !== undefined
        ? { node: taskNode(parent, "up", depth), task: parent }
        : doc !== undefined
          ? { node: { id: doc.ref, kind: "doc" as const, side: "up" as const, depth, ref: doc.ref, title: doc.title } }
          : { node: messageNode(origin, reader, "up", depth) };
    found.push({ ...node, from: node.node.id, to: each.task.ref, relation: "made_from", at, side: "up", named: each.named });
  }

  // The Doc each is part of (its label `outcome=D-n`), among those the reader may see.
  const outcomes = new Map(pending.flatMap((each) => {
    const doc = outcomeOf(each.task.labels);
    return doc === undefined ? [] : [[each.task.ref, doc] as const];
  }));
  const outcomeDocs = await docsByRef(db, reader, [...new Set(outcomes.values())]);
  for (const each of pending) {
    const doc = outcomeDocs.get(outcomes.get(each.task.ref) ?? "");
    if (doc === undefined) continue;
    found.push({ node: { id: doc.ref, kind: "doc", side: "up", depth, ref: doc.ref, title: doc.title }, from: doc.ref, to: each.task.ref, relation: "outcome", side: "up", named: each.named });
  }

  // What each needs done first.
  const needed = pending.flatMap(({ task }) => task.depends_on.filter((link) => link.title !== null).map((link) => link.ref));
  const neededTasks = new Map(
    needed.length === 0
      ? []
      : (await findTasks(db, reader.id, inArray(tasks.taskNumber, needed.map((ref) => taskNumberOf(ref) ?? 0)), needed.length)).map((task) => [task.ref, task]),
  );
  for (const each of pending) {
    for (const link of each.task.depends_on) {
      const task = neededTasks.get(link.ref);
      const node = task === undefined ? hiddenTaskNode(link, "up", depth) : taskNode(task, "up", depth);
      found.push({ node, task, from: link.ref, to: each.task.ref, relation: "needed_by", side: "up", named: each.named });
    }
  }

  // What each brief names, on paths that took no name yet.
  const unnamed = pending.filter((each) => !each.named);
  const briefs = await briefsOf(db, unnamed.map(({ task }) => task.workroom_conversation_id));
  const namesByTask = unnamed.map((each) => ({ each, names: namesIn(briefs.get(each.task.workroom_conversation_id)?.content ?? "") }));
  const resolved = await resolveNames(db, reader, namesByTask.map(({ names }) => names));
  for (const { each, names } of namesByTask) {
    for (const { text } of names) {
      const what = resolved.get(text);
      if (what === undefined) continue;
      // A message in its own workroom is the Task talking about itself.
      if (what.kind === "message" && what.row.conversationId === each.task.workroom_conversation_id) continue;
      if (what.kind === "task" && what.task.ref === each.task.ref) continue;
      const node = namedNode(what, reader, "up", depth);
      found.push({ ...node, from: node.node.id, to: each.task.ref, relation: "named_in_brief", at: `${each.task.ref}:2`, side: "up", named: named(each, "named_in_brief") });
    }
  }
  return found;
}

async function downstreamOf(db: DbPool, reader: Actor, pending: readonly Pending[], depth: number): Promise<Found[]> {
  if (pending.length === 0) return [];
  const found: Found[] = [];
  const byWorkroom = new Map(pending.map((each) => [each.task.workroom_conversation_id, each]));
  const byRef = new Map(pending.map((each) => [each.task.ref, each]));
  const limit = LINKS_MAX_NODES + 1;

  // The Tasks made in each workroom.
  const children = await tasksMadeIn(db, reader, inArray(messages.conversationId, [...byWorkroom.keys()]), limit);
  const childOrigins = await messagesById(db, reader, children.flatMap((child) => (child.origin_message_id === null ? [] : [child.origin_message_id])));
  for (const child of children) {
    const origin = child.origin_message_id === null ? undefined : childOrigins.get(child.origin_message_id);
    const parent = origin === undefined ? undefined : byWorkroom.get(origin.conversationId);
    if (origin === undefined || parent === undefined) continue;
    found.push({ node: taskNode(child, "down", depth), task: child, from: parent.task.ref, to: child.ref, relation: "made_from", at: refOfRow(origin, reader), side: "down", named: parent.named });
  }

  // The Tasks that need each.
  for (const dependent of await dependentsOf(db, reader, pending.map(({ task }) => task.id), limit)) {
    for (const link of dependent.depends_on) {
      const needed = byRef.get(link.ref);
      if (needed === undefined) continue;
      found.push({ node: taskNode(dependent, "down", depth), task: dependent, from: needed.task.ref, to: dependent.ref, relation: "needed_by", side: "down", named: needed.named });
    }
  }

  const unnamed = pending.filter((each) => !each.named);
  // The Tasks whose briefs name each, checked as the page renders the brief.
  found.push(...(await namingBriefs(db, reader, new Map(unnamed.map((each) => [each.task.ref, each.task.ref])), depth)));

  // What each result names.
  const namesByTask = unnamed.map((each) => ({ each, names: namesIn(each.task.result?.summary ?? "") }));
  const resolved = await resolveNames(db, reader, namesByTask.map(({ names }) => names));
  for (const { each, names } of namesByTask) {
    for (const { text } of names) {
      const what = resolved.get(text);
      if (what === undefined) continue;
      if (what.kind === "message" && what.row.conversationId === each.task.workroom_conversation_id) continue;
      if (what.kind === "task" && what.task.ref === each.task.ref) continue;
      const node = namedNode(what, reader, "down", depth);
      found.push({ ...node, from: each.task.ref, to: node.node.id, relation: "named_in_result", side: "down", named: true });
    }
  }
  return found;
}

/**
 * The Tasks whose briefs name one of `forms` (each the way a text writes something, mapped to the node it stands
 * for), each as a downstream node linked from that node. The index finds candidates; the brief's Markdown decides.
 */
async function namingBriefs(db: DbPool, reader: Actor, forms: ReadonlyMap<string, string>, depth: number): Promise<Found[]> {
  const briefs = await briefsNaming(db, reader, new Set(forms.keys()));
  if (briefs.length === 0) return [];
  const owners = await tasksByWorkroom(db, reader, briefs.map((brief) => brief.conversationId));
  const found: Found[] = [];
  for (const brief of briefs) {
    const owner = owners.get(brief.conversationId);
    if (owner === undefined) continue;
    for (const { text } of namesIn(brief.content)) {
      const from = forms.get(text);
      if (from === undefined || from === owner.ref) continue;
      found.push({ node: taskNode(owner, "down", depth), task: owner, from, to: owner.ref, relation: "named_in_brief", at: `${owner.ref}:2`, side: "down", named: true });
    }
  }
  return found;
}

/** The thread at the center and, once asked, what leads from it. */
async function threadCenter(db: DbPool, reader: Actor, text: string): Promise<{ id: string; node: LinkNodeDto; found: () => Promise<Found[]> }> {
  const target = parseTarget(text);
  if (target.type !== "thread") {
    throw new InvalidRequestError(`${text} is not a Task, a Doc or a thread. Name a Task (T-42), a Doc (D-12) or a thread (#general:12, @bob:7, <conversation id>:12).`);
  }
  const parent = await findConversation(db, reader.id, threadParentOf(target).target);
  if (parent === undefined) throw new ConversationNotFoundError(text);
  const rootRow = await messageAt(db, reader, parent.id, target.seq);
  if (rootRow === undefined) throw new ConversationNotFoundError(text, `Message ${target.seq} of ${parent.target} was not found`);
  const [thread] = await db
    .select({ id: conversations.id, lastSeq: conversations.lastSeq })
    .from(conversations)
    .where(and(eq(conversations.kind, "thread"), eq(conversations.parentMessageId, rootRow.id)));
  const rootRef = refOfRow(rootRow, reader);
  const id = `thread:${rootRef}`;
  const node: LinkNodeDto = {
    id,
    kind: "thread",
    side: "center",
    depth: 0,
    root: rootRef,
    conversation_target: rootRow.target,
    seq: rootRow.seq,
    conversation_kind: rootRow.conversationKind,
    sender_handle: rootRow.senderHandle,
    excerpt: excerptOf(rootRow.content),
  };

  const found = async (): Promise<Found[]> => {
    const results: Found[] = [];
    // Made from its root or one of its replies.
    const madeHere = await tasksMadeIn(db, reader, or(eq(messages.id, rootRow.id), thread === undefined ? undefined : eq(messages.conversationId, thread.id)) ?? eq(messages.id, rootRow.id), LINKS_MAX_NODES + 1);
    const origins = await messagesById(db, reader, madeHere.flatMap((task) => (task.origin_message_id === null ? [] : [task.origin_message_id])));
    for (const task of madeHere) {
      const origin = task.origin_message_id === null ? undefined : origins.get(task.origin_message_id);
      if (origin === undefined) continue;
      results.push({ node: taskNode(task, "down", 1), task, from: id, to: task.ref, relation: "made_from", at: refOfRow(origin, reader), side: "down", named: false });
    }
    // Reported here, as found: a Task made from a direct conversation's message reports in the conversation, not here.
    if (thread !== undefined) {
      const reported = await reportedIn(db, reader, thread.id);
      const numbers = [...reported.keys()].flatMap((ref) => {
        const number = taskNumberOf(ref);
        return number === undefined ? [] : [number];
      });
      const reporting = numbers.length === 0 ? [] : await findTasks(db, reader.id, inArray(tasks.taskNumber, numbers), numbers.length);
      for (const task of reporting) {
        results.push({ node: taskNode(task, "down", 1), task, from: id, to: task.ref, relation: "reports_here", at: reported.get(task.ref), side: "down", named: false });
      }
    }
    // Named in a brief: the root, or one of its replies.
    const rootForms = await writtenForms(db, reader, { ref: rootRef, conversation: parent, seq: target.seq });
    const forms = new Map<string, string>();
    for (const form of rootForms) {
      forms.set(form, id);
      for (let reply = 1; reply <= Math.min(thread?.lastSeq ?? 0, MAX_THREAD_REPLY_FORMS); reply += 1) forms.set(`${form}:${reply}`, id);
    }
    results.push(...(await namingBriefs(db, reader, forms, 1)));
    return results;
  };
  return { id, node, found };
}

/** The visible Docs of these references, by reference. */
async function docsByRef(db: DbPool, reader: Actor, refs: readonly string[]): Promise<Map<string, { readonly ref: string; readonly title: string }>> {
  const numbers = refs.flatMap((ref) => {
    const number = docNumberOf(ref);
    return number === undefined ? [] : [number];
  });
  if (numbers.length === 0) return new Map();
  const found = await findDocs(db, reader.id, inArray(docs.docNumber, numbers), numbers.length);
  return new Map(found.map((doc) => [doc.ref, { ref: doc.ref, title: doc.title }]));
}

/**
 * The Doc at the center and, once asked, what leads from it: the Tasks labelled `outcome=<it>`, those made from a
 * message in its conversation, and those whose briefs name it.
 */
async function docCenter(db: DbPool, reader: Actor, text: string): Promise<{ id: string; node: LinkNodeDto; found: () => Promise<Found[]> }> {
  const number = docNumberOf(text) ?? 0;
  const [doc] = await findDocs(db, reader.id, eq(docs.docNumber, number), 1);
  if (doc === undefined) throw new DocNotFoundError(text);
  const id = doc.ref;
  const node: LinkNodeDto = { id, kind: "doc", side: "center", depth: 0, ref: doc.ref, title: doc.title };
  const found = async (): Promise<Found[]> => {
    const results: Found[] = [];
    const limit = LINKS_MAX_NODES + 1;
    const labelled = await findTasks(db, reader.id, sql`${tasks.labels} @> ${JSON.stringify({ [OUTCOME_LABEL]: doc.ref })}::jsonb`, limit);
    for (const task of labelled) {
      results.push({ node: taskNode(task, "down", 1), task, from: id, to: task.ref, relation: "outcome", side: "down", named: false });
    }
    const madeHere = await tasksMadeIn(db, reader, eq(messages.conversationId, doc.conversation_id), limit);
    const origins = await messagesById(db, reader, madeHere.flatMap((task) => (task.origin_message_id === null ? [] : [task.origin_message_id])));
    for (const task of madeHere) {
      const origin = task.origin_message_id === null ? undefined : origins.get(task.origin_message_id);
      if (origin === undefined) continue;
      results.push({ node: taskNode(task, "down", 1), task, from: id, to: task.ref, relation: "made_from", at: refOfRow(origin, reader), side: "down", named: false });
    }
    results.push(...(await namingBriefs(db, reader, new Map([[doc.ref, id]]), 1)));
    return results;
  };
  return { id, node, found };
}

/**
 * An `outcome` edge from each Doc in the graph to each Task in it labelled with that Doc: all of them from the Doc at
 * the center; from a Doc above the center, only the center and the Tasks above it, as what is below the center is
 * drawn by what it led to, not by the work it is also part of.
 */
function linkOutcomes(graph: Graph): void {
  for (const task of graph.tasks.values()) {
    const ref = outcomeOf(task.labels);
    const doc = ref === undefined ? undefined : graph.nodes.get(ref);
    const placed = graph.nodes.get(task.ref);
    if (doc?.kind !== "doc" || placed === undefined) continue;
    if (doc.side === "center" || (doc.side === "up" && placed.side !== "down")) graph.link(doc.id, task.ref, "outcome", undefined);
  }
}

/** Each Task's pull requests, the merged ones said on this server or not when the release can tell. */
function addPrs(graph: Graph, release: RuntimeRelease | undefined): void {
  for (const task of graph.tasks.values()) {
    const node = graph.nodes.get(task.ref);
    if (node?.kind === "task") graph.nodes.set(task.ref, { ...node, prs: prsOf(task, release) });
  }
}

/** Where each Task in the graph reported, as found. */
async function addReports(db: DbPool, reader: Actor, graph: Graph): Promise<void> {
  const shown = [...graph.tasks.values()];
  const origins = await messagesById(db, reader, shown.flatMap((task) => (task.origin_message_id === null ? [] : [task.origin_message_id])));
  const originOf = new Map<string, MessageRow>();
  for (const task of shown) {
    const origin = task.origin_message_id === null ? undefined : origins.get(task.origin_message_id);
    if (origin !== undefined) originOf.set(task.ref, origin);
  }
  const reports = await reportsOf(db, reader, originOf);
  for (const [ref, found] of reports) {
    const node = graph.nodes.get(ref);
    if (node?.kind === "task") graph.nodes.set(ref, { ...node, reports: found });
  }
}
