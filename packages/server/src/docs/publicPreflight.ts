/**
 * Server-side preflight scanner for Doc public previews (T-68).
 *
 * Inspects the exact proposed external title, byline, body (including fenced and
 * inline code), link targets, image alt/src, and Markdown reference definitions.
 *
 * - Hard-blocking (`block`): credentials/secrets, `/api/attachments/` links,
 *   unsafe link/image schemes, raw internal prompt/transcript envelopes, and
 *   verbatim excerpts from private channels or DMs. Publish refuses while any
 *   blocking finding exists.
 * - Warnings (`warn`): local filesystem paths, email addresses, internal
 *   hostnames/IPs (including `PIER_ALLOWED_HOSTS`), private channel / internal
 *   workspace references, and private-Home source Docs. Highlighted for editing
 *   and require explicit owner acknowledgment if kept.
 */

import { createHash } from "node:crypto";

import { and, desc, eq, inArray, sql } from "drizzle-orm";

import type {
  ConversationKind,
  PublicationPreflightDto,
  PublicationPreflightField,
  PublicationPreflightFindingDto,
  PublicationPreflightSeverity,
} from "@pier/shared/protocol";

import { isRootOfConversation, root, visibleTo } from "../conversations/access.ts";
import type { DbPool } from "../db/client.ts";
import { conversations, messages } from "../db/schema.ts";
import { inspectPublicMarkdown, type RenderedTextBlock } from "./publicMarkdown.ts";

export interface PreflightBudget {
  /** Maximum active private/DM conversations queried per scan. */
  readonly maxConversations: number;
  /** Maximum most-recent private/DM chat messages scanned per cache miss. */
  readonly maxMessages: number;
  /** Maximum characters fetched per message (truncated in SQL via `left()`). */
  readonly maxMessageChars: number;
  /** Maximum cumulative private-corpus characters scanned in memory per cache miss. */
  readonly maxCorpusChars: number;
}

export const DEFAULT_PREFLIGHT_BUDGET: PreflightBudget = {
  maxConversations: 500,
  maxMessages: 1_000,
  maxMessageChars: 16_384,
  maxCorpusChars: 1_000_000,
};

export interface PreflightInput {
  /** Caller whose conversation visibility scopes private-channel and DM checks (`visibleTo`). */
  readonly actorId: string;
  readonly title: string;
  readonly content: string;
  readonly byline: string | null;
  readonly sourceHomeKind: ConversationKind | null;
  /** Override for tests; defaults to `process.env.PIER_ALLOWED_HOSTS`. */
  readonly allowedHosts?: readonly string[] | undefined;
  /** Override work budget (used in tests). */
  readonly budget?: Partial<PreflightBudget> | undefined;
  /** Coalesce concurrent cache misses for the same key (disable inside DB transactions). */
  readonly coalesce?: boolean | undefined;
}

