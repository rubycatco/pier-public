/**
 * What a call of `pier exec` gives the models it calls (D-385 §7.2): they have no key to read Pier with, so all they know is
 * picked here. By itself go the channel's guide, the Task or the Doc it is called from, what was said there last, and the
 * Docs, Tasks and messages that the ask and the Task name; besides those, what the agent names (`--with`, `--follow`), and
 * for an executor that the guide names, the Docs it works by (guideExecutors.ts).
 *
 * Every piece, and every picture in one, is weighed for each model by itself (origins.ts). One that a model may not have is
 * kept from that model alone, and both the model and the agent are told which and why. When the agent named it, nobody is
 * called: it is told instead, before anything has left the server.
 *
 * What models reported before, on a call or in a review, is never given by itself. It may tell of what one of these models may
 * not see, and a second look that has read the first is no second look.
 */

import { and, desc, eq, inArray, or } from "drizzle-orm";

import { docNumberOf, docRef, EXEC_LIMITS, taskRef, type ExecCodeDto, type ExecNamedDto, type ExecNotGivenDto, type ExecOriginDto, type ExecPictureDto, type ExecSourceDto } from "@pier/shared/protocol";

import { linkedAttachments } from "../attachments/attachments.ts";
import type { Actor } from "../auth/tokens.ts";
import { isRootOfConversation, root, visibleTo } from "../conversations/access.ts";
import type { DbTx } from "../db/client.ts";
import { actors, attachments, conversations, docs, docVersions, messages, panelRuns, panels, tasks } from "../db/schema.ts";
import { ApiError, InvalidRequestError, TaskConflictError } from "../errors.ts";
import { clipMaterial, execReportInSql, isExecReport, isPanelCard, loadChannelGuideForPanel } from "../panels/materials.ts";
import { loadTaskContext } from "../panels/taskContext.ts";
import { markdownRefs } from "../refs/markdownRefs.ts";
import { resolve } from "../refs/refs.ts";
import { madeFrom } from "./madePictures.ts";
import { distinctOrigins, originDto, originsKept, originsOf, sourcesOf, whyNotFor, whyNotHere, type Origin, type Place } from "./origins.ts";

const PICTURE_TYPES: ReadonlySet<string> = new Set(["image/png", "image/jpeg", "image/gif", "image/webp"]);
/** Of what was said last, how many messages are looked at, and how much of one is given. */
const TALK_MESSAGES = 40;
const TALK_MESSAGE_LENGTH = 4_000;

/** Where a call is made from: the conversation its agent's session is in. */
export interface CalledFrom {
  readonly conversationId: string;
  readonly kind: "thread" | "task" | "doc";
  readonly target: string;
  readonly origin: Place;
}

export interface GatherInput {
  readonly actor: Actor;
  readonly from: CalledFrom;
  readonly called: readonly { readonly name: string; readonly runtime: string }[];
  /** What the owner of the computer they run on lists, by runtime. */
  readonly listed: Readonly<Record<string, readonly ExecSourceDto[]>>;
  readonly ask: string;
  readonly with: readonly string[];
  readonly follow: string | undefined;
  /** Those of them that the guide names, with the Docs each works by. */
  readonly by?: ExecNamedDto | undefined;
}

/** What decides who may have it. */
interface Weighed {
  /** The conversation it stands in. */
  readonly at: Place;
  /** What it was made from besides. */
  readonly sources?: readonly Origin[] | undefined;
  /** Models reported it, on an earlier call or in a review. */
  readonly report?: boolean | undefined;
}

interface Piece extends Weighed {
  readonly ref: string;
  /** What it is, in the list of files. */
  readonly what: string;
  readonly text: string;
  readonly version?: number | undefined;
  readonly cut?: boolean | undefined;
}

export interface GivenPiece extends Piece {
  /** In the prompt itself, or a file beside it; `way`: a file that says how the executor is to work, and is not only material. */
  readonly as: "task" | "talk" | "file" | "way";
  readonly named: boolean;
  readonly notFor: readonly string[];
}

/** `kept`: it may not have it. Which channel or repository that is about is for the agent that calls, not for the model. */
export type NotGiven = ExecNotGivenDto & { readonly kept?: true };

