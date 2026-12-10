/**
 * Pure helpers for an agent's read-only memory repository browser (`ui/AgentMemory.tsx`):
 * file partitioning (`MEMORY.md` vs `notes/` and `skills/`), byte formatting, estimated
 * token budget meter thresholds, Markdown file detection, commit message splitting, and
 * unified diff line classification.
 */

import { MEMORY_INDEX_FILE, MEMORY_TOKEN_LIMIT, type MemoryFileDto } from "@pier/shared/protocol";

export const MEMORY_VIEWS = ["index", "files", "history"] as const;
export type MemoryView = (typeof MEMORY_VIEWS)[number];

export interface PartitionedMemoryFiles {
  readonly index: MemoryFileDto | undefined;
  readonly others: readonly MemoryFileDto[];
}

/** Splits `MEMORY.md` from all other tracked files, sorting the rest lexicographically by path. */
export function partitionMemoryFiles(files: readonly MemoryFileDto[]): PartitionedMemoryFiles {
  const index = files.find((file) => file.path === MEMORY_INDEX_FILE);
  const others = files
    .filter((file) => file.path !== MEMORY_INDEX_FILE)
    .toSorted((a, b) => a.path.localeCompare(b.path));
  return { index, others };
}

/** Formats a file size concisely in bytes or kilobytes (`512 B`, `4.2 KB`, `1.1 MB`). */
export function formatMemoryBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

/** True when a memory repository path names a Markdown file that can be rendered cleanly. */
export function isMarkdownMemoryPath(path: string): boolean {
  return /\.(?:md|markdown|mdx)$/i.test(path);
}

export type MemoryBudgetTone = "signal" | "amber" | "rose";

export interface MemoryBudgetSummary {
  readonly tokens: number;
  readonly limit: number;
  readonly share: number;
  readonly barPercent: number;
  readonly tone: MemoryBudgetTone;
  readonly overLimit: boolean;
}

/** Computes how much of `MEMORY_TOKEN_LIMIT` `MEMORY.md` fills and which meter color applies. */
export function describeMemoryBudget(tokens: number, limit: number = MEMORY_TOKEN_LIMIT): MemoryBudgetSummary {
  const safeLimit = limit > 0 ? limit : MEMORY_TOKEN_LIMIT;
  const share = Math.max(0, tokens / safeLimit);
  const tone: MemoryBudgetTone = share > 1 ? "rose" : share > 0.8 ? "amber" : "signal";
  return {
    tokens,
    limit: safeLimit,
    share,
    barPercent: Math.min(100, share * 100),
    tone,
    overLimit: share > 1,
  };
}

/** Splits a git commit message into its first-line subject and optional trimmed body. */
export function splitCommitMessage(message: string): { readonly subject: string; readonly body: string | null } {
  const newline = message.indexOf("\n");
  if (newline === -1) return { subject: message.trim() || "(no message)", body: null };
  const subject = message.slice(0, newline).trim() || "(no message)";
  const body = message.slice(newline + 1).trim();
  return { subject, body: body === "" ? null : body };
}

export type DiffLineKind = "meta" | "hunk" | "add" | "remove" | "context";

/** Classifies one line of a unified git diff without mistaking `+++`/`---` file headers for additions or deletions. */
export function classifyDiffLine(line: string): DiffLineKind {
  if (
    line.startsWith("diff ") ||
    line.startsWith("index ") ||
    line.startsWith("+++") ||
    line.startsWith("---") ||
    line.startsWith("new file ") ||
    line.startsWith("deleted file ") ||
    line.startsWith("rename ")
  ) {
    return "meta";
  }
  if (line.startsWith("@@")) return "hunk";
  if (line.startsWith("+")) return "add";
  if (line.startsWith("-")) return "remove";
  return "context";
}
