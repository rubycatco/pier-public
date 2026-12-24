/**
 * Pure presentation helpers for Tasks waiting on a person or another agent:
 * who is asking, the primary one-line / first-sentence request to show upfront
 * (keeping Markdown links and PR URLs intact while collapsing long background
 * paragraphs), and composer placeholder hints that distinguish follow-up chat
 * messages from resolving a waiting Task.
 */

import type { ActorKind, TaskDto, TaskStatus, TaskWaitingOn } from "@pier/shared/protocol";

import { asksOf, type Asking } from "./asks.ts";
import { mayAnswer, mayDecideApproval } from "./board.ts";

/** First lines up to this visible length stay intact (including a second short "how to reply" sentence). */
export const MAX_SHORT_PROMPT_VISIBLE_CHARS = 120;

/** When splitting an overlong single-line note, combine adjacent leading short sentences up to this visible length. */
const COMBINED_SENTENCE_VISIBLE_CHARS = 65;

/** Minimum visible characters before accepting a sentence break or trimming a trailing aside. */
const MIN_HEADLINE_VISIBLE_CHARS = 10;

/** Trailing parenthetical remarks without URLs at or above this visible length fold into the full details. */
const TRAILING_ASIDE_VISIBLE_CHARS = 24;

/** Cap bare URLs when estimating visible reading length so long GitHub diff links do not count as prose walls. */
const VISIBLE_URL_CAP = 24;

export interface WaitingPromptTarget {
  readonly status: TaskStatus;
  readonly waiting_on: TaskWaitingOn | null;
  readonly waiting_for: string | null;
  readonly waiting_for_kind: ActorKind | null;
  readonly waiting_by?: string | null | undefined;
}

export interface SplitWaitingPrompt {
  /** Primary request line or extracted first sentence (valid Markdown); null when `note` is empty. */
  readonly headline: string | null;
  /** Trimmed verbatim Markdown note; null when `note` is empty. */
  readonly full: string | null;
  /** True when `full` holds additional details beyond `headline` and an expand toggle should be offered. */
  readonly hasMore: boolean;
}

/** Shared draft key matching `useTaskActions`: binds a reply draft to the specific waiting event when present. */
export const requestKeyForTask = (task: Pick<TaskDto, "waiting_event_id" | "waiting_note">): string | null =>
  task.waiting_event_id ?? task.waiting_note;

/**
 * Who asks whom, in direct words: `@scout asks you` / `@scout asks for your approval`
 * when waiting on the owner, `@scout asks @tibo` when waiting on another agent, and
 * neutral words when the event author is unknown.
 */
export function waitingHeading(
  task: WaitingPromptTarget,
  fallbackAsker?: string | null | undefined,
): string {
  if (task.status !== "waiting") return "";
  const asker = task.waiting_by ?? fallbackAsker ?? null;

  if (task.waiting_for_kind === "agent") {
    const whom = task.waiting_for !== null ? `@${task.waiting_for}` : "an agent";
    return asker !== null ? `@${asker} asks ${whom}` : `Asking ${whom}`;
  }

  if (task.waiting_on === "external") {
    return asker !== null ? `@${asker} waits on something outside Pier` : "Waiting on something outside Pier";
  }

  if (task.waiting_on === "approval") {
    return asker !== null ? `@${asker} asks for your approval` : "Waiting for your approval";
  }

  return asker !== null ? `@${asker} asks you` : "Waiting for your answer";
}

/** The chat button keeps saying what it sends even after typing replaces the placeholder. */
export function taskComposer(
  task: Asking & Pick<TaskDto, "waiting_on" | "waiting_for" | "waiting_for_kind"> | undefined,
  myHandle: string,
  target: string,
): { readonly placeholder: string; readonly action?: "Comment"; readonly hint?: string } {
  if (task !== undefined && (mayAnswer(task, myHandle) || mayDecideApproval(task))) {
    return {
      placeholder: "Ask a follow-up…",
      action: "Comment",
      hint: `A comment leaves the ${asksOf(task).length > 1 ? "requests" : mayDecideApproval(task) ? "approval" : "question"} open.`,
    };
  }
  return { placeholder: `Message ${target}` };
}