export interface Gathered {
  readonly pieces: readonly GivenPiece[];
  readonly pictures: readonly ExecPictureDto[];
  readonly notGiven: readonly NotGiven[];
  /** Of all that at least one of them is given. */
  readonly origins: readonly ExecOriginDto[];
  readonly guide: { readonly doc: string; readonly version: number } | undefined;
  readonly follows: Follows | undefined;
}

/** The earlier call this one follows. */
export interface Follows {
  readonly ref: string;
  readonly code: ExecCodeDto | undefined;
}

const said = (row: { readonly seq: number; readonly handle: string; readonly content: string }): string =>
  `[${row.seq}] @${row.handle}: ${clipMaterial(row.content, TALK_MESSAGE_LENGTH).text}`;

export async function gather(tx: DbTx, { actor, from, called, listed, ask, with: named, follow, by }: GatherInput): Promise<Gathered> {
  const pieces: GivenPiece[] = [];
  const notGiven: NotGiven[] = [];

  /** The models that may not have it, each with why. */
  const keptFrom = ({ at, sources = [], report = false }: Weighed) => {
    const here = [at, ...(report ? sources : [])].map((origin) => whyNotHere(origin, from.origin)).find((why) => why !== undefined);
    return called.flatMap(({ name, runtime }) => {
      const reason = here ?? [at, ...sources].map((origin) => whyNotFor(runtime, origin, listed[runtime] ?? [])).find((why) => why !== undefined);
      return reason === undefined ? [] : [{ name, reason }];
    });
  };

  /** Notes who does not get it, and refuses the call when the agent asked for it. */
  const note = (ref: string, kept: readonly { readonly name: string; readonly reason: string }[], isNamed: boolean): void => {
    const [first] = kept;
    if (first === undefined) return;
    if (isNamed) {
      throw new InvalidRequestError(`Nobody was called. ${ref} cannot be given to ${kept.map(({ name }) => name).join(" and ")}: ${first.reason}. Leave it out, or call only models that may have it.`);
    }
    for (const [reason, these] of Map.groupBy(kept, (each) => each.reason)) {
      notGiven.push({ ref, reason, kept: true, ...(these.length === called.length ? {} : { names: these.map(({ name }) => name) }) });
    }
  };

  /** The models that work by a Doc: they have it whole, and not a second time as material. */
  const workBy = new Map<string, Set<string>>();
  const add = (piece: Piece, as: Exclude<GivenPiece["as"], "way">, isNamed = false): void => {
    const kept = keptFrom(piece);
    note(piece.ref, kept, isNamed);
    const notFor = new Set([...kept.map(({ name }) => name), ...(as === "file" ? (workBy.get(piece.ref) ?? []) : [])]);
    if (notFor.size < called.length) pieces.push({ ...piece, as, named: isNamed, notFor: [...notFor] });
  };

  /** A Task as its review is given it, without what models reported there. */
  const taskPiece = async (workroomId: string, at: Place) => {
    const [task] = await tx
      .select({ id: tasks.id, number: tasks.taskNumber, title: tasks.title, status: tasks.status, workroomId: tasks.workroomConversationId, assigneeId: tasks.assigneeId, createdBy: tasks.createdBy })
      .from(tasks)
      .where(eq(tasks.workroomConversationId, workroomId));
    if (task === undefined) throw new Error("A Task's conversation has no Task");
    const { text, refs, reports, holds } = await loadTaskContext(tx, task, isPanelCard);
    const ref = taskRef(task.number);
    return { piece: { ref, what: `a Task (${task.status}): ${task.title}`, text: `${ref} (${task.status}): ${task.title}\n\n${text}`, at, sources: await sourcesOf(tx, holds) } satisfies Piece, refs, reports };
  };

  const docPiece = async (conversationId: string, at: Place): Promise<Piece> => {
    const [doc] = await tx
      .select({ number: docs.docNumber, title: docs.title, version: docs.currentVersion, content: docVersions.content })
      .from(docs)
      .innerJoin(docVersions, and(eq(docVersions.docId, docs.id), eq(docVersions.version, docs.currentVersion)))
      .where(eq(docs.conversationId, conversationId));
    if (doc === undefined) throw new Error("A Doc's conversation has no Doc");
    return { ref: docRef(doc.number), what: `a Doc, version ${doc.version}: ${doc.title}`, version: doc.version, text: doc.content, at };
  };

  const originOf = async (conversationId: string): Promise<Place> => {
    const origin = (await originsOf(tx, [conversationId])).get(conversationId);
    if (origin === undefined) throw new Error("A conversation was not found");
    return origin;
  };

  /** What a reference names, whole. */
  const pieceNamed = async (asked: string): Promise<Piece> => {
    const { ref, conversation, message, metadata = {} } = await resolve(tx, actor, asked);
    const at = await originOf(conversation.id);
    if (message !== undefined) {
      const text = `[${message.conv_seq}] @${message.sender_handle}: ${message.content}`;
      return { ref, what: `a message by @${message.sender_handle}`, text, report: isPanelCard(metadata), at, sources: await sourcesOf(tx, [{ ref, metadata }]) };
    }
    return conversation.kind === "task" ? (await taskPiece(conversation.id, at)).piece : docPiece(conversation.id, at);
  };

  // The Docs that the guide has an executor work by: for that one alone, and weighed as if the agent had named them.
  let length = 0;
  const counted = new Set<string>();
  const fits = (piece: Piece): void => {
    // Also named with --with, for the others: each model has it once.
    if (counted.has(piece.ref)) return;
    counted.add(piece.ref);
    length += piece.text.length;
    if (length <= EXEC_LIMITS.withLength) return;
    throw new InvalidRequestError(
      `Nobody was called. What --with names comes to more than ${EXEC_LIMITS.withLength} characters with ${piece.ref} (${piece.text.length}). Name less, or quote in the ask the part that counts.`,
    );
  };
  const ways = new Map<string, Piece>();
  for (const { name, model, with: refs } of by?.executors ?? []) {
    for (const asked of refs) {
      // oxlint-disable-next-line no-await-in-loop -- one transaction, one after the other.
      const piece = ways.get(asked) ?? (await pieceNamed(asked).catch((error: unknown) => {
        if (!(error instanceof ApiError)) throw error;
        throw new InvalidRequestError(`Nobody was called. ${by?.guide.doc ?? "The guide"} says that ${name} works by ${asked}, and there is none, or you cannot see it.`);
      }));
      fits(piece);
      ways.set(asked, piece);
      note(piece.ref, keptFrom(piece).filter((kept) => kept.name === model), true);
      workBy.set(piece.ref, (workBy.get(piece.ref) ?? new Set()).add(model));
    }
  }
  for (const piece of ways.values()) {
    const having = workBy.get(piece.ref);
    pieces.push({ ...piece, as: "way", named: true, notFor: called.flatMap(({ name }) => (having?.has(name) === true ? [] : [name])) });
  }

  // The guide, by the rules of every other piece: it may be a Doc of another Home.
  const guide = await loadChannelGuideForPanel(tx, actor.id, from.conversationId);
  if (guide !== null) {
    const [of] = await tx.select({ conversationId: docs.conversationId }).from(docs).where(eq(docs.docNumber, docNumberOf(guide.ref.doc) ?? 0));
    if (of !== undefined) {
      const piece = { ref: guide.ref.doc, what: `the channel's guide, version ${guide.ref.version}: ${guide.title}`, version: guide.ref.version, text: guide.content };
      add({ ...piece, at: await originOf(of.conversationId) }, "file");
    }
  }

  // Where it is called from.
  const have = new Set<string>([from.target, ...(guide === null ? [] : [guide.ref.doc])]);
  const reports = new Set<string>();
  const context: string[] = [];
  if (from.kind === "task") {
    const task = await taskPiece(from.conversationId, from.origin);
    add(task.piece, "task");
    context.push(task.piece.text);
    for (const ref of task.refs) have.add(ref);
    for (const ref of task.reports) reports.add(ref);
  } else if (from.kind === "doc") {
    const doc = await docPiece(from.conversationId, from.origin);
    const { text, truncated } = clipMaterial(doc.text, EXEC_LIMITS.docLength);
    add({ ...doc, text, cut: truncated }, "file");
  }
  const talk = await lastSaid(tx, from, have, reports);
  if (talk !== undefined) add({ ref: from.target, what: "what was said last", text: talk.text, at: from.origin, sources: await sourcesOf(tx, talk.under) }, "talk");
  if (talk?.first !== undefined) context.push(talk.first);

  // What the agent named: all of it, for all of them.
  let follows: Follows | undefined;
  if (follow !== undefined) {
    const earlier = await earlierCall(tx, actor, follow);
    add({ ...earlier.piece, at: await originOf(earlier.conversationId), sources: await originsKept(tx, earlier.origins), report: true }, "file", true);
    follows = { ref: earlier.piece.ref, code: earlier.code };
    have.add(earlier.piece.ref);
  }
  for (const asked of new Set(named)) {
    // oxlint-disable-next-line no-await-in-loop -- one transaction, one after the other.
    const piece = await pieceNamed(asked);
    // Given whole to all of them already.
    if (pieces.some((each) => each.ref === piece.ref && each.text.includes(piece.text) && each.notFor.length === 0 && each.as !== "talk")) continue;
    fits(piece);
    add(piece, "file", true);
    have.add(piece.ref);
  }

  for (const [ref, having] of workBy) if (having.size === called.length) have.add(ref);

  // What the ask and the Task name, as far as it goes.
  const inAsk = new Set(markdownRefs(ask).map(({ text }) => text));
  const inContext = context.flatMap((text) => markdownRefs(text).map((found) => found.text));
  const mentioned = [...new Set([...inAsk, ...inContext])].filter((ref) => !have.has(ref) && !reports.has(ref));
  for (const ref of mentioned.slice(0, EXEC_LIMITS.mentions)) {
    let piece: Piece;
    try {
      // oxlint-disable-next-line no-await-in-loop -- as above.
      piece = await pieceNamed(ref);
    } catch (error) {
      if (!(error instanceof ApiError)) throw error;
      notGiven.push({ ref, reason: "there is none, or the agent that calls cannot see it" });
      continue;
    }
    if (have.has(piece.ref)) continue;
    // A report that is only mentioned is no more given than one that was said last.
    if (piece.report === true) {
      reports.add(piece.ref);
      continue;
    }
    have.add(piece.ref);
    const { text, truncated } = clipMaterial(piece.text, EXEC_LIMITS.mentionLength);
    add({ ...piece, text, cut: truncated }, "file");
  }
  const left = mentioned.slice(EXEC_LIMITS.mentions);
  if (left.length > 0) {
    const byName = left.filter((ref, index) => inAsk.has(ref) || (from.kind === "thread" && index < 10));
    const ref = omissions(byName, left.length - byName.length, "reference", from.kind === "task" ? " in the Task" : "");
    notGiven.push({ ref, reason: `only the first ${EXEC_LIMITS.mentions} that are mentioned are given; --with gives others` });
  }
  for (const ref of reports) if (!have.has(ref)) notGiven.push({ ref, reason: "what executors reported before is given only with --with or --follow" });

  const pictures = await picturesIn(tx, actor, ask, pieces, { keptFrom, note, names: called.map(({ name }) => name), notGiven });
  const weighed = [from.origin, ...pieces.flatMap((piece) => [piece.at, ...(piece.sources ?? [])]), ...pictures.flatMap((picture) => picture.origins)];
  return {
    pieces,
    pictures: pictures.map(({ origins: _origins, ...picture }) => picture),
    notGiven,
    origins: distinctOrigins(weighed.map(originDto)),
    guide: pieces.some((piece) => piece.ref === guide?.ref.doc) ? guide?.ref : undefined,
    follows,
  };
}