const PIER_TOKEN = /\bpier_(?:usr|rnr|ses|sky)_[A-Za-z0-9_-]{8,}\b/g;
const PUBLIC_PREVIEW_LINK_TOKEN =
  /(?:https?:\/\/[^\s)"'<>]+)?(?:\/|%2[fF])p(?:\/|%2[fF])[A-Za-z0-9_-]{32,128}(?![A-Za-z0-9_-])/g;
const PEM_PRIVATE_KEY = /-----BEGIN (?:[A-Z0-9 ]+ )?PRIVATE KEY-----/g;
const ANTHROPIC_KEY = /\bsk-ant-[A-Za-z0-9_-]{12,}\b/g;
const OPENAI_KEY = /\bsk-(?:proj-|svcacct-|admin-)?[A-Za-z0-9_-]{20,}\b/g;
const GITHUB_TOKEN = /\b(?:(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})\b/g;
const AWS_ACCESS_KEY = /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g;
const GOOGLE_API_KEY = /\bAIza[0-9A-Za-z_-]{35}\b/g;
const SLACK_TOKEN = /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/g;
const FLY_TOKEN = /\b(?:fo1_|fm2_|FlyV1\s+)[A-Za-z0-9_+/=-]{12,}\b/g;
const JWT_TOKEN = /\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g;
const AUTH_HEADER = /\bAuthorization\s*:\s*(?:Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{8,}/gi;
const CONN_URI_SECRET = /\b(?:postgres(?:ql)?|mysql|mongodb(?:\+srv)?|redis|rediss|amqp):\/\/[^/\s:@]+:[^/\s@]+@[^\s)"'<>]+/gi;
const SECRET_ASSIGNMENT =
  /\b(?:DATABASE_URL|PIER_TOKEN|PIER_RUNNER_TOKEN|API_KEY|SECRET_KEY|ACCESS_TOKEN|PRIVATE_KEY|AUTH_TOKEN|CLIENT_SECRET|PASSWORD)\s*[:=]\s*["']?([^\s"'`]{8,})["']?/gi;

const PLACEHOLDER_SECRET = /^(?:<[^>]+>|\.{3,}|\*{3,}|x{4,}|YOUR_[A-Z0-9_]+|REPLACE_ME|EXAMPLE(?:_[A-Z0-9_]+)?|REDACTED|CHANGEME)$/i;

const ATTACHMENT_PATH = /\/api\/attachments\/[^\s)"'<>]*/gi;
const UNSAFE_URL_SCHEME = /^\s*(?:javascript|vbscript|data):/i;
const INTERNAL_ENVELOPE = /(?:<(?:pier-messages|pier-task|memory-index|memory-update)\b[^>]*>|\btranscript(?:_full)?\.jsonl\b)/gi;

const LOCAL_PATH =
  /(?:\/Users\/[A-Za-z0-9._-]+(?:\/[^\s)"'`,;<>]*)?|\/home\/[A-Za-z0-9._-]+(?:\/[^\s)"'`,;<>]*)?|~\/\.(?:pier|ssh|aws|claude|codex|gemini|config|fly)(?:\/[^\s)"'`,;<>]*)?|\/(?:private\/var|var\/folders|etc|root)\/[^\s)"'`,;<>]+|\/\.pier\/[^\s)"'`,;<>]*|\/data\/(?:memory|attachments)(?:\/[^\s)"'`,;<>]*)?|[A-Za-z]:\\Users\\[^\s)"'`,;<>]+)/g;

const EMAIL_ADDRESS = /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g;

const INTERNAL_HOST =
  /(?:\b[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.(?:fly\.dev|internal|local|localhost|lan|home\.arpa|ts\.net)\b|\blocalhost(?::\d{1,5})?\b|\b127\.\d{1,3}\.\d{1,3}\.\d{1,3}(?::\d{1,5})?\b|\b10\.\d{1,3}\.\d{1,3}\.\d{1,3}(?::\d{1,5})?\b|\b192\.168\.\d{1,3}\.\d{1,3}(?::\d{1,5})?\b|\b172\.(?:1[6-9]|2\d|3[01])\.\d{1,3}\.\d{1,3}(?::\d{1,5})?\b)/gi;

const INTERNAL_WORKSPACE_ROUTE =
  /(?:#\/(?:c|dm|t|d|board|docs|runs|debug|manage|pair)(?:\/[^\s)"'<>]*)?|\/(?:api|git|auth|ws)\/[A-Za-z0-9._~:/?#[\]@!$&'()*+,;=-]+)/gi;

const THREAD_REFERENCE = /(?:^|[^\w/])(#[a-z0-9][a-z0-9_-]{0,31}:\d+)\b/gi;

const CREDENTIAL_PATTERNS: readonly RegExp[] = [
  PIER_TOKEN,
  PUBLIC_PREVIEW_LINK_TOKEN,
  PEM_PRIVATE_KEY,
  ANTHROPIC_KEY,
  OPENAI_KEY,
  GITHUB_TOKEN,
  AWS_ACCESS_KEY,
  GOOGLE_API_KEY,
  SLACK_TOKEN,
  FLY_TOKEN,
  JWT_TOKEN,
  AUTH_HEADER,
  CONN_URI_SECRET,
];

function escapeRegExp(literal: string): string {
  return literal.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function configuredAllowedHosts(override?: readonly string[]): string[] {
  const raw = override ?? (process.env.PIER_ALLOWED_HOSTS ?? "").split(",");
  return raw
    .map((host) => host.trim().toLowerCase())
    .filter((host) => host !== "" && host !== "localhost" && host !== "127.0.0.1");
}

/** Masks any matched credential so preflight responses never echo raw secrets. */
export function maskCredential(match: string): string {
  if (/(?:\/|%2[fF])p(?:\/|%2[fF])[A-Za-z0-9_-]{32,128}(?![A-Za-z0-9_-])/.test(match)) {
    return match.replace(/((?:\/|%2[fF])p(?:\/|%2[fF]))[A-Za-z0-9_-]{32,128}(?![A-Za-z0-9_-])/g, "$1[redacted]");
  }
  if (/-----BEGIN/i.test(match)) return "[PRIVATE KEY]";
  if (/^[a-z+]+:\/\//i.test(match)) {
    return match.replace(/:\/\/([^/\s:@]+):([^/\s@]+)@/, "://$1:[redacted]@");
  }
  const colon = match.indexOf(":");
  const equalsAt = match.indexOf("=");
  const sep = colon !== -1 && (equalsAt === -1 || colon < equalsAt) ? colon : equalsAt;
  if (sep !== -1 && sep <= 32) {
    return `${match.slice(0, sep + 1)} [redacted]`;
  }
  const visible = Math.min(6, Math.max(0, Math.floor(match.length / 4)));
  return `${match.slice(0, visible)}…[redacted]`;
}

const PERCENT_ESCAPE_RUN = /(?:%[0-9a-fA-F]{2})+/g;

/**
 * Decodes valid `%XX` percent-encoded sequences anywhere in a string without
 * failing when unrelated `%` characters (such as `"100% done"`) appear nearby.
 */
function decodePercentEscapes(text: string): string | undefined {
  if (!text.includes("%")) return undefined;
  const decoded = text.replace(PERCENT_ESCAPE_RUN, (run) => {
    try {
      return decodeURIComponent(run);
    } catch {
      return run;
    }
  });
  return decoded === text ? undefined : decoded;
}

function scrubCredentialsOnce(text: string): string {
  let cleaned = text;
  for (const pattern of CREDENTIAL_PATTERNS) {
    cleaned = cleaned.replace(new RegExp(pattern.source, pattern.flags), (found) => maskCredential(found));
  }
  cleaned = cleaned.replace(new RegExp(SECRET_ASSIGNMENT.source, SECRET_ASSIGNMENT.flags), (full, value: string) =>
    PLACEHOLDER_SECRET.test(value) ? full : maskCredential(full),
  );
  return cleaned;
}

function scrubCredentials(text: string): string {
  let cleaned = scrubCredentialsOnce(text);
  let candidate = cleaned;
  for (let depth = 0; depth < 2; depth += 1) {
    const decoded = decodePercentEscapes(candidate);
    if (decoded === undefined) break;
    const scrubbedDecoded = scrubCredentialsOnce(decoded);
    if (scrubbedDecoded !== decoded) {
      cleaned = scrubbedDecoded;
      candidate = scrubbedDecoded;
    } else {
      candidate = decoded;
    }
  }
  return cleaned;
}

function scrubCredentialsFromExcerpt(text: string): string {
  const cleaned = scrubCredentials(text);
  return cleaned.length > 100 ? `${cleaned.slice(0, 97)}…` : cleaned;
}

interface FindingCollector {
  add(finding: PublicationPreflightFindingDto): void;
  list(): PublicationPreflightFindingDto[];
}

// Prefer specific AST fields (e.g. `link_target`, `image_src`, `code_block`) over generic `content`.
const fieldSpecificity = (field: PublicationPreflightField): number => (field === "content" ? 0 : 1);
const severityOrder = (severity: PublicationPreflightSeverity): number => (severity === "block" ? 0 : 1);

function createCollector(): FindingCollector {
  const byKey = new Map<string, PublicationPreflightFindingDto>();
  return {
    add(finding) {
      const normalizedExcerpt =
        finding.rule === "credential" ? maskCredential(finding.excerpt) : scrubCredentialsFromExcerpt(finding.excerpt);
      const item: PublicationPreflightFindingDto = { ...finding, excerpt: normalizedExcerpt };
      const key = `${item.rule}|${item.line ?? "null"}|${item.excerpt.toLowerCase()}`;
      const existing = byKey.get(key);
      if (existing === undefined || fieldSpecificity(item.field) > fieldSpecificity(existing.field)) {
        byKey.set(key, item);
      }
    },
    list() {
      return [...byKey.values()].toSorted(
        (a, b) => severityOrder(a.severity) - severityOrder(b.severity) || (a.line ?? 0) - (b.line ?? 0) || a.rule.localeCompare(b.rule),
      );
    },
  };
}

interface ScanContext {
  readonly collector: FindingCollector;
  readonly privateChannelRegex: RegExp | undefined;
  readonly allowedHostRegex: RegExp | undefined;
}

function scanSnippet(
  text: string,
  field: PublicationPreflightField,
  line: number | null,
  context: ScanContext,
  options: { readonly isUrlTarget?: boolean | undefined; readonly decodeDepth?: number | undefined } = {},
): void {
  if (text === "") return;
  const decodeDepth = options.decodeDepth ?? 0;
  if (decodeDepth < 2) {
    const decoded = decodePercentEscapes(text);
    if (decoded !== undefined) {
      scanSnippet(decoded, field, line, context, {
        isUrlTarget: options.isUrlTarget,
        decodeDepth: decodeDepth + 1,
      });
    }
  }

  if (options.isUrlTarget === true && UNSAFE_URL_SCHEME.test(text)) {
    context.collector.add({
      severity: "block",
      rule: "unsafe_url",
      field,
      line,
      excerpt: text.slice(0, 80),
      message: "Remove executable or inline data URLs from links and images.",
    });
  }

  // 1. Hard-blocking credentials.
  for (const pattern of CREDENTIAL_PATTERNS) {
    for (const match of text.matchAll(new RegExp(pattern.source, pattern.flags))) {
      const raw = match[0];
      if (raw === undefined) continue;
      context.collector.add({
        severity: "block",
        rule: "credential",
        field,
        line,
        excerpt: raw,
        message: "Looks like a credential, token, or private key. Remove it before publishing.",
      });
    }
  }
  for (const match of text.matchAll(new RegExp(SECRET_ASSIGNMENT.source, SECRET_ASSIGNMENT.flags))) {
    const raw = match[0];
    const value = match[1];
    if (raw === undefined || value === undefined || PLACEHOLDER_SECRET.test(value)) continue;
    context.collector.add({
      severity: "block",
      rule: "credential",
      field,
      line,
      excerpt: raw,
      message: "Looks like a secret assignment or connection credential. Remove it before publishing.",
    });
  }

  // 2. Hard-blocking internal attachment links.
  for (const match of text.matchAll(new RegExp(ATTACHMENT_PATH.source, ATTACHMENT_PATH.flags))) {
    const raw = match[0];
    if (raw === undefined) continue;
    context.collector.add({
      severity: "block",
      rule: "attachment_link",
      field,
      line,
      excerpt: raw,
      message: "Internal attachment URLs cannot be exposed in public previews. Remove the reference.",
    });
  }

  // 3. Hard-blocking raw Pier internal envelopes / transcript filenames.
  for (const match of text.matchAll(new RegExp(INTERNAL_ENVELOPE.source, INTERNAL_ENVELOPE.flags))) {
    const raw = match[0];
    if (raw === undefined) continue;
    context.collector.add({
      severity: "block",
      rule: "private_excerpt",
      field,
      line,
      excerpt: raw,
      message: "Internal agent envelope or transcript marker cannot be published.",
    });
  }

  // Scrub matched credentials before running warning patterns so a DB URI password (`pass@host`)
  // or secret value can never be echoed as an email/path/host warning excerpt.
  const warnText = scrubCredentials(text);

  // 4. Warning: local paths.
  for (const match of warnText.matchAll(new RegExp(LOCAL_PATH.source, LOCAL_PATH.flags))) {
    const raw = match[0];
    if (raw === undefined) continue;
    context.collector.add({
      severity: "warn",
      rule: "local_path",
      field,
      line,
      excerpt: raw,
      message: "Local filesystem path detected. Replace or remove machine-specific paths.",
    });
  }

  // 5. Warning: email addresses.
  for (const match of warnText.matchAll(new RegExp(EMAIL_ADDRESS.source, EMAIL_ADDRESS.flags))) {
    const raw = match[0];
    if (raw === undefined) continue;
    context.collector.add({
      severity: "warn",
      rule: "email",
      field,
      line,
      excerpt: raw,
      message: "Email address detected. Confirm it is meant to be public or remove it.",
    });
  }

  // 6. Warning: internal hostnames, private IPs, and configured workspace hosts.
  for (const match of warnText.matchAll(new RegExp(INTERNAL_HOST.source, INTERNAL_HOST.flags))) {
    const raw = match[0];
    if (raw === undefined) continue;
    context.collector.add({
      severity: "warn",
      rule: "internal_host",
      field,
      line,
      excerpt: raw,
      message: "Internal hostname or private network address detected.",
    });
  }
  if (context.allowedHostRegex !== undefined) {
    for (const match of warnText.matchAll(new RegExp(context.allowedHostRegex.source, context.allowedHostRegex.flags))) {
      const raw = match[0];
      if (raw === undefined) continue;
      context.collector.add({
        severity: "warn",
        rule: "internal_host",
        field,
        line,
        excerpt: raw,
        message: "Internal workspace host detected.",
      });
    }
  }

  // 7. Warning: private channel names, internal workspace routes, and thread citations.
  if (context.privateChannelRegex !== undefined) {
    for (const match of warnText.matchAll(new RegExp(context.privateChannelRegex.source, context.privateChannelRegex.flags))) {
      const raw = match[1];
      if (raw === undefined) continue;
      context.collector.add({
        severity: "warn",
        rule: "private_reference",
        field,
        line,
        excerpt: raw,
        message: "Reference to a private channel detected. Confirm no internal context leaks.",
      });
    }
  }
  for (const match of warnText.matchAll(new RegExp(INTERNAL_WORKSPACE_ROUTE.source, INTERNAL_WORKSPACE_ROUTE.flags))) {
    const raw = match[0];
    if (raw === undefined) continue;
    if (/^\/api\/attachments\//i.test(raw)) continue;
    context.collector.add({
      severity: "warn",
      rule: "private_reference",
      field,
      line,
      excerpt: raw,
      message: "Internal workspace route detected. External readers cannot open workspace paths.",
    });
  }
  for (const match of warnText.matchAll(new RegExp(THREAD_REFERENCE.source, THREAD_REFERENCE.flags))) {
    const raw = match[1];
    if (raw === undefined) continue;
    context.collector.add({
      severity: "warn",
      rule: "private_reference",
      field,
      line,
      excerpt: raw,
      message: "Internal thread reference detected. Remove internal message pointers unless intended.",
    });
  }
}

/** Strips Markdown list/quote prefixes to normalize a candidate line for private-excerpt matching. */
function normalizeCandidateLine(line: string): string {
  return line
    .replace(/^\s*(?:>+\s*|#{1,6}\s+|[-*+]\s+|\d+\.\s+)/, "")
    .trim()
    .toLowerCase();
}

const MIN_PRIVATE_MESSAGE_MATCH_LEN = 16;
const MIN_DRAFT_LINE_MATCH_LEN = 24;
const MAX_PREFLIGHT_CACHE_ENTRIES = 256;

const preflightCache = new Map<string, PublicationPreflightDto>();
const inFlightPreflight = new Map<string, Promise<PublicationPreflightDto>>();

/** Clears the in-process preflight result cache (intended for tests). */
export function clearPublicationPreflightCache(): void {
  preflightCache.clear();
  inFlightPreflight.clear();
}

function getCachedPreflight(key: string): PublicationPreflightDto | undefined {
  const hit = preflightCache.get(key);
  if (hit === undefined) return undefined;
  // Promote to most-recently used.
  preflightCache.delete(key);
  preflightCache.set(key, hit);
  return hit;
}

function setCachedPreflight(key: string, value: PublicationPreflightDto): void {
  if (preflightCache.has(key)) {
    preflightCache.delete(key);
  } else if (preflightCache.size >= MAX_PREFLIGHT_CACHE_ENTRIES) {
    const oldest = preflightCache.keys().next().value;
    if (oldest !== undefined) preflightCache.delete(oldest);
  }
  preflightCache.set(key, value);
}

interface DraftCandidate {
  readonly normalized: string;
  readonly raw: string;
  readonly field: PublicationPreflightField;
  readonly line: number | null;
}

interface AcNode {
  readonly next: Map<number, number>;
  fail: number;
  dictFail: number;
  out: DraftCandidate | undefined;
}

const MAX_AUTOMATON_CHARS = 250_000;

/**
 * Full-candidate Aho-Corasick automaton with dictionary suffix links (`dictFail`).
 * Indexes every unique normalized candidate string in full (zero prefix collision buckets,
 * zero `startsWith` verification loops). Combined with per-scan `visitedOutputs` pruning,
 * scanning an entire corpus runs in guaranteed O(|corpus| + |trie|) linear time even when
 * 1,000+ draft lines share an identical prefix or are nested suffixes of one another.
 */
function buildCandidateAutomaton(candidates: readonly DraftCandidate[]): readonly AcNode[] {
  const nodes: AcNode[] = [{ next: new Map(), fail: 0, dictFail: 0, out: undefined }];

  for (const candidate of candidates) {
    const pattern = candidate.normalized;
    let state = 0;
    for (let index = 0; index < pattern.length; index += 1) {
      const code = pattern.charCodeAt(index);
      let nextState = nodes[state]!.next.get(code);
      if (nextState === undefined) {
        nextState = nodes.length;
        nodes.push({ next: new Map(), fail: 0, dictFail: 0, out: undefined });
        nodes[state]!.next.set(code, nextState);
      }
      state = nextState;
    }
    nodes[state]!.out = candidate;
  }

  const queue: number[] = [];
  for (const child of nodes[0]!.next.values()) {
    nodes[child]!.fail = 0;
    nodes[child]!.dictFail = 0;
    queue.push(child);
  }
  for (let head = 0; head < queue.length; head += 1) {
    const current = queue[head]!;
    for (const [code, child] of nodes[current]!.next) {
      let fallback = nodes[current]!.fail;
      while (fallback !== 0 && !nodes[fallback]!.next.has(code)) {
        fallback = nodes[fallback]!.fail;
      }
      const failState = nodes[fallback]!.next.get(code) ?? 0;
      nodes[child]!.fail = failState;
      nodes[child]!.dictFail = nodes[failState]!.out !== undefined ? failState : nodes[failState]!.dictFail;
      queue.push(child);
    }
  }

  return nodes;
}

function scanMessageWithAutomaton(
  haystackLower: string,
  nodes: readonly AcNode[],
  visitedOutputs: Uint8Array,
  matched: Set<DraftCandidate>,
  totalCandidates: number,
): void {
  if (matched.size >= totalCandidates || haystackLower.length < MIN_DRAFT_LINE_MATCH_LEN) return;
  let state = 0;
  for (let index = 0; index < haystackLower.length; index += 1) {
    const code = haystackLower.charCodeAt(index);
    while (state !== 0 && !nodes[state]!.next.has(code)) {
      state = nodes[state]!.fail;
    }
    state = nodes[state]!.next.get(code) ?? 0;
    let outNode = nodes[state]!.out !== undefined ? state : nodes[state]!.dictFail;
    while (outNode !== 0 && visitedOutputs[outNode] === 0) {
      visitedOutputs[outNode] = 1;
      const candidate = nodes[outNode]!.out;
      if (candidate !== undefined) {
        matched.add(candidate);
        if (matched.size >= totalCandidates) return;
      }
      outNode = nodes[outNode]!.dictFail;
    }
  }
}

interface PrivateConversationSummary {
  readonly id: string;
  readonly kind: ConversationKind;
  readonly name: string | null;
  /** A private channel's names before it was renamed: they still name it, so they are as private. */
  readonly formerNames: readonly string[];
  readonly archivedAt: Date | null;
  readonly lastSeq: number;
}

const PRIVATE_CONVERSATION_EXCERPT_MESSAGE =
  "Matches verbatim text from a private conversation or direct message. Rewrite as a public summary.";

/** True when preflight detected a visibility-scoped verbatim excerpt from a private channel or DM. */
export function hasPrivateConversationExcerptBlock(preflight: PublicationPreflightDto): boolean {
  return preflight.findings.some(
    (finding) =>
      finding.severity === "block" &&
      finding.rule === "private_excerpt" &&
      finding.message === PRIVATE_CONVERSATION_EXCERPT_MESSAGE,
  );
}

/**
 * Checks whether the draft (raw source OR decoded visitor-visible text) contains
 * verbatim excerpts from private channels or DMs visible to `actorId`.
 *
 * - Strictly scoped to `visiblePrivateConversations` (already filtered via `visibleTo(actorId)`).
 * - Executes AT MOST ONE bounded SQL query (capped by `budget.maxConversations`,
 *   `budget.maxMessages`, SQL `left(..., budget.maxMessageChars)`, and `budget.maxCorpusChars`)
 *   and matches all draft lines (up to the full draft length) in linear time via Aho-Corasick.
 * - Findings report only text sliced directly from the caller's own draft (preserving
 *   draft casing, never echoing database casing or source conversation metadata).
 */
async function scanPrivateConversationExcerpts(
  db: DbPool,
  visiblePrivateConversations: readonly PrivateConversationSummary[],
  input: Pick<PreflightInput, "title" | "content" | "byline">,
  renderedBlocks: readonly RenderedTextBlock[],
  budget: PreflightBudget,
  collector: FindingCollector,
): Promise<void> {
  const activeConversations = visiblePrivateConversations
    .filter((conversation) => conversation.lastSeq > 0)
    .toSorted((a, b) => b.lastSeq - a.lastSeq || a.id.localeCompare(b.id));
  if (activeConversations.length === 0) return;

  let budgetExceeded = activeConversations.length > budget.maxConversations;
  const targetConversationIds = activeConversations.slice(0, budget.maxConversations).map((conversation) => conversation.id);

  // Single bounded DB query: never issues per-batch unindexed `OR strpos(...)` full scans.
  const rows = await db
    .select({
      excerpt: sql<string>`left(${messages.content}, ${budget.maxMessageChars})`,
      fullLength: sql<number>`char_length(${messages.content})::int`,
    })
    .from(messages)
    .where(and(eq(messages.kind, "chat"), inArray(messages.conversationId, targetConversationIds)))
    .orderBy(desc(messages.createdAt), desc(messages.id))
    .limit(budget.maxMessages + 1);

  if (rows.length > budget.maxMessages) {
    budgetExceeded = true;
  }
  const boundedRows = rows.slice(0, budget.maxMessages);

  const renderedCombined = renderedBlocks.map((block) => block.text).join("\n");
  const combined = `${input.title}\n${input.byline ?? ""}\n${input.content}\n${renderedCombined}`;
  const combinedLower = combined.toLowerCase();
  const contentLines = input.content.split("\n");

  const locateInDraft = (
    needleLower: string,
  ): { readonly field: PublicationPreflightField; readonly line: number | null; readonly excerpt: string } => {
    const titleAt = input.title.toLowerCase().indexOf(needleLower);
    if (titleAt !== -1) return { field: "title", line: null, excerpt: input.title.slice(titleAt, titleAt + needleLower.length) };
    if (input.byline !== null) {
      const bylineAt = input.byline.toLowerCase().indexOf(needleLower);
      if (bylineAt !== -1) {
        return { field: "byline", line: null, excerpt: input.byline.slice(bylineAt, bylineAt + needleLower.length) };
      }
    }
    for (let index = 0; index < contentLines.length; index += 1) {
      const lineText = contentLines[index] ?? "";
      const at = lineText.toLowerCase().indexOf(needleLower);
      if (at !== -1) {
        return { field: "content", line: index + 1, excerpt: lineText.slice(at, at + needleLower.length) };
      }
    }
    for (const block of renderedBlocks) {
      const at = block.text.toLowerCase().indexOf(needleLower);
      if (at !== -1) {
        return { field: "content", line: block.line, excerpt: block.text.slice(at, at + needleLower.length) };
      }
    }
    const at = combinedLower.indexOf(needleLower);
    return { field: "content", line: null, excerpt: at === -1 ? needleLower.slice(0, 80) : combined.slice(at, at + needleLower.length) };
  };

  // Collect every substantial line across the entire draft (raw + visitor-rendered, >= 24 chars).
  const candidates: DraftCandidate[] = [];
  const seenCandidates = new Set<string>();
  let totalCandidateChars = 0;
  const pushCandidate = (raw: string, field: PublicationPreflightField, line: number | null): void => {
    const normalized = normalizeCandidateLine(raw);
    if (normalized.length < MIN_DRAFT_LINE_MATCH_LEN || seenCandidates.has(normalized)) return;
    if (totalCandidateChars + normalized.length > MAX_AUTOMATON_CHARS) {
      budgetExceeded = true;
      return;
    }
    seenCandidates.add(normalized);
    totalCandidateChars += normalized.length;
    candidates.push({ normalized, raw: raw.trim(), field, line });
  };
  pushCandidate(input.title, "title", null);
  if (input.byline !== null) pushCandidate(input.byline, "byline", null);
  contentLines.forEach((line, index) => pushCandidate(line, "content", index + 1));
  for (const block of renderedBlocks) {
    block.text.split("\n").forEach((part, offset) => {
      pushCandidate(part, "content", block.line === null ? null : block.line + offset);
    });
  }

  const automatonNodes = candidates.length > 0 ? buildCandidateAutomaton(candidates) : undefined;
  const visitedOutputs = automatonNodes !== undefined ? new Uint8Array(automatonNodes.length) : undefined;
  const matchedCandidates = new Set<DraftCandidate>();
  const matchedFullMessages = new Set<string>();
  let scannedChars = 0;

  for (const row of boundedRows) {
    if (row.fullLength > budget.maxMessageChars) {
      budgetExceeded = true;
    }
    const remaining = budget.maxCorpusChars - scannedChars;
    if (remaining <= 0) {
      budgetExceeded = true;
      break;
    }
    let slice = row.excerpt;
    let truncatedByCorpus = false;
    if (slice.length > remaining) {
      slice = slice.slice(0, remaining);
      truncatedByCorpus = true;
      budgetExceeded = true;
    }
    scannedChars += slice.length;
    const msgLower = slice.toLowerCase();

    // Direction 1: an entire non-truncated private/DM chat message (>= 16 chars) appears in the draft.
    if (!truncatedByCorpus && row.fullLength <= budget.maxMessageChars) {
      const trimmedLower = msgLower.trim();
      if (
        trimmedLower.length >= MIN_PRIVATE_MESSAGE_MATCH_LEN &&
        !matchedFullMessages.has(trimmedLower) &&
        combinedLower.includes(trimmedLower)
      ) {
        matchedFullMessages.add(trimmedLower);
        const loc = locateInDraft(trimmedLower);
        collector.add({
          severity: "block",
          rule: "private_excerpt",
          field: loc.field,
          line: loc.line,
          excerpt: loc.excerpt.slice(0, 80),
          message: PRIVATE_CONVERSATION_EXCERPT_MESSAGE,
        });
      }
    }

    // Direction 2: true linear-time full-candidate Aho-Corasick scan (zero collision buckets).
    if (automatonNodes !== undefined && visitedOutputs !== undefined) {
      scanMessageWithAutomaton(msgLower, automatonNodes, visitedOutputs, matchedCandidates, candidates.length);
    }
  }

  for (const candidate of matchedCandidates) {
    collector.add({
      severity: "block",
      rule: "private_excerpt",
      field: candidate.field,
      line: candidate.line,
      excerpt: candidate.raw,
      message: PRIVATE_CONVERSATION_EXCERPT_MESSAGE,
    });
  }

  if (budgetExceeded) {
    collector.add({
      severity: "warn",
      rule: "private_excerpt",
      field: "source",
      line: null,
      excerpt: "Private history scan budget reached",
      message:
        "Visible private conversation history exceeded the automatic preflight scan budget. Review carefully to confirm no private excerpts remain.",
    });
  }
}

/**
 * Canonical SHA-256 hex digest of the exact set of non-blocking `warn` findings.
 * Returns `null` when there are no warnings. Publish binds warning acknowledgment
 * to this digest so any warning added after preview forces fresh owner confirmation.
 */
export function canonicalPreflightWarningsSha256(
  findings: readonly PublicationPreflightFindingDto[],
): string | null {
  const warnings = findings
    .filter((finding) => finding.severity === "warn")
    .map((finding) => ({
      rule: finding.rule,
      field: finding.field,
      line: finding.line,
      excerpt: finding.excerpt,
      message: finding.message,
    }))
    .toSorted(
      (a, b) =>
        a.rule.localeCompare(b.rule) ||
        a.field.localeCompare(b.field) ||
        (a.line ?? -1) - (b.line ?? -1) ||
        a.excerpt.localeCompare(b.excerpt) ||
        a.message.localeCompare(b.message),
    );
  if (warnings.length === 0) return null;
  return createHash("sha256").update(JSON.stringify(warnings)).digest("hex");
}

function resolveBudget(override?: Partial<PreflightBudget>): PreflightBudget {
  return {
    maxConversations: override?.maxConversations ?? DEFAULT_PREFLIGHT_BUDGET.maxConversations,
    maxMessages: override?.maxMessages ?? DEFAULT_PREFLIGHT_BUDGET.maxMessages,
    maxMessageChars: override?.maxMessageChars ?? DEFAULT_PREFLIGHT_BUDGET.maxMessageChars,
    maxCorpusChars: override?.maxCorpusChars ?? DEFAULT_PREFLIGHT_BUDGET.maxCorpusChars,
  };
}

/** Runs all static and visibility-scoped database preflight checks on a proposed public edition. */
export async function runPublicationPreflight(db: DbPool, input: PreflightInput): Promise<PublicationPreflightDto> {
  const budget = resolveBudget(input.budget);
  const allowedHosts = configuredAllowedHosts(input.allowedHosts);

  // Single metadata + corpus watermark query strictly scoped to `actorId`'s visible private/DM conversations.
  const visiblePrivateConversations = await db
    .select({
      id: conversations.id,
      kind: conversations.kind,
      name: conversations.name,
      formerNames: conversations.formerNames,
      archivedAt: conversations.archivedAt,
      lastSeq: conversations.lastSeq,
    })
    .from(conversations)
    .innerJoin(root, isRootOfConversation)
    .where(and(inArray(root.kind, ["private", "dm"]), visibleTo(input.actorId)));

  const watermark = visiblePrivateConversations
    .map(
      (row) =>
        `${row.id}:${row.kind}:${row.name ?? ""}:${row.formerNames.join(",")}:${row.archivedAt === null ? "open" : "arch"}:${row.lastSeq}`,
    )
    .toSorted()
    .join("|");

  const cacheKey = createHash("sha256")
    .update(
      JSON.stringify({
        actorId: input.actorId,
        title: input.title,
        content: input.content,
        byline: input.byline,
        sourceHomeKind: input.sourceHomeKind,
        allowedHosts,
        budget,
        watermark,
      }),
    )
    .digest("hex");

  const cached = getCachedPreflight(cacheKey);
  if (cached !== undefined) return cached;

  const shouldCoalesce = input.coalesce !== false;
  if (shouldCoalesce) {
    const pending = inFlightPreflight.get(cacheKey);
    if (pending !== undefined) return pending;
  }

  const compute = async (): Promise<PublicationPreflightDto> => {
    const collector = createCollector();

    const privateNames = visiblePrivateConversations
      .filter((row) => row.kind === "private" && row.archivedAt === null)
      .flatMap((row) => [row.name, ...row.formerNames].map((name) => name?.trim().toLowerCase() ?? ""))
      .filter((name) => name !== "");
    const privateChannelRegex =
      privateNames.length === 0
        ? undefined
        : new RegExp(`(?:^|[^\\w/])(#(?:${privateNames.map(escapeRegExp).join("|")})(?::\\d+)?)(?=$|[^\\w-])`, "gi");

    const allowedHostRegex =
      allowedHosts.length === 0
        ? undefined
        : new RegExp(`\\b(?:${allowedHosts.map(escapeRegExp).join("|")})\\b`, "gi");

    const context: ScanContext = { collector, privateChannelRegex, allowedHostRegex };

    if (input.sourceHomeKind === "private" || input.sourceHomeKind === "dm") {
      collector.add({
        severity: "warn",
        rule: "private_source_doc",
        field: "source",
        line: null,
        excerpt: "Private source Doc",
        message: "Source Doc belongs to a private conversation. Confirm no private operational details remain.",
      });
    }

    // Scan title and optional byline.
    scanSnippet(input.title, "title", null, context);
    if (input.byline !== null) scanSnippet(input.byline, "byline", null, context);

    // Inspect Markdown AST for link targets, image targets/alt text, definitions, code lines, and decoded visitor text.
    const inspected = inspectPublicMarkdown(input.content);

    for (const link of inspected.links) {
      scanSnippet(link.target, "link_target", link.line, context, { isUrlTarget: true });
      if (link.title !== null) scanSnippet(link.title, "link_target", link.line, context);
    }
    for (const image of inspected.images) {
      scanSnippet(image.target, "image_src", image.line, context, { isUrlTarget: true });
      scanSnippet(image.label, "image_alt", image.line, context);
      if (image.title !== null) scanSnippet(image.title, "image_alt", image.line, context);
    }
    for (const def of inspected.definitions) {
      scanSnippet(def.target, "definition_target", def.line, context, { isUrlTarget: true });
      if (def.title !== null) scanSnippet(def.title, "definition_target", def.line, context);
    }

    // Scan decoded visitor-visible text derived from the exact rendered AST (catches HTML entities,
    // Markdown escapes, and inline formatting splitting tokens/paths/emails/excerpts).
    for (const block of inspected.renderedBlocks) {
      const blockLines = block.text.split("\n");
      blockLines.forEach((part, offset) => {
        const lineNumber = block.line === null ? null : block.line + offset;
        const field: PublicationPreflightField =
          lineNumber !== null && inspected.codeBlockLines.has(lineNumber) ? "code_block" : "content";
        scanSnippet(part, field, lineNumber, context);
      });
    }

    // Also scan raw Markdown lines so nothing hidden in raw syntax escapes.
    const lines = input.content.split("\n");
    lines.forEach((lineText, index) => {
      const lineNumber = index + 1;
      const field: PublicationPreflightField = inspected.codeBlockLines.has(lineNumber) ? "code_block" : "content";
      scanSnippet(lineText, field, lineNumber, context);
    });

    // Single bounded scan against private channels and DMs visible to the caller.
    await scanPrivateConversationExcerpts(
      db,
      visiblePrivateConversations,
      input,
      inspected.renderedBlocks,
      budget,
      collector,
    );

    const findings = collector.list();
    const result: PublicationPreflightDto = {
      blocked: findings.some((finding) => finding.severity === "block"),
      warnings_sha256: canonicalPreflightWarningsSha256(findings),
      findings,
      degraded_links: inspected.links.map(({ label, target, line }) => ({
        label: scrubCredentialsFromExcerpt(label),
        target: scrubCredentialsFromExcerpt(target),
        line,
      })),
      degraded_images: inspected.images.map(({ label, target, line }) => ({
        label: scrubCredentialsFromExcerpt(label),
        target: scrubCredentialsFromExcerpt(target),
        line,
      })),
    };
    setCachedPreflight(cacheKey, result);
    return result;
  };

  if (!shouldCoalesce) return compute();

  const promise = compute().finally(() => {
    if (inFlightPreflight.get(cacheKey) === promise) {
      inFlightPreflight.delete(cacheKey);
    }
  });
  inFlightPreflight.set(cacheKey, promise);
  return promise;
}