/** Estimates human-perceived character length, counting `[label](url)` and `[label][ref]` by their label and capping bare URLs. */
export function visiblePromptLength(text: string): number {
  const cleaned = text
    .replace(/!?\[([^\]]*)\](?:\([^)]*\)|\[[^\]]*\])/g, "$1")
    .replace(/https?:\/\/[^\s)）\]]+/gi, (url) => "x".repeat(Math.min(url.length, VISIBLE_URL_CAP)))
    .replace(/`([^`]+)`/g, "$1")
    .replace(/(\*\*|__|~~)([^*_~]+)\1/g, "$2")
    .trim();
  return [...cleaned].length;
}

const stripLeadingBlockSyntax = (line: string): string => line.replace(/^(?:#{1,6}\s+|>\s*)+/, "").trim();

interface AtomicSpan {
  readonly start: number;
  readonly end: number;
}

/** Collects indivisible inline spans (`code`, `[label](url)`, bare `https://...`) inside a single line. */
function collectAtomicSpans(line: string): AtomicSpan[] {
  const spans: AtomicSpan[] = [];
  let index = 0;
  while (index < line.length) {
    if (line[index] === "`") {
      let ticks = 1;
      while (line[index + ticks] === "`") ticks += 1;
      const fence = "`".repeat(ticks);
      const close = line.indexOf(fence, index + ticks);
      const end = close === -1 ? line.length : close + ticks;
      spans.push({ start: index, end });
      index = end;
      continue;
    }

    const rest = line.slice(index);
    const mdLink = /^!?\[[^\]]*\](?:\([^)]*\)|\[[^\]]*\])/.exec(rest);
    if (mdLink !== null) {
      const end = index + mdLink[0].length;
      spans.push({ start: index, end });
      index = end;
      continue;
    }

    const bareUrl = /^https?:\/\/[^\s)）\]]+/i.exec(rest);
    if (bareUrl !== null) {
      let urlText = bareUrl[0];
      // Leave trailing sentence punctuation outside the URL span so `https://.../pull/81.` ends at `81`.
      while (/[.,;:!?。，；：！？]$/.test(urlText)) {
        urlText = urlText.slice(0, -1);
      }
      if (urlText.length > "https://".length) {
        const end = index + urlText.length;
        spans.push({ start: index, end });
        index = end;
        continue;
      }
    }

    index += 1;
  }
  return spans;
}

const CJK_SENTENCE_END = new Set(["。", "！", "？", "；"]);
const ASCII_SENTENCE_END = new Set([".", "!", "?", ";"]);
const CLAUSE_BREAK = new Set(["，", ",", "、", "：", ":"]);

/** Finds top-level sentence end offsets (inclusive) in `line`, skipping URLs, Markdown links, code, parens and CJK quotes. */
function sentenceEndOffsets(line: string, spans: readonly AtomicSpan[]): number[] {
  const ends: number[] = [];
  let spanIdx = 0;
  let asciiParens = 0;
  let cjkParens = 0;
  let cornerQuotes = 0;

  for (let i = 0; i < line.length; i += 1) {
    while (spanIdx < spans.length && (spans[spanIdx]?.end ?? 0) <= i) spanIdx += 1;
    const activeSpan = spans[spanIdx];
    if (activeSpan !== undefined && i >= activeSpan.start && i < activeSpan.end) {
      i = activeSpan.end - 1;
      continue;
    }

    const ch = line[i]!;
    if (ch === "(") asciiParens += 1;
    else if (ch === ")" && asciiParens > 0) asciiParens -= 1;
    else if (ch === "（") cjkParens += 1;
    else if (ch === "）" && cjkParens > 0) cjkParens -= 1;
    else if (ch === "「" || ch === "『") cornerQuotes += 1;
    else if ((ch === "」" || ch === "』") && cornerQuotes > 0) cornerQuotes -= 1;

    if (asciiParens > 0 || cjkParens > 0 || cornerQuotes > 0) continue;

    if (CJK_SENTENCE_END.has(ch)) {
      ends.push(i + 1);
      continue;
    }

    if (ASCII_SENTENCE_END.has(ch)) {
      const next = line[i + 1];
      const isTrailingOrSpace = next === undefined || /\s/.test(next);
      // Skip leading numbered-list prefix like `1. Merge PR #81`.
      const isLeadingOrdinal = ch === "." && /^\s*\d+$/.test(line.slice(0, i));
      if (isTrailingOrSpace && !isLeadingOrdinal) {
        ends.push(i + 1);
      }
    }
  }
  return ends;
}