/**
 * What was said last where it is called from, newest kept, without what the Task's context holds whole; under a channel's
 * message, that message first (`first`). A report there is named in `reports`, and is not in the text.
 */
async function lastSaid(tx: DbTx, from: CalledFrom, have: ReadonlySet<string>, reports: Set<string>): Promise<{ readonly text: string; readonly first?: string | undefined; readonly under: Parameters<typeof sourcesOf>[1] } | undefined> {
  const [under] =
    from.kind !== "thread"
      ? []
      : await tx
          .select({ handle: actors.handle, content: messages.content, metadata: messages.metadata })
          .from(conversations)
          .innerJoin(messages, eq(messages.id, conversations.parentMessageId))
          .innerJoin(actors, eq(actors.id, messages.senderId))
          .where(eq(conversations.id, from.conversationId));
  const first = under === undefined ? undefined : `@${under.handle}, which the others answer: ${clipMaterial(under.content, TALK_MESSAGE_LENGTH).text}`;
  const rows = await tx
    .select({ seq: messages.convSeq, handle: actors.handle, content: messages.content, metadata: messages.metadata })
    .from(messages)
    .innerJoin(actors, eq(actors.id, messages.senderId))
    .where(and(eq(messages.conversationId, from.conversationId), or(eq(messages.kind, "chat"), execReportInSql)))
    .orderBy(desc(messages.convSeq))
    .limit(TALK_MESSAGES);
  const kept: string[] = [];
  let left: number = EXEC_LIMITS.talkLength - (first?.length ?? 0);
  for (const row of rows) {
    const ref = `${from.target}:${row.seq}`;
    const report = isExecReport(row.metadata);
    if (report) reports.add(ref);
    if (have.has(ref)) continue;
    const text = report ? `[${row.seq}] (the report of an earlier call, not shown)` : said(row);
    if (text.length + 2 > left) break;
    left -= text.length + 2;
    kept.push(text);
  }
  const text = [...(first === undefined ? [] : [first]), ...kept.toReversed()].join("\n\n");
  return text === "" ? undefined : { text, first, under: under === undefined ? [] : [{ ref: `that ${from.target} is under`, metadata: under.metadata }] };
}

