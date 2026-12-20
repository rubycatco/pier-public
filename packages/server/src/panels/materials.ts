/**
 * Trusted static material assembly, scope-checked reference expansion (`sameRoot || everyoneSees`), external URL
 * disclosure (`Not fetched: ...`), and deterministic Markdown synthesis for isolated `discuss` and `review` panels
 * (T-1229).
 */

import { and, asc, eq, isNull, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";

import {
  docNumberOf,
  docRef,
  PANEL_LIMITS,
  taskNumberOf,
  taskRef,
  type PanelConclusionDto,
  type PanelFindingDto,
  type PanelGuideRefDto,
  type PanelModelRunDto,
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
  return typeof record.panel_id === "string" && (record.kind === "discuss" || record.kind === "review")
    ? (value as PanelConclusionDto)
    : undefined;
}

const URL_PATTERN = /https?:\/\/[^\s<>()[\]"'`]+/gi;

function cleanTrailingPunctuation(url: string): string {
  return url.replace(/[.,;:!?]+$/, "");
}

/**
 * Extracts distinct external HTTP(S) URLs mentioned in `texts` so the prompt and settled card honestly disclose that
 * headless models ran without tools or network and did not fetch them (`#pier-dogfooding:637`).
 */
export function extractExternalUrls(texts: readonly string[]): string[] {
  const found: string[] = [];
  const seen = new Set<string>();
  for (const text of texts) {
    for (const match of text.matchAll(URL_PATTERN)) {
      const cleaned = cleanTrailingPunctuation(match[0]);
      if (cleaned === "") continue;
      try {
        const parsed = new URL(cleaned);
        if (parsed.hostname === "127.0.0.1" || parsed.hostname === "localhost" || parsed.hostname === "::1") continue;
      } catch {
        continue;
      }
      const bounded = cleaned.length > 500 ? `${cleaned.slice(0, 497)}...` : cleaned;
      if (!seen.has(bounded)) {
        seen.add(bounded);
        found.push(bounded);
        if (found.length >= PANEL_LIMITS.maxUnfetchedUrls) return found;
      }
    }
  }
  return found;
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

/** Loads the root channel's bound guide Doc if visible to `actorId`, unarchived, and in-scope. */
export async function loadChannelGuideForPanel(
  executor: DbPool | DbTx,
  actorId: string,
  conversationId: string,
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
    content: clipMaterial(ver.content, PANEL_LIMITS.guideLength).text,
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

export const DISCUSS_SYSTEM_PROMPT = [
  "You are an independent model participant in a blind multi-model discussion panel inside Pier.",
  "You do not see any other model's response, and you have no tools, no filesystem access, no MCP access, and no network access.",
  "Never claim to have fetched external URLs, read unprovided repository files, or executed commands.",
  "Take a clear, concrete position grounded strictly in the provided material, state what specific evidence or condition would make you flip your position, and keep your reasoning concise.",
].join(" ");

export const REVIEW_SYSTEM_PROMPT = [
  "You are an independent reviewer conducting a static headless review of a Pier Task.",
  "You have no tools, no filesystem access, no MCP access, and no network access.",
  "Never claim to have run tests, reproduced seeds dynamically, or fetched external URLs.",
  "Focus on concrete correctness defects, race conditions, security boundaries, lock ordering, data-loss hazards, and unhandled failure modes.",
  "For every prior open finding listed under <prior-open-findings>, return an explicit entry in prior_findings with its exact id (such as F1), status ('resolved' only if the complete provided material directly fixes it, otherwise 'open'), and concrete evidence from the material.",
].join(" ");

export function composeDiscussPrompt(input: {
  readonly sourceTarget: string;
  readonly rootAuthor: string;
  readonly rootContent: string;
  readonly threadMessages: readonly { readonly seq: number; readonly handle: string; readonly content: string }[];
  readonly guide: LoadedGuide | null;
  readonly expandedRefs: readonly string[];
  readonly unfetchedUrls: readonly string[];
}): string {
  const parts: string[] = [];
  parts.push("<material-limits>");
  parts.push("- Execution mode: isolated blind single-turn run without tools, filesystem, MCP, or network.");
  if (input.unfetchedUrls.length > 0) {
    parts.push(`- External URLs NOT fetched (do not pretend to have read their contents): ${input.unfetchedUrls.join(", ")}`);
  }
  parts.push("</material-limits>");

  if (input.guide !== null) {
    parts.push(`<channel-guide doc="${input.guide.ref.doc}" version="${input.guide.ref.version}" title="${input.guide.title}">\n${input.guide.content}\n</channel-guide>`);
  }
  parts.push(`<target-message ref="${input.sourceTarget}" author="@${input.rootAuthor}">\n${input.rootContent}\n</target-message>`);
  if (input.threadMessages.length > 0) {
    const threadBody = clipMaterial(
      input.threadMessages.map((m) => `[${m.seq}] @${m.handle}: ${m.content}`).join("\n\n"),
      40_000,
    ).text;
    parts.push(`<existing-thread-context>\n${threadBody}\n</existing-thread-context>`);
  }
  if (input.expandedRefs.length > 0) {
    parts.push(`<referenced-context>\n${input.expandedRefs.join("\n\n")}\n</referenced-context>`);
  }
  return clipMaterial(parts.join("\n\n"), PANEL_LIMITS.promptLength).text;
}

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
  } else if (subj.kind !== "message" && subj.truncated === true) {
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
  readonly materialBody: string;
  readonly incrementalBody?: string | undefined;
  readonly expandedRefs: readonly string[];
}): { readonly prompt: string; readonly subject: PanelSubjectDto } {
  const taskBlock = `<task-context ref="${input.taskRef}">\nTitle: ${input.taskTitle}\n\n${clipMaterial(input.briefText, 24_000).text}\n</task-context>`;
  const findingsBlock =
    input.carriedFindings.length > 0
      ? `<prior-open-findings>\n${input.carriedFindings
          .map((f) => `- ${f.id}: ${f.summary}${f.repro ? `\n  repro: ${f.repro}` : ""}`)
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
  }

  const parts = [
    limitsBlock,
    ...(guideBlock === undefined ? [] : [guideBlock]),
    taskBlock,
    findingsBlock,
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
    case "message":
      return `Target: ${subject.source_target}${guidePart}`;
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
  }
}

/** Synthesizes the single `by_server` event card Markdown from `PanelConclusionDto`. */
export function renderPanelCardMarkdown(conclusion: PanelConclusionDto): string {
  const lines: string[] = [];
  lines.push(`TL;DR: ${conclusion.summary}`);
  lines.push("");
  lines.push(`- ${subjectHeaderLine(conclusion.subject)}`);
  if ((conclusion.subject.unfetched_urls?.length ?? 0) > 0) {
    lines.push(`- Not fetched: ${conclusion.subject.unfetched_urls!.join(", ")} (models ran without tools or network)`);
  }

  if (conclusion.kind === "discuss") {
    for (const run of conclusion.models) {
      lines.push("");
      if (run.status === "completed") {
        lines.push(`### ${modelLabel(run)}`);
        if (run.position) lines.push(`- **Position:** ${run.position}`);
        if (run.flip_condition) lines.push(`- **Would flip if:** ${run.flip_condition}`);
        if (run.body) {
          lines.push("");
          lines.push(run.body);
        }
      } else {
        lines.push(`### ${modelLabel(run)} — ${run.status.replaceAll("_", " ")}`);
        lines.push(run.reason ?? "Did not produce a response.");
      }
    }
    return lines.join("\n");
  }

  lines.push("- Advisory headless review only: does not substitute for named-agent PR sign-off or human approval.");
  for (const run of conclusion.models) {
    lines.push(`- Reviewer: ${modelLabel(run)} (${run.status.replaceAll("_", " ")})`);
  }

  const open = conclusion.open_findings ?? [];
  const resolved = conclusion.resolved_findings ?? [];

  if (open.length > 0) {
    lines.push("");
    lines.push(`### Open findings (${open.length})`);
    for (const finding of open) {
      lines.push(`- **${finding.id}:** ${finding.summary}`);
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