/**
 * Trims a long trailing non-URL parenthetical remark from an extracted first sentence
 * (such as `PR #81 已就绪，等合并：https://.../pull/81 （cf64a33：CI 通过，Codex 无问题…）。`)
 * while preserving URL parentheticals like `PR #81（https://.../pull/81）`.
 */
function trimTrailingBackgroundAside(sentence: string): { readonly text: string; readonly trimmed: boolean } {
  const withoutEndPunct = sentence.replace(/[。.!！?？;；]+$/, "").trimEnd();
  if (withoutEndPunct.length === 0) return { text: sentence, trimmed: false };

  const lastChar = withoutEndPunct.at(-1);
  if (lastChar !== "）" && lastChar !== ")") return { text: sentence, trimmed: false };

  const openChar = lastChar === "）" ? "（" : "(";
  let depth = 0;
  let openIndex = -1;
  for (let i = withoutEndPunct.length - 1; i >= 0; i -= 1) {
    const ch = withoutEndPunct[i];
    if (ch === lastChar) depth += 1;
    else if (ch === openChar) {
      depth -= 1;
      if (depth === 0) {
        openIndex = i;
        break;
      }
    }
  }
  if (openIndex <= 0) return { text: sentence, trimmed: false };

  const main = withoutEndPunct.slice(0, openIndex).trimEnd();
  const aside = withoutEndPunct.slice(openIndex + 1, -1).trim();
  if (
    visiblePromptLength(main) >= 12 &&
    !/https?:\/\//i.test(aside) &&
    visiblePromptLength(aside) >= TRAILING_ASIDE_VISIBLE_CHARS
  ) {
    return { text: main, trimmed: true };
  }
  return { text: sentence, trimmed: false };
}

/** Truncates a punctuation-free overlong line at a safe boundary outside links, URLs and inline code. */
function truncateLongClause(line: string, spans: readonly AtomicSpan[]): string {
  let spanIdx = 0;
  let safeCut = 0;
  let preferredBreak = 0;

  for (let i = 0; i < line.length; ) {
    while (spanIdx < spans.length && (spans[spanIdx]?.end ?? 0) <= i) spanIdx += 1;
    const activeSpan = spans[spanIdx];
    if (activeSpan !== undefined && i === activeSpan.start) {
      const candidateEnd = activeSpan.end;
      const len = visiblePromptLength(line.slice(0, candidateEnd));
      if (len > MAX_SHORT_PROMPT_VISIBLE_CHARS && safeCut > 0) break;
      safeCut = candidateEnd;
      i = candidateEnd;
      continue;
    }

    const codePoint = line.codePointAt(i);
    const step = codePoint !== undefined && codePoint > 0xffff ? 2 : 1;
    const ch = line.slice(i, i + step);
    const nextEnd = i + step;
    const len = visiblePromptLength(line.slice(0, nextEnd));
    if (len > MAX_SHORT_PROMPT_VISIBLE_CHARS && safeCut > 0) break;

    safeCut = nextEnd;
    if (len >= 48 && (/\s/.test(ch) || CLAUSE_BREAK.has(ch))) {
      preferredBreak = CLAUSE_BREAK.has(ch) ? i : nextEnd;
    }
    i = nextEnd;
  }

  const cut = preferredBreak > 0 ? preferredBreak : safeCut;
  const prefix = line.slice(0, cut).replace(/[\s,，、:：;；—-]+$/, "").trimEnd();
  return `${prefix}…`;
}

interface ReferenceDefinition {
  readonly label: string;
  readonly line: string;
}

const REFERENCE_DEFINITION_PATTERN = /^\s{0,3}\[((?!\^)[^\]]+)\]:\s*\S+.*$/;
const normalizeReferenceLabel = (label: string): string => label.trim().replace(/\s+/g, " ").toLowerCase();