/** The call whose result, or whose line, `asked` names: what was asked and all that was reported, uncut. */
async function earlierCall(tx: DbTx, actor: Actor, asked: string) {
  const { ref, conversation, message } = await resolve(tx, actor, asked);
  const [panel] =
    message === undefined
      ? []
      : await tx
          .select({ id: panels.id, status: panels.status, subject: panels.subject })
          .from(panels)
          .where(and(eq(panels.kind, "exec"), eq(panels.conversationId, conversation.id), or(eq(panels.settledMessageId, message.id), eq(panels.sourceMessageId, message.id))));
  if (panel?.subject.kind !== "exec") {
    throw new InvalidRequestError(`Nobody was called. ${ref} is not the result of a call: --follow takes the number of the message its reports came in, such as T-42:21.`);
  }
  if (panel.status === "running") throw new TaskConflictError(`Nobody was called. ${ref} is still at work: its reports come here when it is done.`);
  const { subject } = panel;
  const ran = await tx
    .select({ name: panelRuns.name, runtime: panelRuns.runtime, status: panelRuns.status, body: panelRuns.body, reason: panelRuns.failureReason })
    .from(panelRuns)
    .where(eq(panelRuns.panelId, panel.id))
    .orderBy(panelRuns.ordinal);
  const text = [
    `# What was asked\n\n${subject.ask}`,
    `Code they looked at: ${subject.code === undefined ? "none" : `${subject.code.repo} at ${subject.code.commit}`}`,
    ...(subject.not_given.length === 0 ? [] : [`Not given then: ${subject.not_given.map((each) => `${each.ref}${each.names === undefined ? "" : ` (to ${each.names.join(", ")})`}`).join("; ")}`]),
    ...ran.map((run) => `# Report of ${run.name ?? run.runtime}\n\n${run.body ?? ""}${run.status === "completed" ? "" : `${run.body === null ? "It gave no report" : "\n\nThis is not all of it"} (${run.status.replaceAll("_", " ")}): ${run.reason ?? "no reason was given"}`}`),
  ].join("\n\n");
  return { conversationId: conversation.id, origins: subject.origins, code: subject.code, piece: { ref, what: "the earlier call this one follows: what was asked, and every report", text } };
}

