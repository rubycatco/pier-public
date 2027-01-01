/**
 * `GET /api/refs`: the places that refer to a Task, a Doc or one message, among those the reader may see (T-212).
 *
 * Found when asked: the messages and the Docs' current texts the reader may see (`visibleTo`, as
 * `pier search`) that contain one of the ways to write the reference are the candidates, and each is checked
 * as the page renders it (`refsInMarkdown`: not in code, links or HTML, and a `dm:` reference not in a quote), so
 * `T-42` does not count for `T-420`, nor a reference in a code block. Every count and page is taken after that,
 * so what the reader may not see changes neither. So old messages count without a backfill, a Doc counts by its
 * text now, and a channel's former names count while they are its own.
 *
 * Only `chat` messages are sources: events and projections are Pier's own reports. A Doc's text refers once for each
 * line that names it. Asked about a message, a Task made from it (its `origin_message_id`) that the reader may see
 * is one more reference, found by the message's id, so also for a message of an archived channel (T-219).
 *
 * `group=place` lists each place once (the conversation a message is in, a Doc with its conversation, a Task's
 * workroom), as its newest reference with how many it holds, the place with the newest reference first: a log
 * that names a Task every day is one row, not ten. `place=<conversation>` keeps one place's references. Nothing is
 * marked as read.
 */

import { setImmediate } from "node:timers/promises";

import { and, desc, eq, inArray, or, sql, type SQL } from "drizzle-orm";

import { z } from "zod";

import {
  DEFAULT_REFS_PAGE,
  MAX_REF_EXCERPT_LENGTH,
  MAX_REFS_PAGE,
  namesMessage,
  parseRef,
  REFS_GROUP_PLACE,
  type ConversationDto,
  type RefSourceDto,
  type RefsResponse,
} from "@pier/shared/protocol";

import type { Actor } from "../auth/tokens.ts";
import { findConversation, isRootOfConversation, parseTarget, root, targetFor, visibleTo, type VisibleConversation } from "../conversations/access.ts";
import type { DbPool } from "../db/client.ts";
import { actors, conversationMembers, conversations, docs, docVersions, messages, tasks } from "../db/schema.ts";
import { findDocs } from "../docs/docView.ts";
import { ConversationNotFoundError, InvalidRequestError } from "../errors.ts";
import { selectMessages, toMessageDto } from "../messages/queries.ts";
import { findTasks } from "../tasks/taskView.ts";
import { markdownRefs } from "./markdownRefs.ts";
import { passageText } from "./passage.ts";

/** `GET /api/refs?ref=<reference>[&group=place][&place=<conversation>][&offset=<n>][&limit=<n>]`. */
export const refsQuerySchema = z.strictObject({
  ref: z.string().trim().min(1, "Name a Task, a Doc or a message with ?ref=, such as T-42, D-12 or T-42:5.").max(200),
  group: z.literal(REFS_GROUP_PLACE, { error: "group=place is the one grouping: one row per place." }).optional(),
  place: z.string().trim().min(1).max(200).optional(),
  offset: z.coerce.number().int().min(0).default(0),
  limit: z.coerce.number().int().min(1).max(MAX_REFS_PAGE).default(DEFAULT_REFS_PAGE),
});
type RefsQuery = z.infer<typeof refsQuerySchema>;

/**
 * At most this many candidate messages, and Docs, are parsed for one request, newest first. A candidate already holds
 * one of the forms as itself (`containsAny`), so texts naming `T-12` or `T-1:5` take no room from `T-1`'s (T-412). A
 * single owner's workspace refers to one thing far fewer times; past it the oldest are left out.
 */
const MAX_CANDIDATES = 2_000;

/**
 * The characters of the grammar that Markdown lets a text write otherwise: an escape (`T\\-42`) or a character
 * reference (`T&#45;42`, `&num;general`), which the page renders, and links, as the character itself.
 */