/** Appends any Markdown link reference definitions (`[ref]: url`) referenced by `headline` so collapsed prompts stay clickable. */
function attachReferencedDefinitions(headline: string, definitions: readonly ReferenceDefinition[]): string {
  if (definitions.length === 0) return headline;

  const withoutInlineCode = headline.replace(/`+[^`]*`+/g, " ");
  const referenced = new Set<string>();

  for (const match of withoutInlineCode.matchAll(/!?\[([^\]]+)\](?:\[([^\]]*)\]|\([^)]*\))?/g)) {
    const full = match[0];
    // Inline `[label](url)` links carry their own destination.
    if (full.endsWith(")")) continue;
    const text = match[1] ?? "";
    const explicitRef = match[2];
    const targetLabel = explicitRef !== undefined && explicitRef.trim() !== "" ? explicitRef : text;
    const normalized = normalizeReferenceLabel(targetLabel);
    if (normalized !== "") referenced.add(normalized);
  }

  if (referenced.size === 0) return headline;

  const seen = new Set<string>();
  const attached: string[] = [];
  for (const definition of definitions) {
    if (referenced.has(definition.label) && !seen.has(definition.label)) {
      seen.add(definition.label);
      attached.push(definition.line);
    }
  }
  return attached.length === 0 ? headline : `${headline}\n\n${attached.join("\n")}`;
}

function extractFirstLineFromProseOrFence(rawLines: readonly string[]): {
  readonly firstLine: string;
  readonly hasRemaining: boolean;
  readonly fromCodeOnly: boolean;
  readonly definitions: readonly ReferenceDefinition[];
} {
  let inFence: string | undefined;
  let firstCodeLine: string | undefined;
  let proseIndex = -1;
  const definitions: ReferenceDefinition[] = [];
  const proseLineIndices: number[] = [];

  for (let i = 0; i < rawLines.length; i += 1) {
    const rawLine = rawLines[i]!;
    const trimmed = rawLine.trim();
    if (trimmed === "") continue;

    const fenceMatch = /^(`{3,}|~{3,})/.exec(trimmed);
    if (fenceMatch !== null) {
      const marker = fenceMatch[1]![0]!;
      if (inFence === undefined) inFence = marker;
      else if (inFence === marker) inFence = undefined;
      continue;
    }

    if (inFence !== undefined) {
      if (firstCodeLine === undefined) firstCodeLine = trimmed;
      continue;
    }

    const defMatch = REFERENCE_DEFINITION_PATTERN.exec(rawLine);
    if (defMatch?.[1] !== undefined) {
      const label = normalizeReferenceLabel(defMatch[1]);
      if (label !== "") {
        definitions.push({ label, line: trimmed });
        continue;
      }
    }

    const cleaned = stripLeadingBlockSyntax(trimmed);
    if (cleaned !== "") {
      if (proseIndex === -1) proseIndex = i;
      proseLineIndices.push(i);
    }
  }

  if (proseIndex !== -1) {
    const firstLine = stripLeadingBlockSyntax(rawLines[proseIndex]!.trim());
    const hasOtherProseOrCode = proseLineIndices.length > 1 || firstCodeLine !== undefined;
    return { firstLine, hasRemaining: hasOtherProseOrCode, fromCodeOnly: false, definitions };
  }

  if (firstCodeLine !== undefined) {
    const sanitized = firstCodeLine.replace(/`/g, "'");
    const clipped = sanitized.length > 96 ? `${sanitized.slice(0, 96)}…` : sanitized;
    return { firstLine: `\`${clipped}\``, hasRemaining: true, fromCodeOnly: true, definitions };
  }

  return { firstLine: stripLeadingBlockSyntax(rawLines[0]!.trim()), hasRemaining: false, fromCodeOnly: false, definitions };
}

/**
 * Extracts the primary upfront prompt from a Task's `waiting_note`:
 * - Keeps a concise first line (`<= 120` visible characters, including a short
 *   second "how to reply" sentence) intact; folds any subsequent lines while
 *   preserving referenced `[ref]: url` link definitions so collapsed Markdown
 *   links remain clickable.
 * - Splits a long single-line wall of text (like `T-48 [50]`) at the first
 *   top-level sentence boundary outside URLs, Markdown links, inline code,
 *   parentheses and CJK quotes, trimming long trailing non-URL parenthetical
 *   remarks into the expandable full view.
 */
