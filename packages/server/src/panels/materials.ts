/**
 * Trusted static material assembly, scope-checked reference expansion (`sameRoot || everyoneSees`), external URL
 * disclosure (`Not fetched: ...`), and deterministic Markdown synthesis for isolated `review` panels (T-1229).
 */

import { createHash } from "node:crypto";

import { and, asc, eq, isNull, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";

import {
  docNumberOf,
  docRef,
  PANEL_KINDS,
  PANEL_LIMITS,
  taskNumberOf,
  taskRef,
  type PanelConclusionDto,
  type PanelFindingDto,
  type PanelGuideRefDto,
  type PanelModelRunDto,
  type PanelScopeQuestionDto,
  type PanelSubjectDto,
} from "@pier/shared/protocol";

import { channelNamed, isRootOfConversation, root, visibleTo } from "../conversations/access.ts";
import type { DbPool, DbTx } from "../db/client.ts";
import { actors, conversations, docs, docVersions, messages, tasks } from "../db/schema.ts";

/** Key in `messages.metadata` holding the settled `PanelConclusionDto`. */
export const PANEL_CONCLUSION_KEY = "panel";

export function panelConclusionOf(metadata: Readonly<Record<string, unknown>>): PanelConclusionDto | undefined {
  const value = metadata[PANEL_CONCLUSION_KEY];
  if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
  const record = value as Record<string, unknown>;
  return typeof record.panel_id === "string" && (PANEL_KINDS as readonly unknown[]).includes(record.kind) ? (value as PanelConclusionDto) : undefined;
}

/** Whether a message is the card of a panel of any kind: what models found that Pier called in. */
export const isPanelCard = (metadata: Readonly<Record<string, unknown>>): boolean => panelConclusionOf(metadata) !== undefined;

/** Whether a message is what models called with `pier exec` reported. */
export const isExecReport = (metadata: Readonly<Record<string, unknown>>): boolean => panelConclusionOf(metadata)?.kind === "exec";
/** The same of a row of `messages`. */
export const execReportInSql = sql`${messages.metadata} -> ${PANEL_CONCLUSION_KEY}::text ->> 'kind' = 'exec'`;

const [U_RE, H_RE, C_RE, G_RE, GQ_RE, AS_RE] = [/https?:\/\//gi, /[\s<>"`|\\\u3000]/u, /[\u3001\u3002\u3008-\u3011\u3014-\u301f\uff01\uff08\uff09\uff0c\uff1a\uff1b\uff1f]/u, /(?:\[!)?\[[^[\]\r\n]*\]\([ \t]*<?https?:\/\//iy, /'[,;|]*'https?:\/\//iy, /(?:(?:!|\[!)?\[[^[\]\r\n]*\]\([ \t]*<?|\([ \t]*<?|<)?https?:\/\//iy];
const [clP, isHs] = [(u: string): string => { let e = u.length; while (e > 0 && ".,;:!?".includes(u[e - 1]!)) e -= 1; return e === u.length ? u : u.slice(0, e); }, (c?: string) => c === " " || c === "\t"];
function wsNb(t: string, p: number): number { let q = p; while (q < t.length && isHs(t[q])) q += 1; if (t[q] === "\r" || t[q] === "\n") { q += t[q] === "\r" && t[q + 1] === "\n" ? 2 : 1; while (q < t.length && isHs(t[q])) q += 1; if (t[q] === "\r" || t[q] === "\n") return -1; } return q; }
function mdOk(t: string, i: number): boolean {
  if (t[i] === ")") return true; if (!" \t\r\n".includes(t[i] ?? "x")) return false; const q = wsNb(t, i); if (q < 0) return false; if (t[q] === ")") return true; const d = t[q]; if (d !== '"' && d !== "'" && d !== "(") return false;
  for (let p = q + 1; p < t.length; p += 1) { const c = t[p]!; if (c === "\\") { if (p + 1 < t.length && t[p + 1] !== "\r" && t[p + 1] !== "\n") p += 1; continue; } if (c === "\r" || c === "\n") { p = wsNb(t, p) - 1; if (p < 0) return false; continue; } if (d === "(" ? c === ")" : c === d) { const r = wsNb(t, p + 1); return r >= 0 && t[r] === ")"; } if (d === "(" && c === "(") return false; }
  return false;
}
const [sP, sS] = [(v: string) => v.slice(0, v.charCodeAt(239) >= 0xd800 && v.charCodeAt(239) <= 0xdbff ? 239 : 240), (v: string) => { const s = v.length - 240; return v.slice(v.charCodeAt(s) >= 0xdc00 && v.charCodeAt(s) <= 0xdfff ? s + 1 : s); }];
const fmtU = (u: string): string => u.length <= 500 ? u : `${sP(u)}...[${createHash("sha256").update(u).digest("hex").slice(0, 12)}]...${sS(u)}`;
/**
 * The external URLs named in `texts`, in order, each once and at most `PANEL_LIMITS.maxUnfetchedUrls`, as a review's
 * `unfetched_urls` disclose them: where a Markdown link, quotes, brackets or CJK punctuation end it, and over 500
 * characters shortened around a hash. Loopback hosts are left out.
 */
export function extractExternalUrls(texts: readonly string[]): string[] {
  const [out, seen]: [string[], Set<string>] = [[], new Set()];
  for (const t of texts) for (let cur = 0; cur < t.length;) {
    U_RE.lastIndex = cur; const m = U_RE.exec(t); if (!m) break; const [st, a0, p0] = [m.index, m.index + m[0].length, m.index > 0 ? t[m.index - 1]! : ""]; let k = st - 1;
    while (k >= 0 && isHs(t[k])) k -= 1; if (k >= 0 && t[k] === "\n") { k -= 1; if (k >= 0 && t[k] === "\r") k -= 1; while (k >= 0 && isHs(t[k])) k -= 1; }
    const [q1, md, box] = [p0 === "'", k >= 1 && t[k] === "(" && t[k - 1] === "]", p0 === "<" || p0 === '"'], open = md || (Boolean(p0) && "([<\"'".includes(p0)); let [i, pD, bD] = [a0, 0, 0];
    for (; i < t.length; i += 1) {
      const ch = t[i]!; if (H_RE.test(ch)) break; if (!open && C_RE.test(ch)) break;
      if (i > a0 && (ch === "," || ch === ";")) { let j = i + 1; while (j < t.length && (t[j] === "," || t[j] === ";")) j += 1; AS_RE.lastIndex = j; if (AS_RE.test(t)) break; i = j - 1; continue; }
      if (ch === "'" && q1) { GQ_RE.lastIndex = i; if (GQ_RE.test(t)) break; } if (i > a0 && ch === "!" && t[i + 1] === "[") { G_RE.lastIndex = i + 1; if (G_RE.test(t)) break; }
      if (!box) { if (ch === "[") { if (i > a0) { G_RE.lastIndex = i; if (G_RE.test(t)) break; } bD += 1; } else if (ch === "]") { if (!bD) break; bD -= 1; } else if (ch === "(") pD += 1; else if (ch === ")") { if (!pD) break; pD -= 1; } }
    }
    cur = Math.max(i, a0); const [raw, eCh] = [t.slice(st, i), t[i] ?? ""], dlm = (md ? mdOk(t, i) : p0 === "(" && eCh === ")") || (p0 === "[" && eCh === "]") || (p0 === "<" && eCh === ">") || (p0 === '"' && eCh === '"'); let c = raw;
    if (q1) { if (eCh !== "'") { const x = clP(raw); c = x.endsWith("'") ? x.slice(0, -1) : x; } } else if (!dlm) c = clP(raw);
    if (!c) continue; let u: URL; try { u = new URL(c); } catch { continue; } const h = u.hostname.toLowerCase(); if (h === "127.0.0.1" || h === "localhost" || h === "::1" || h === "[::1]") continue;
    if (!seen.has(c) && out.length < PANEL_LIMITS.maxUnfetchedUrls) { seen.add(c); out.push(fmtU(c)); }
  }
  return out;
}

export function clipMaterial(text: string, maxChars: number): { readonly text: string; readonly truncated: boolean } {
  if (text.length <= maxChars) return { text, truncated: false };
  const bound = Math.max(0, maxChars);
  const markerOf = (keptChars: number): string => `\n\n... [truncated at ${keptChars} of ${text.length} characters]`;
  const provisional = markerOf(bound);
  if (bound <= provisional.length) {
    return { text: provisional.slice(0, bound), truncated: true };
  }
  let keep = bound - provisional.length;
  keep = bound - markerOf(keep).length;
  while (keep > 0 && keep + markerOf(keep).length > bound) {
    keep -= 1;
  }
  if (keep > 0) {
    const lastUnit = text.charCodeAt(keep - 1);
    if (lastUnit >= 0xd800 && lastUnit <= 0xdbff) keep -= 1;
  }
  return {
    text: `${text.slice(0, keep)}${markerOf(keep)}`,
    truncated: true,
  };
}

/** Whether a root conversation is seen by everyone in the workspace (`NULL` home, or an open public channel). */
export function isSeenByEveryone(
  rootId: string | null,
  rootKind: string | null,
  rootArchivedAt: Date | null,
): boolean {
  return rootId === null || (rootKind === "channel" && rootArchivedAt === null);
}

/** Same-root or `everyoneSees` scope check (mirroring `conversations/guides.ts:105`). */
export function allowsScopedReference(
  targetRootId: string | null,
  itemRootId: string | null,
  itemRootKind: string | null,
  itemRootArchivedAt: Date | null,
): boolean {
  if (isSeenByEveryone(itemRootId, itemRootKind, itemRootArchivedAt)) return true;
  return targetRootId !== null && itemRootId === targetRootId;
}

export interface LoadedGuide {
  readonly ref: PanelGuideRefDto;
  readonly title: string;
  readonly content: string;
}

const guideHome = alias(conversations, "panel_guide_home");

/** Loads the root channel's bound guide Doc if visible to `actorId`, unarchived, and in-scope: at most `length` characters of it. */
export async function loadChannelGuideForPanel(
  executor: DbPool | DbTx,
  actorId: string,
  conversationId: string,
  length: number = PANEL_LIMITS.guideLength,
): Promise<LoadedGuide | null> {
  const [bound] = await executor
    .select({ rootId: root.id, guideDocId: root.guideDocId })
    .from(conversations)
    .innerJoin(root, isRootOfConversation)
    .where(and(eq(conversations.id, conversationId), isNull(root.archivedAt), visibleTo(actorId)));
  if (bound?.guideDocId === null || bound?.guideDocId === undefined) return null;

  const [doc] = await executor
    .select({
      id: docs.id,
      number: docs.docNumber,
      title: docs.title,
      status: docs.status,
      version: docs.currentVersion,
      homeId: guideHome.id,
      homeKind: guideHome.kind,
      homeArchivedAt: guideHome.archivedAt,
    })
    .from(docs)
    .innerJoin(conversations, eq(conversations.id, docs.conversationId))
    .innerJoin(root, isRootOfConversation)
    .leftJoin(guideHome, eq(guideHome.id, conversations.parentConversationId))
    .where(and(eq(docs.id, bound.guideDocId), visibleTo(actorId)));
  if (doc === undefined || doc.status === "archived") return null;
  if (!allowsScopedReference(bound.rootId, doc.homeId, doc.homeKind, doc.homeArchivedAt)) return null;

  const [ver] = await executor
    .select({ content: docVersions.content })
    .from(docVersions)
    .where(and(eq(docVersions.docId, doc.id), eq(docVersions.version, doc.version)));
  if (ver === undefined) return null;
  return {
    ref: { doc: docRef(doc.number), version: doc.version },
    title: doc.title,
    content: clipMaterial(ver.content, length).text,
  };
}

const refHome = alias(conversations, "panel_ref_home");

/**
 * Expands up to 6 inline Pier references (`D-n`, `T-n[:seq]`, `#channel:seq`) mentioned in `sourceText`, keeping only
 * those visible to `actorId` AND satisfying `allowsScopedReference(targetRootId, ...)` (`sameRoot || everyoneSees`).
 */
export async function expandScopedReferences(
  executor: DbPool | DbTx,
  actorId: string,
  targetRootId: string | null,
  sourceText: string,
  excludeKeys: ReadonlySet<string> = new Set(),
): Promise<string[]> {
  const snippets: string[] = [];
  const seen = new Set<string>(excludeKeys);
  const MAX_REFS = 6;
  const PER_REF_CHARS = 6_000;

  for (const match of sourceText.matchAll(/\bD-([1-9]\d{0,14})\b/gi)) {
    if (snippets.length >= MAX_REFS) break;
    const num = docNumberOf(match[0]);
    if (num === undefined) continue;
    const key = docRef(num);
    if (seen.has(key)) continue;
    seen.add(key);

    // oxlint-disable-next-line no-await-in-loop -- Bounded to at most 6 inline references.
    const [doc] = await executor
      .select({
        id: docs.id,
        title: docs.title,
        version: docs.currentVersion,
        homeId: refHome.id,
        homeKind: refHome.kind,
        homeArchivedAt: refHome.archivedAt,
      })
      .from(docs)
      .innerJoin(conversations, eq(conversations.id, docs.conversationId))
      .innerJoin(root, isRootOfConversation)
      .leftJoin(refHome, eq(refHome.id, conversations.parentConversationId))
      .where(and(eq(docs.docNumber, num), visibleTo(actorId)));
    if (doc === undefined || !allowsScopedReference(targetRootId, doc.homeId, doc.homeKind, doc.homeArchivedAt)) continue;
    // oxlint-disable-next-line no-await-in-loop -- Bounded to at most 6 inline references.
    const [ver] = await executor
      .select({ content: docVersions.content })
      .from(docVersions)
      .where(and(eq(docVersions.docId, doc.id), eq(docVersions.version, doc.version)));
    if (ver === undefined) continue;
    snippets.push(`### Referenced Doc ${key} (v${doc.version}): ${doc.title}\n${clipMaterial(ver.content, PER_REF_CHARS).text}`);
  }

  for (const match of sourceText.matchAll(/\bT-([1-9]\d{0,14})(?::([1-9]\d{0,9}))?\b/gi)) {
    if (snippets.length >= MAX_REFS) break;
    const num = taskNumberOf(`T-${match[1]}`);
    if (num === undefined) continue;
    const seq = match[2] === undefined ? undefined : Number(match[2]);
    const key = seq === undefined ? taskRef(num) : `${taskRef(num)}:${seq}`;
    if (seen.has(key)) continue;
    seen.add(key);

    // oxlint-disable-next-line no-await-in-loop -- Bounded to at most 6 inline references.
    const [task] = await executor
      .select({
        title: tasks.title,
        status: tasks.status,
        workroomId: tasks.workroomConversationId,
        homeId: refHome.id,
        homeKind: refHome.kind,
        homeArchivedAt: refHome.archivedAt,
      })
      .from(tasks)
      .innerJoin(conversations, eq(conversations.id, tasks.workroomConversationId))
      .innerJoin(root, isRootOfConversation)
      .leftJoin(refHome, eq(refHome.id, conversations.parentConversationId))
      .where(and(eq(tasks.taskNumber, num), visibleTo(actorId)));
    if (task === undefined || !allowsScopedReference(targetRootId, task.homeId, task.homeKind, task.homeArchivedAt)) continue;
    // oxlint-disable-next-line no-await-in-loop -- Bounded to at most 6 inline references.
    const rows = await executor
      .select({ seq: messages.convSeq, handle: actors.handle, content: messages.content })
      .from(messages)
      .innerJoin(actors, eq(actors.id, messages.senderId))
      .where(
        and(
          eq(messages.conversationId, task.workroomId),
          seq === undefined ? sql`${messages.convSeq} <= 3` : eq(messages.convSeq, seq),
        ),
      )
      .orderBy(asc(messages.convSeq))
      .limit(3);
    if (rows.length === 0) continue;
    const body = rows.map((r) => `[${r.seq}] @${r.handle}: ${r.content}`).join("\n\n");
    snippets.push(`### Referenced Task ${key} (${task.status}): ${task.title}\n${clipMaterial(body, PER_REF_CHARS).text}`);
  }

  for (const match of sourceText.matchAll(/#([a-z0-9][a-z0-9_-]{0,79}):([1-9]\d{0,9})\b/gi)) {
    if (snippets.length >= MAX_REFS) break;
    const chanName = match[1]!.toLowerCase();
    const seq = Number(match[2]);
    const key = `#${chanName}:${seq}`;
    if (seen.has(key)) continue;
    seen.add(key);

    // oxlint-disable-next-line no-await-in-loop -- Bounded to at most 6 inline references.
    const [chan] = await executor
      .select({
        id: conversations.id,
        kind: conversations.kind,
        archivedAt: conversations.archivedAt,
      })
      .from(conversations)
      .innerJoin(root, isRootOfConversation)
      .where(and(channelNamed(chanName), visibleTo(actorId)));
    if (chan === undefined || !allowsScopedReference(targetRootId, chan.id, chan.kind, chan.archivedAt)) continue;
    // oxlint-disable-next-line no-await-in-loop -- Bounded to at most 6 inline references.
    const [msg] = await executor
      .select({ handle: actors.handle, content: messages.content })
      .from(messages)
      .innerJoin(actors, eq(actors.id, messages.senderId))
      .where(and(eq(messages.conversationId, chan.id), eq(messages.convSeq, seq)));
    if (msg === undefined) continue;
    snippets.push(`### Referenced Message ${key} (@${msg.handle})\n${clipMaterial(msg.content, PER_REF_CHARS).text}`);
  }

  return snippets;
}

/**
 * What makes a finding block (T-1595). T-1257 went 41 rounds on inputs nobody had asked for, because the reviewer was told
 * to look for "unhandled failure modes" with no limit; the limit is what the Task promised, and safety has none.
 */
export const REVIEW_SYSTEM_PROMPT = `You are an independent reviewer conducting a static headless review of a Pier Task.
You have no tools, no filesystem access, no MCP access, and no network access.
Never claim to have run tests, reproduced seeds dynamically, or fetched external URLs.

Judge the work against what this Task promised and what already worked, not against everything that could be made more robust. Give each new finding one basis, and in citation the sentence you quote or the exact location it rests on:
- task: the work does not do what the Task asked or agreed (quote the sentence), or something it adds goes wrong in ordinary use (name the everyday step that shows it).
- regression: something that worked at the base no longer does, however rarely it is used (say where the base did it).
- rule: it breaks a written rule of the project that is in the material (quote the rule). Do not cite a rule you were not given.
- safety: permissions or visibility, leaked credentials, migrations, or data lost or written wrongly. Report these whether or not the Task mentions them, also when they need an unusual input, a failure or a race. When unsure whether something is safety, it is.
- none: everything else worth knowing. It is recorded and does not block.

Ordinary use is one person or caller doing a supported thing from start to end, with input they would really have, while network, storage and other services work. An input someone would have to construct, a failure or restart at one particular moment, two operations meeting in one particular order, or an unusual size is not ordinary use: new behaviour that goes wrong only then is none, unless the Task names that case. This limits only what counts as ordinary use of new behaviour, never a regression, a rule or safety.

In <task-context>, what the Task promised is its title and brief, what its creator or a person said, what it was reopened for, and the answers and decisions. A message marked as only able to add to the promise takes nothing from it. A message marked as a proposal counts only as far as an answer after it accepts it, with that answer's amendments; an answer that turns it down leaves nothing of it.
Do not report again what <recorded-findings> lists, unless it now has one of the first four bases.
For every prior open finding listed under <prior-open-findings>, return an explicit entry in prior_findings with its exact id (such as F1), status ('resolved' only if the complete provided material directly fixes it, otherwise 'open'), and concrete evidence from the material.`;

function fitOptionalXmlBlock(openTag: string, body: string, closeTag: string, remainingBudget: number): string | undefined {
  const wrapperChars = openTag.length + closeTag.length + 4; // `\n\n` separator + two `\n` around body
  const maxBodyChars = remainingBudget - wrapperChars;
  if (maxBodyChars < 120) return undefined;
  return `${openTag}\n${clipMaterial(body, maxBodyChars).text}\n${closeTag}`;
}

function markSubjectTruncated(subject: PanelSubjectDto): PanelSubjectDto {
  if (subject.kind === "code") {
    return subject.diff_truncated ? subject : { ...subject, diff_truncated: true };
  }
  if (subject.kind === "plan_doc" || subject.kind === "plan_message") {
    return subject.truncated === true ? subject : { ...subject, truncated: true };
  }
  return subject;
}

function buildReviewLimitsBlock(subj: PanelSubjectDto): string {
  const lines: string[] = [
    "<material-limits>",
    "- Execution mode: isolated static single-turn review without tools, filesystem, MCP, or network.",
  ];
  if (subj.kind === "code") {
    lines.push("- Tests not executed: you are reviewing a static git diff only and did NOT execute any test suite or reproduction seed.");
    if (subj.diff_truncated) {
      lines.push("- Diff truncated: the full base..head diff exceeded the static review budget and was truncated.");
    }
  } else if ((subj.kind === "plan_message" || subj.kind === "plan_doc") && subj.truncated === true) {
    lines.push("- Plan truncated: the plan text exceeded the static review budget and was truncated.");
  }
  if ((subj.unfetched_urls?.length ?? 0) > 0) {
    lines.push(`- External URLs NOT fetched: ${subj.unfetched_urls!.join(", ")}`);
  }
  lines.push("</material-limits>");
  return lines.join("\n");
}

function buildReviewPrimaryBlock(subj: PanelSubjectDto, materialBody: string): string {
  if (subj.kind === "code") {
    return `<code-diff repo="${subj.repo}" base="${subj.base_commit}" head="${subj.head_commit}" truncated="${String(subj.diff_truncated)}">\n${materialBody}\n</code-diff>`;
  }
  if (subj.kind === "plan_doc") {
    return `<plan-doc ref="${subj.doc_ref}" version="${subj.doc_version}" truncated="${String(subj.truncated === true)}">\n${materialBody}\n</plan-doc>`;
  }
  if (subj.kind === "plan_message") {
    return `<plan-message ref="${subj.source_ref}" truncated="${String(subj.truncated === true)}">\n${materialBody}\n</plan-message>`;
  }
  return materialBody;
}

export function composeReviewPrompt(input: {
  readonly taskRef: string;
  readonly taskTitle: string;
  readonly briefText: string;
  readonly subject: PanelSubjectDto;
  readonly guide: LoadedGuide | null;
  readonly carriedFindings: readonly PanelFindingDto[];
  readonly recordedFindings: readonly PanelFindingDto[];
  readonly materialBody: string;
  readonly incrementalBody?: string | undefined;
  readonly expandedRefs: readonly string[];
}): { readonly prompt: string; readonly subject: PanelSubjectDto } {
  const taskBlock = `<task-context ref="${input.taskRef}">\nTitle: ${input.taskTitle}\n\n${clipMaterial(input.briefText, PANEL_LIMITS.taskContextLength).text}\n</task-context>`;
  const findingsBlock =
    input.carriedFindings.length > 0
      ? `<prior-open-findings>\n${input.carriedFindings
          .map((f) => `- ${f.id}${f.basis === undefined ? "" : ` (${f.basis}: ${f.citation})`}: ${f.summary}${f.repro ? `\n  repro: ${f.repro}` : ""}`)
          .join("\n")}\n</prior-open-findings>`
      : "<prior-open-findings>\n(none)\n</prior-open-findings>";

  const limitsBlock = buildReviewLimitsBlock(input.subject);
  const primaryBlock = buildReviewPrimaryBlock(input.subject, input.materialBody);
  const coreLength =
    limitsBlock.length + 2 + taskBlock.length + 2 + findingsBlock.length + 2 + primaryBlock.length;

  let remaining = Math.max(0, PANEL_LIMITS.promptLength - coreLength);

  let guideBlock: string | undefined;
  if (input.guide !== null && remaining > 0) {
    guideBlock = fitOptionalXmlBlock(
      `<channel-guide doc="${input.guide.ref.doc}" version="${input.guide.ref.version}" title="${input.guide.title}">`,
      input.guide.content,
      "</channel-guide>",
      remaining,
    );
    if (guideBlock !== undefined) remaining = Math.max(0, remaining - (guideBlock.length + 2));
  }

  let incrementalBlock: string | undefined;
  if (
    input.subject.kind === "code" &&
    input.incrementalBody !== undefined &&
    input.subject.prior_commit !== undefined &&
    input.subject.prior_commit !== null &&
    remaining > 0
  ) {
    incrementalBlock = fitOptionalXmlBlock(
      `<incremental-diff-since-prior-review prior="${input.subject.prior_commit}" head="${input.subject.head_commit}">`,
      input.incrementalBody,
      "</incremental-diff-since-prior-review>",
      remaining,
    );
    if (incrementalBlock !== undefined) remaining = Math.max(0, remaining - (incrementalBlock.length + 2));
  }

  let refsBlock: string | undefined;
  if (input.expandedRefs.length > 0 && remaining > 0) {
    refsBlock = fitOptionalXmlBlock(
      "<referenced-context>",
      input.expandedRefs.join("\n\n"),
      "</referenced-context>",
      remaining,
    );
    if (refsBlock !== undefined) remaining = Math.max(0, remaining - (refsBlock.length + 2));
  }

  // The first to go when room is short, the oldest before the latest: a review that does not see one records it twice, and
  // blocks nothing by it.
  const recorded = input.recordedFindings.slice(-PANEL_LIMITS.maxRecordedFindings).toReversed();
  const recordedBlock =
    recorded.length === 0
      ? undefined
      : fitOptionalXmlBlock("<recorded-findings>", recorded.map((f) => `- ${f.id}: ${f.summary}`).join("\n"), "</recorded-findings>", remaining);

  const parts = [
    limitsBlock,
    ...(guideBlock === undefined ? [] : [guideBlock]),
    taskBlock,
    findingsBlock,
    ...(recordedBlock === undefined ? [] : [recordedBlock]),
    primaryBlock,
    ...(incrementalBlock === undefined ? [] : [incrementalBlock]),
    ...(refsBlock === undefined ? [] : [refsBlock]),
  ];

  const clipped = clipMaterial(parts.join("\n\n"), PANEL_LIMITS.promptLength);
  if (!clipped.truncated) {
    return { prompt: clipped.text, subject: input.subject };
  }

  // Fail closed: if mandatory core material itself exceeded `PANEL_LIMITS.promptLength`, propagate truncation into the
  // persisted `subject` so `evaluateReviewRound` refuses to resolve prior findings or issue `pass`.
  const truncatedSubject = markSubjectTruncated(input.subject);
  const fallbackParts = [
    buildReviewLimitsBlock(truncatedSubject),
    taskBlock,
    findingsBlock,
    buildReviewPrimaryBlock(truncatedSubject, input.materialBody),
  ];
  return {
    prompt: clipMaterial(fallbackParts.join("\n\n"), PANEL_LIMITS.promptLength).text,
    subject: truncatedSubject,
  };
}

function modelLabel(run: PanelModelRunDto): string {
  const model = run.model === null || run.model === "" ? run.runtime : `${run.runtime} (${run.model})`;
  return run.runner_name === null ? model : `${model} on ${run.runner_name}`;
}

function subjectHeaderLine(subject: PanelSubjectDto): string {
  const guidePart = subject.guide ? ` · guide ${subject.guide.doc} v${subject.guide.version}` : "";
  switch (subject.kind) {
    case "plan_message":
      return `Plan review: ${subject.source_ref}${subject.truncated ? " (plan truncated)" : ""}${guidePart}`;
    case "plan_doc":
      return `Plan review: ${subject.doc_ref} v${subject.doc_version}${subject.truncated ? " (plan truncated)" : ""}${guidePart}`;
    case "code": {
      const range = `${subject.base_commit.slice(0, 10)}..${subject.head_commit.slice(0, 10)}`;
      const baseRef = subject.base_ref ? ` (base ${subject.base_ref})` : "";
      const pr = subject.pr_number ? ` · PR #${subject.pr_number}` : "";
      const trunc = subject.diff_truncated ? " · Diff truncated" : "";
      return `Static diff review: ${subject.repo} ${range}${baseRef}${pr}${trunc} · Tests not executed${guidePart}`;
    }
    case "exec":
      return `${subject.code === undefined ? "No code" : `${subject.code.repo} at ${subject.code.commit.slice(0, 10)}`}${guidePart}`;
  }
}

/**
 * What to do when round after round finds new blocking problems (T-1595): advice on the card, no state of its own. The
 * handle stays in code, where it calls no one.
 */
function scopeQuestionLines(question: PanelScopeQuestionDto, taskRefText: string): string[] {
  return [
    `### Round ${question.round}: ask about the scope first`,
    `Completed reviews since the last pass: ${question.round}, and this one still found new blocking problems. Do not fix them yet. Say in the Task what keeps coming up, then ask \`${question.ask}\`:`,
    "",
    "```bash",
    `pier task block ${taskRefText} --on answer --for @${question.ask} --reason "<what keeps coming up, and what you would do>" \\`,
    `  --option "Cut this part" --option "Record the rest and merge" --option "Fix one more round"`,
    "```",
    "",
    "\"Record the rest and merge\" closes no open finding and waives no approval the merge needs; a safety finding still has to be fixed.",
  ];
}

/** Synthesizes the single `by_server` event card Markdown from `PanelConclusionDto`. */
export function renderPanelCardMarkdown(conclusion: PanelConclusionDto, taskRefText: string): string {
  const lines: string[] = [];
  lines.push(`TL;DR: ${conclusion.summary}`);
  lines.push("");
  lines.push(`- ${subjectHeaderLine(conclusion.subject)}`);
  if ((conclusion.subject.unfetched_urls?.length ?? 0) > 0) {
    lines.push(`- Not fetched: ${conclusion.subject.unfetched_urls!.join(", ")} (models ran without tools or network)`);
  }

  lines.push("- Advisory headless review only: does not substitute for named-agent PR sign-off or human approval.");
  for (const run of conclusion.models) {
    lines.push(`- Reviewer: ${modelLabel(run)} (${run.status.replaceAll("_", " ")})`);
  }

  const open = conclusion.open_findings ?? [];
  const resolved = conclusion.resolved_findings ?? [];
  const recorded = conclusion.recorded_findings ?? [];

  if (conclusion.scope_question !== undefined) lines.push("", ...scopeQuestionLines(conclusion.scope_question, taskRefText));

  if (open.length > 0) {
    lines.push("");
    lines.push(`### Open findings (${open.length})`);
    for (const finding of open) {
      lines.push(`- **${finding.id}:** ${finding.summary}`);
      if (finding.basis !== undefined) lines.push(`  - Basis: ${finding.basis} — ${finding.citation ?? ""}`);
      if (finding.repro) lines.push(`  - Repro: \`${finding.repro.replaceAll("`", "'")}\``);
      if (finding.evidence) lines.push(`  - Note: ${finding.evidence}`);
    }
  }

  if (resolved.length > 0) {
    lines.push("");
    lines.push(`### Resolved from prior round (${resolved.length})`);
    for (const finding of resolved) {
      lines.push(`- **${finding.id}:** ${finding.summary}${finding.evidence ? ` — ${finding.evidence}` : ""}`);
    }
  }

  if (recorded.length > 0) {
    lines.push("");
    lines.push(`### Recorded, not blocking (${recorded.length})`);
    for (const finding of recorded) {
      lines.push(`- **${finding.id}:** ${finding.summary}${finding.citation ? ` — ${finding.citation}` : ""}`);
      if (finding.repro) lines.push(`  - Repro: \`${finding.repro.replaceAll("`", "'")}\``);
    }
  }

  for (const run of conclusion.models) {
    if (run.status === "completed" && run.body) {
      lines.push("");
      lines.push("### Analysis");
      lines.push(run.body);
    } else if (run.status !== "completed" && run.reason) {
      lines.push("");
      lines.push(`### Review failed (${run.status.replaceAll("_", " ")})`);
      lines.push(run.reason);
    }
  }

  return lines.join("\n");
}