/** Keep what the ask names on the same line as the count of the rest. */
function omissions(listed: readonly string[], count: number, noun: string, where = ""): string {
  if (count === 0) return listed.join(", ");
  const more = `${count} more ${noun}${count === 1 ? "" : "s"}${where}`;
  return listed.length === 0 ? more : `${listed.join(", ")} and ${more}`;
}

/** The pictures in the ask and in what is given, each weighed by the conversation it was put in and, of one that an executor made, by what its call was given. */
async function picturesIn(
  tx: DbTx,
  actor: Actor,
  ask: string,
  pieces: readonly GivenPiece[],
  { keptFrom, note, names, notGiven }: {
    readonly keptFrom: (of: Weighed) => readonly { readonly name: string; readonly reason: string }[];
    readonly note: (ref: string, kept: readonly { readonly name: string; readonly reason: string }[], named: boolean) => void;
    readonly names: readonly string[];
    readonly notGiven: NotGiven[];
  },
): Promise<(ExecPictureDto & { readonly origins: readonly Origin[] })[]> {
  const found = new Map<string, { named: boolean; readonly notFor: Set<string> }>();
  for (const id of linkedAttachments(ask)) found.set(id, { named: true, notFor: new Set() });
  for (const { text, named, notFor } of pieces) {
    for (const id of linkedAttachments(text)) {
      const known = found.get(id);
      if (known === undefined) found.set(id, { named, notFor: new Set(notFor) });
      else {
        known.named ||= named;
        // Whoever has one of the texts it is in has it there.
        for (const name of known.notFor) if (!notFor.includes(name)) known.notFor.delete(name);
      }
    }
  }
  if (found.size === 0) return [];
  const rows = await tx
    .select({ id: attachments.id, conversationId: attachments.conversationId, name: attachments.filename, mime: attachments.mime, size: attachments.sizeBytes })
    .from(attachments)
    .innerJoin(conversations, eq(conversations.id, attachments.conversationId))
    .innerJoin(root, isRootOfConversation)
    .where(and(inArray(attachments.id, [...found.keys()]), visibleTo(actor.id)));
  const origins = await originsOf(tx, rows.map((row) => row.conversationId));
  const made = await madeFrom(tx, rows);
  const given: (ExecPictureDto & { readonly origins: readonly Origin[] })[] = [];
  const listed: string[] = [];
  let more = 0;
  // What the agent named comes first, such as the pictures of the report it follows: only so many are given.
  for (const [id, { named, notFor }] of [...found].toSorted(([, a], [, b]) => Number(b.named) - Number(a.named))) {
    const row = rows.find((each) => each.id === id);
    const origin = origins.get(row?.conversationId ?? "");
    if (row === undefined || origin === undefined) {
      note(`the attachment ${id}`, names.map((name) => ({ name, reason: "there is none, or the agent that calls cannot see it" })), named);
      continue;
    }
    const from = made.get(id);
    // oxlint-disable-next-line no-await-in-loop -- one transaction, one after the other.
    const sources = from === undefined ? [] : await originsKept(tx, from);
    const kept = keptFrom({ at: origin, sources, report: from !== undefined });
    // Who has none of the texts it is in is told of those, and not what the pictures in them are called.
    note(row.name, kept.filter(({ name }) => !notFor.has(name)), named);
    for (const { name } of kept) notFor.add(name);
    if (notFor.size === names.length) continue;
    const why = !PICTURE_TYPES.has(row.mime)
      ? "it is a file, and only pictures are given"
      : row.size > EXEC_LIMITS.pictureBytes
        ? `it is larger than ${EXEC_LIMITS.pictureBytes / 1024 / 1024} MB`
        : undefined;
    if (why !== undefined) notGiven.push({ ref: row.name, reason: why });
    else if (given.length >= EXEC_LIMITS.pictures) {
      if (named) listed.push(row.name);
      else more++;
    } else given.push({ id, name: row.name, mime: row.mime, ...(notFor.size === 0 ? {} : { not_for: [...notFor] }), origins: [origin, ...sources] });
  }
  if (listed.length + more > 0) notGiven.push({ ref: omissions(listed, more, "picture"), reason: `only the first ${EXEC_LIMITS.pictures} pictures are given` });
  return given;
}