const SPELLED: readonly (readonly [string, RegExp])[] = [
  ["-", /&#0*45;|&#[xX]0*2[dD];|&hyphen;|&dash;/g],
  [":", /&#0*58;|&#[xX]0*3[aA];|&colon;/g],
  ["#", /&#0*35;|&#[xX]0*23;|&num;/g],
  ["+", /&#0*43;|&#[xX]0*2[bB];|&plus;/g],
];

/** `text` with those escapes and character references written as the characters they stand for. */
export function unspelled(text: string): string {
  if (!text.includes("\\") && !text.includes("&")) return text;
  let plain = text.replace(/\\([!-/:-@[-`{-~])/g, "$1");
  for (const [character, pattern] of SPELLED) plain = plain.replace(pattern, character);
  return plain;
}

/**
 * True when `column`, with escapes and character references written out (`unspelled`), holds one of `forms` as itself,
 * as `linesReferring` first checks: not followed by a digit or by `:` and a digit, which would make it another reference
 * (`T-1` in `T-12` or `T-1:5`). It is decided here, before any limit, so that texts naming longer numbers cannot crowd out
 * the ones that refer (T-412). The grammar writes each form one way only (`T-` and `D-` in capitals, channel names and
 * handles in lowercase), so the match is case-sensitive.
 */
export const containsAny = (column: SQL, forms: ReadonlySet<string>): SQL => sql`pier_ref_plain(${column}) ~ ${loosePattern(forms)}`;

/**
 * Uses the `pier_ref_keys` GIN expression index on `column` (`messages.content` or `doc_versions.content`), where
 * each reference-shaped substring is stored as long as its number and replies go so one key equal to a form's
 * (`T-1`, not `T-12` or `T-1:5`) finds texts holding it as itself. DM keys begin at the plus so overlapping strings
 * can be indexed in one pass. Recheck the whole form with `containsAny` before any limit, including the first DM
 * handle and any former channel names (T-412, T-1741).
 */
function indexedContainsAny(column: SQL, forms: ReadonlySet<string>): SQL {
  const keys = [...forms].map((form) => {
    const key = form.startsWith("dm:") ? form.slice(form.indexOf("+")) : form;
    return sql`pier_ref_keys(${column}) @@ quote_literal(${key}::text)::tsquery`;
  });
  return and(or(...keys), containsAny(column, forms)) as SQL;
}

export function messageContainsAny(forms: ReadonlySet<string>): SQL {
  return indexedContainsAny(sql`${messages.content}`, forms);
}

export async function findRefs(db: DbPool, reader: Actor, query: RefsQuery): Promise<RefsResponse> {
  const named = await resolve(db, reader, query.ref);
  const forms = await writtenForms(db, named);
  const found = await foundSources(db, reader, forms, named.message?.id);
  const inPlace = query.place === undefined ? found : found.filter((source) => source.conversation_target === query.place);
  const sources = query.group === REFS_GROUP_PLACE ? byPlace(inPlace) : inPlace;
  return {
    ref: named.ref,
    conversation: conversationDto(named.conversation),
    ...(named.message === undefined ? {} : { message: named.message }),
    // Only the rows of this page are read with the text around them.
    sources: sources.slice(query.offset, query.offset + query.limit).map((source) => {
      const passage = source.passageOf?.();
      return { ...dtoOf(source), ...(passage === undefined ? {} : { passage }) };
    }),
    total: sources.length,
    offset: query.offset,
  };
}

export interface Named {
  /** How the reader writes it in a text, where it can be written so; else as asked. */
  readonly ref: string;
  readonly conversation: VisibleConversation;
  /** The message's number, when a message is named. */
  readonly seq?: number | undefined;
  readonly message?: ReturnType<typeof toMessageDto> | undefined;
  /** What the server keeps with that message, as it was when its text was read: what may be done with the text can rest on it. */
  readonly metadata?: Readonly<Record<string, unknown>> | undefined;
}

/**
 * What `text` names: `T-n` and `D-n` name a Task and a Doc; `<conversation>:<n>` names message n of any
 * conversation the reader may address (`T-42:5`, `#general:12`, `#general:12:3`, `@bob:7`, `@bob:7:2`, an id and
 * `:<n>`), and `dm:a+b:<n>[:<k>]` the same for one of the two. Anything the reader may not see is not found, as
 * what does not exist.
 */
export async function resolve(db: DbPool, reader: Actor, asked: string): Promise<Named> {
  let text = asked.trim();
  const written = parseRef(text);
  if (written?.kind === "dm") {
    // The same for both of its two; for anyone else it names nothing.
    // The reader by any of its names: `dm:alice+old:7` is still a renamed agent's (actors/handles.ts).
    const mine = await namesOf(db, reader.id);
    const other = mine.has(written.first) ? written.second : mine.has(written.second) ? written.first : undefined;
    if (other === undefined) throw new ConversationNotFoundError(asked, `Message ${asked} was not found`);
    text = `@${other}:${written.seq}${written.reply === undefined ? "" : `:${written.reply}`}`;
  }

  if (!namesMessage(text)) {
    const target = parseTarget(text);
    if (target.type !== "task" && target.type !== "doc") {
      throw new InvalidRequestError(
        `${asked} is not a Task, a Doc or a message. References are kept for T-<n>, D-<n> and messages, such as T-42:5, #general:12 or #general:12:3.`,
      );
    }
    const conversation = await findConversation(db, reader.id, target);
    if (conversation === undefined) throw new ConversationNotFoundError(asked);
    return { ref: conversation.target, conversation };
  }

  const at = text.lastIndexOf(":");
  const seq = Number(text.slice(at + 1));
  const container = text.slice(0, at);
  const conversation = await findConversation(db, reader.id, parseTarget(container));
  if (conversation === undefined) throw new ConversationNotFoundError(asked, `Message ${asked} was not found`);
  const [row] = await selectMessages(db).where(and(eq(messages.conversationId, conversation.id), eq(messages.convSeq, seq)));
  if (row === undefined) {
    throw new ConversationNotFoundError(asked, `Message ${asked} was not found: ${conversation.target} has ${conversation.kind === "thread" ? "replies" : "messages"} 1 to ${conversation.lastSeq}.`);
  }
  return { ref: messageRef(conversation.target, seq, reader.handle.toLowerCase()), conversation, seq, message: toMessageDto(row), metadata: row.metadata };
}

/**
 * Every way a text writes the named thing, as `formatRef` writes it: `T-42`, `#general:12` and the same with each
 * former name, `dm:alice+bob:7`. None for a message of an archived channel, whose name another may have now.
 */
export async function writtenForms(db: DbPool, named: Named): Promise<Set<string>> {
  const { conversation, seq } = named;
  const suffix = seq === undefined ? "" : `:${seq}`;
  if (conversation.kind === "task" || conversation.kind === "doc") {
    // The workroom's or the Doc's own target is `T-n` / `D-n`.
    return /^[TD]-\d+$/.test(conversation.target) ? new Set([`${conversation.target}${suffix}`]) : new Set();
  }
  if (seq === undefined) return new Set();
  if (conversation.kind === "channel" || conversation.kind === "private" || conversation.kind === "dm") {
    return new Set((await prefixesOf(db, conversation.id)).map((prefix) => `${prefix}${suffix}`));
  }
  if (conversation.kind !== "thread") return new Set();
  const [thread] = await db
    .select({ parentId: conversations.parentConversationId, rootSeq: messages.convSeq })
    .from(conversations)
    .innerJoin(messages, eq(messages.id, conversations.parentMessageId))
    .where(eq(conversations.id, conversation.id));
  if (thread?.parentId === null || thread === undefined) return new Set();
  return new Set((await prefixesOf(db, thread.parentId)).map((prefix) => `${prefix}:${thread.rootSeq}${suffix}`));
}

/** How a text names a channel's or a direct conversation's messages: `#name` (now and before), `dm:a+b`. */
async function prefixesOf(db: DbPool, conversationId: string): Promise<string[]> {
  const [conversation] = await db
    .select({ kind: conversations.kind, name: conversations.name, formerNames: conversations.formerNames, archivedAt: conversations.archivedAt })
    .from(conversations)
    .where(eq(conversations.id, conversationId));
  if (conversation === undefined) return [];
  if (conversation.kind === "channel" || conversation.kind === "private") {
    if (conversation.archivedAt !== null || conversation.name === null) return [];
    return [conversation.name, ...conversation.formerNames].map((name) => `#${name.toLowerCase()}`);
  }
  if (conversation.kind !== "dm") return [];
  const members = await db
    .select({ handle: actors.handle, formerHandles: actors.formerHandles })
    .from(conversationMembers)
    .innerJoin(actors, eq(actors.id, conversationMembers.actorId))
    .where(eq(conversationMembers.conversationId, conversationId));
  const [one, two] = members;
  if (members.length !== 2 || one === undefined || two === undefined) return [];
  // With every name each of the two has or had: a text written before a rename names it by the old one.
  const names = (member: typeof one): string[] => [...new Set([member.handle, ...member.formerHandles].map((name) => name.toLowerCase()))];
  return names(one).flatMap((a) => names(two).map((b) => `dm:${[a, b].toSorted().join("+")}`));
}

/** Every handle the actor has or had. */
async function namesOf(db: DbPool, actorId: string): Promise<Set<string>> {
  const [actor] = await db.select({ handle: actors.handle, formerHandles: actors.formerHandles }).from(actors).where(eq(actors.id, actorId));
  return new Set(actor === undefined ? [] : [actor.handle, ...actor.formerHandles].map((name) => name.toLowerCase()));
}

interface Source extends RefSourceDto {
  /** For ordering: newest first, then the later message, then a Doc's earlier line (its key is minus the line). */
  readonly sortKey: readonly [number, number, number];
  /** For a Doc's line: the text around it, cut out of the Doc when asked. */
  readonly passageOf?: (() => string | undefined) | undefined;
}

const dtoOf = ({ sortKey: _sortKey, passageOf: _passageOf, ...source }: Source): RefSourceDto => source;

/**
 * Every reference the reader may see, newest first: messages and Docs' lines naming one of `forms`, Tasks made from
 * `messageId`. With `since` (a time as Postgres writes it, compared at its precision), only those new since (T-218):
 * a message sent or a Task made at or after it, and a Doc's line that its version before then did not have.
 */
export async function sourcesOf(
  db: DbPool,
  reader: Actor,
  forms: ReadonlySet<string>,
  messageId: string | undefined,
  since?: string,
): Promise<RefSourceDto[]> {
  return (await foundSources(db, reader, forms, messageId, since)).map(dtoOf);
}

async function foundSources(
  db: DbPool,
  reader: Actor,
  forms: ReadonlySet<string>,
  messageId: string | undefined,
  since?: string,
): Promise<Source[]> {
  const written = forms.size === 0;
  const from = (column: SQL): SQL | undefined => (since === undefined ? undefined : sql`${column} >= ${since}::timestamptz`);
  const [found, foundDocs, made] = await Promise.all([
    written ? [] : messageSources(db, reader, forms, and(messageContainsAny(forms), from(sql`${messages.createdAt}`)) as SQL),
    written ? [] : docSources(db, reader, forms, since),
    messageId === undefined ? [] : tasksMadeFrom(db, reader, and(eq(tasks.originMessageId, messageId), from(sql`${tasks.createdAt}`)) as SQL),
  ]);
  return [...found, ...foundDocs, ...made]
    .toSorted((a, b) => b.sortKey[0] - a.sortKey[0] || b.sortKey[1] - a.sortKey[1] || b.sortKey[2] - a.sortKey[2]);
}

/**
 * `sources` (newest first) one row per place, as its newest reference with how many the place holds, in the
 * order of their newest: a place's row comes where its first reference would.
 */
export function byPlace<T extends RefSourceDto>(sources: readonly T[]): T[] {
  const places = new Map<string, { first: T; count: number; madeFrom: boolean }>();
  for (const source of sources) {
    const place = places.get(source.conversation_target);
    if (place === undefined) places.set(source.conversation_target, { first: source, count: 1, madeFrom: source.kind === "task" });
    else {
      place.count += 1;
      place.madeFrom ||= source.kind === "task";
    }
  }
  return [...places.values()].map(({ first, count, madeFrom }) => ({ ...first, count, ...(madeFrom ? { made_from: true } : {}) }));
}

/** The Tasks made from the message (any status, `madeFrom` says which) that the reader may see, each a reference at its workroom. */
async function tasksMadeFrom(db: DbPool, reader: Actor, madeFrom: SQL): Promise<Source[]> {
  const made = await findTasks(db, reader.id, madeFrom, MAX_CANDIDATES);
  return made.map((task) => {
    const created = new Date(task.created_at);
    return {
      ref: task.ref,
      kind: "task" as const,
      conversation_target: task.ref,
      title: task.title,
      excerpt: excerpt(task.title, ""),
      at: created.toISOString(),
      sortKey: [created.getTime(), 0, 0] as const,
    };
  });
}

/**
 * On a cold read, give other requests a turn between texts. The budget is per traversal.
 * A single text can take longer, and several traversals may be running at once.
 */
async function mapTexts<Row, Result>(rows: readonly Row[], read: (row: Row) => Result): Promise<Result[]> {
  const results: Result[] = [];
  let start = performance.now();
  for (const row of rows) {
    if (performance.now() - start >= 5) {
      await setImmediate();
      start = performance.now();
    }
    results.push(read(row));
  }
  return results;
}

async function messageSources(db: DbPool, reader: Actor, forms: ReadonlySet<string>, matches: SQL): Promise<Source[]> {
  const rows = await db
    .select({
      seq: messages.convSeq,
      content: messages.content,
      createdAt: messages.createdAt,
      senderHandle: actors.handle,
      target: targetFor(reader.id),
    })
    .from(messages)
    .innerJoin(actors, eq(actors.id, messages.senderId))
    .innerJoin(conversations, eq(conversations.id, messages.conversationId))
    .innerJoin(root, isRootOfConversation)
    .where(and(eq(messages.kind, "chat"), visibleTo(reader.id), matches))
    .orderBy(desc(messages.createdAt), desc(messages.convSeq))
    .limit(MAX_CANDIDATES);
  const me = reader.handle.toLowerCase();
  const sources = await mapTexts(rows, (row) => {
    const line = lineReferring(row.content, forms);
    if (line === undefined) return [];
    return [
      {
        ref: messageRef(row.target, row.seq, me),
        kind: "message" as const,
        conversation_target: row.target,
        seq: row.seq,
        sender_handle: row.senderHandle,
        excerpt: line,
        at: row.createdAt.toISOString(),
        sortKey: [row.createdAt.getTime(), row.seq, 0] as const,
      },
    ];
  });
  return sources.flat();
}

/** True when the latest version of the Doc in scope as `docs` contains one of `forms` (uses `idx_doc_versions_ref_keys`). */
const latestTextContains = (forms: ReadonlySet<string>, since: string | undefined): SQL => sql`EXISTS (SELECT 1 FROM ${docVersions}
  WHERE ${docVersions.docId} = ${docs.id} AND ${docVersions.version} = ${docs.currentVersion}
    AND ${indexedContainsAny(sql`${docVersions.content}`, forms)}${since === undefined ? sql`` : sql` AND ${docVersions.createdAt} >= ${since}::timestamptz`})`;

async function docSources(db: DbPool, reader: Actor, forms: ReadonlySet<string>, since: string | undefined): Promise<Source[]> {
  const matched = await findDocs(db, reader.id, latestTextContains(forms, since), MAX_CANDIDATES);
  if (matched.length === 0) return [];
  const texts = await db
    .select({ docId: docVersions.docId, content: docVersions.content })
    .from(docVersions)
    .where(or(...matched.map((doc) => and(eq(docVersions.docId, doc.id), eq(docVersions.version, doc.version)))));
  const textOf = new Map(texts.map((text) => [text.docId, text.content]));
  const before = since === undefined ? new Map<string, Set<string>>() : await linesBefore(db, matched, forms, since);
  const sources = await mapTexts(matched, (doc) => {
    const updated = new Date(doc.updated_at);
    const had = before.get(doc.id);
    // A Doc changes as a whole: its lines come in the order of its text.
    const content = textOf.get(doc.id) ?? "";
    const lines = linesReferring(content, forms).filter(({ whole }) => had?.has(whole) !== true);
    return lines.map(({ line, text }) => ({
      ref: doc.ref,
      kind: "doc" as const,
      conversation_target: doc.ref,
      title: doc.title,
      line,
      excerpt: text,
      at: updated.toISOString(),
      sortKey: [updated.getTime(), 0, -line] as const,
      passageOf: () => passageAt(content, line, forms),
    }));
  });
  return sources.flat();
}

/**
 * For each of `found`, the whole lines that referred to one of `forms` in its version before `since`: a line the reader was shown then is not new for being moved, nor for an edit elsewhere in the text.
 */
async function linesBefore(db: DbPool, found: readonly { readonly id: string }[], forms: ReadonlySet<string>, since: string): Promise<Map<string, Set<string>>> {
  const versions = await db
    .selectDistinctOn([docVersions.docId], { docId: docVersions.docId, content: docVersions.content })
    .from(docVersions)
    .where(and(inArray(docVersions.docId, found.map((doc) => doc.id)), sql`${docVersions.createdAt} < ${since}::timestamptz`))
    .orderBy(docVersions.docId, desc(docVersions.version));
  const lines = await mapTexts(versions, (version) => {
    const wholeLines = linesReferring(version.content, forms).map(({ whole }) => whole);
    return [version.docId, new Set(wholeLines)] as const;
  });
  return new Map(lines);
}

/**
 * Each line of `content` that refers to one of `forms`, once however many times, with its number, the line shortened
 * around the first, and the whole line; none when the text, parsed as the page renders it, has none.
 */
export function linesReferring(
  content: string,
  forms: ReadonlySet<string>,
): { readonly line: number; readonly text: string; readonly whole: string }[] {
  // Most texts that merely contain `T-1` name `T-12` or `T-1:5`: leave those out before parsing any Markdown.
  if (!looseMatcher(forms).test(unspelled(content))) return [];
  const lines = content.split("\n");
  const seen = new Set<number>();
  return markdownRefs(content).flatMap((each) => {
    // The grammar accepts only canonical spellings in prose, including after Markdown unescapes them.
    if (!forms.has(each.text) || seen.has(each.line)) return [];
    seen.add(each.line);
    const whole = (lines[each.line - 1] ?? "").trim();
    return [{ line: each.line, text: excerpt(whole, each.text), whole }];
  });
}

/** The text around what `linesReferring` found on `line`, from the same parse. */
function passageAt(content: string, line: number, forms: ReadonlySet<string>): string | undefined {
  const range = markdownRefs(content).find((each) => each.line === line && forms.has(each.text))?.passage;
  return range === undefined ? undefined : passageText(content, range);
}

/** The first line of `content` that refers to one of `forms`, as `linesReferring` writes it. */
export function lineReferring(content: string, forms: ReadonlySet<string>): string | undefined {
  return linesReferring(content, forms)[0]?.text;
}

/**
 * A pattern for one of `forms` not followed by a digit or by `:` and a digit, which would make it another reference.
 * JavaScript and PostgreSQL read it the same: each escaped character is itself, and `[0-9]` is ASCII digits in both.
 */
export function loosePattern(forms: ReadonlySet<string>): string {
  const escaped = [...forms].map((form) => form.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
  return `(?:${escaped.join("|")})(?![0-9]|:[0-9])`;
}

const looseMatchers = new WeakMap<ReadonlySet<string>, RegExp>();

function looseMatcher(forms: ReadonlySet<string>): RegExp {
  let matcher = looseMatchers.get(forms);
  if (matcher === undefined) {
    matcher = new RegExp(loosePattern(forms));
    looseMatchers.set(forms, matcher);
  }
  return matcher;
}

/** `line` cut to `MAX_REF_EXCERPT_LENGTH` characters, keeping `around` in view. */
export function excerpt(line: string, around: string): string {
  if (line.length <= MAX_REF_EXCERPT_LENGTH) return line;
  const at = Math.max(0, line.indexOf(around));
  const start = Math.max(0, Math.min(at - Math.floor(MAX_REF_EXCERPT_LENGTH / 3), line.length - MAX_REF_EXCERPT_LENGTH));
  const end = start + MAX_REF_EXCERPT_LENGTH;
  return `${start > 0 ? "…" : ""}${line.slice(start, end)}${end < line.length ? "…" : ""}`;
}

/**
 * How the reader names message `seq` of the conversation it addresses as `target`: `T-50:4`, `#general:12:3`,
 * an archived channel's id and `:4`; a direct conversation's as both of its two write it, `dm:alice+bob:7[:2]`.
 */
export function messageRef(target: string, seq: number, me: string): string {
  const direct = /^@([^:]+)((?::\d+)?)$/.exec(target);
  if (direct?.[1] !== undefined) {
    const pair = [direct[1].toLowerCase(), me].toSorted().join("+");
    return `dm:${pair}${direct[2] ?? ""}:${seq}`;
  }
  return `${target}:${seq}`;
}

export function conversationDto(conversation: VisibleConversation): ConversationDto {
  return {
    id: conversation.id,
    kind: conversation.kind,
    name: conversation.name,
    target: conversation.target,
    ...(conversation.archivedAt === null ? {} : { archived_at: conversation.archivedAt.toISOString() }),
  };
}