export function splitWaitingPrompt(note: string | null | undefined, options: { readonly whole?: boolean } = {}): SplitWaitingPrompt {
  // What the server is to do once approved is shown in full wherever it can be approved: every value, and the Runs it ends.
  if (options.whole === true) {
    const whole = (note ?? "").trim();
    return whole === "" ? { headline: null, full: null, hasMore: false } : { headline: whole, full: whole, hasMore: false };
  }
  const full = (note ?? "").trim();
  if (full === "") return { headline: null, full: null, hasMore: false };

  const rawLines = full.split(/\r?\n/);
  const { firstLine, hasRemaining, fromCodeOnly, definitions } = extractFirstLineFromProseOrFence(rawLines);
  if (firstLine === "") return { headline: full, full, hasMore: false };
  if (fromCodeOnly) return { headline: firstLine, full, hasMore: true };

  if (visiblePromptLength(firstLine) <= MAX_SHORT_PROMPT_VISIBLE_CHARS) {
    return { headline: attachReferencedDefinitions(firstLine, definitions), full, hasMore: hasRemaining };
  }

  const spans = collectAtomicSpans(firstLine);
  const ends = sentenceEndOffsets(firstLine, spans);

  let chosenEnd: number | undefined;
  for (const end of ends) {
    const candidate = firstLine.slice(0, end).trim();
    const len = visiblePromptLength(candidate);
    if (len < MIN_HEADLINE_VISIBLE_CHARS) continue;
    if (chosenEnd === undefined) {
      if (len <= MAX_SHORT_PROMPT_VISIBLE_CHARS) {
        chosenEnd = end;
      }
      // If even the first sentence exceeds MAX_SHORT_PROMPT_VISIBLE_CHARS, check whether trimming a trailing aside brings it under budget.
      if (chosenEnd === undefined) {
        const trimmed = trimTrailingBackgroundAside(candidate);
        if (trimmed.trimmed && visiblePromptLength(trimmed.text) <= MAX_SHORT_PROMPT_VISIBLE_CHARS) {
          return { headline: attachReferencedDefinitions(trimmed.text, definitions), full, hasMore: true };
        }
      }
      if (chosenEnd === undefined) break;
    } else if (len <= COMBINED_SENTENCE_VISIBLE_CHARS) {
      // Combine a short second "how to reply" sentence when both fit comfortably together.
      chosenEnd = end;
    } else {
      break;
    }
  }

  if (chosenEnd !== undefined) {
    const extracted = firstLine.slice(0, chosenEnd).trim();
    const trimmed = trimTrailingBackgroundAside(extracted);
    const hasMoreInFirstLine = chosenEnd < firstLine.length && firstLine.slice(chosenEnd).trim() !== "";
    return {
      headline: attachReferencedDefinitions(trimmed.text, definitions),
      full,
      hasMore: hasRemaining || hasMoreInFirstLine || trimmed.trimmed,
    };
  }

  return {
    headline: attachReferencedDefinitions(truncateLongClause(firstLine, spans), definitions),
    full,
    hasMore: true,
  };
}

/**
 * A bare GitHub pull request or issue address: not already the target of a Markdown link or inside `<…>`, nor the
 * destination of a reference definition (`[pr]: https://…`).
 */
const BARE_GITHUB_ITEM = /(?<![(<[\w/])(?<!^[ \t]*\[[^\]\n]+\]:[ \t]*)https:\/\/github\.com\/[\w.-]+\/([\w.-]+)\/(?:pull|issues)\/(\d+)(?![\w/#?.-]*[\w/#?-])/gm;

/** Fenced code blocks (to their closing fence, or the end) and inline code spans, which are shown as written. */
const MARKDOWN_CODE = /^[ \t]*(`{3,}|~{3,})[^\n]*\n[\s\S]*?(?:^[ \t]*\1[ \t]*$|(?![\s\S]))|(`+)[\s\S]*?[^`]\2(?!`)/gm;

// Only combine a repeated PR number and a parenthesized URL when both identify the same pull request.
const NAMED_PR = /(^|[ \t])PR #([1-9]\d*)[ \t]*\((https:\/\/github\.com\/([\w.-]+\/[\w.-]+)\/pull\/\2)\)/gm;

function withPrLabels(markdown: string, shortenBare: boolean): string {
  const format = (text: string) => {
    const linked = text.replace(NAMED_PR, "$1[$4#$2]($3)");
    if (!shortenBare) return linked;
    return linked.replace(BARE_GITHUB_ITEM, (url: string, repo: string, number: string) => `[${repo}#${number}](${url})`);
  };
  let out = "";
  let from = 0;
  for (const code of markdown.matchAll(MARKDOWN_CODE)) {
    out += format(markdown.slice(from, code.index)) + code[0];
    from = code.index + code[0].length;
  }
  return out + format(markdown.slice(from));
}

/** The full request keeps the owner, repository and original link. Leave standalone URLs as written. */
export function linkNamedPullRequests(markdown: string): string {
  return withPrLabels(markdown, false);
}

/** On short cards, use repo#n for bare GitHub pull request and issue addresses. */
export function shortenPullRequestLinks(markdown: string): string {
  return withPrLabels(markdown, true);
}
