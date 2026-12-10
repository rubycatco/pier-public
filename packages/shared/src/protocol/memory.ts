/**
 * An agent's memory as the web page shows it: what the branch `main` of its
 * memory repository holds and how it got there (docs/DESIGN.md §4.4). Read
 * only. It may hold what the agent took from private conversations, so only
 * the agent itself and the workspace's owner and admins may read it, as with
 * the repository.
 *
 * Every read names a commit: the first, `GET /api/agents/:handle/memory`, says
 * which commit `main` is at, and the reads after it pass that commit as `rev`,
 * so that a push in between does not mix two versions on one page.
 */

/**
 * How much of MEMORY.md an agent is shown, in estimated tokens
 * (`estimateTokens`) like every limit on what an agent is shown. Past it the
 * daemon reminds the agent to tidy it.
 */
export const MEMORY_TOKEN_LIMIT = 4_000;

/** The file every Run is shown. */
export const MEMORY_INDEX_FILE = "MEMORY.md";

/** Bytes of one file the server sends; past it the text is cut. */
export const MEMORY_FILE_BYTES_SHOWN = 512 * 1024;
/** Bytes of one commit's diff the server sends; past it the diff is cut. */
export const MEMORY_DIFF_BYTES_SHOWN = 256 * 1024;
/** Commits one read of the history lists, newest first. */
export const MEMORY_COMMITS_LISTED = 50;

/** What a commit hash looks like: SHA-1 or SHA-256, in full. */
export const MEMORY_REV_PATTERN = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;

export const agentMemoryPath = (handle: string): string => `/api/agents/${encodeURIComponent(handle)}/memory`;

export interface MemoryCommitDto {
  readonly sha: string;
  /** Who made the commit, as git records it, such as `@scout` or the runner. */
  readonly author: string;
  readonly at: string;
  readonly message: string;
}

export interface MemoryFileDto {
  /** Relative to the repository's root, such as `notes/runtime.md`. */
  readonly path: string;
  readonly bytes: number;
}

/** `GET /api/agents/:handle/memory`: the files `main` holds. */
export interface AgentMemoryResponse {
  /** The commit `main` is at; null while the agent has recorded nothing. Pass it as `rev` to the reads after this one. */
  readonly rev: string | null;
  readonly commit: MemoryCommitDto | null;
  /** Every file, by path. */
  readonly files: readonly MemoryFileDto[];
}

/** `GET /api/agents/:handle/memory/file?path=&rev=` */
export interface AgentMemoryFileResponse {
  readonly rev: string;
  readonly path: string;
  readonly bytes: number;
  /** Null for a file that is not text. */
  readonly content: string | null;
  /** True when `content` holds only the first `MEMORY_FILE_BYTES_SHOWN` bytes. */
  readonly truncated: boolean;
}

/** `GET /api/agents/:handle/memory/log?rev=&path=`: the commits up to `rev`, newest first; with `path`, those that changed it. */
export interface AgentMemoryLogResponse {
  readonly commits: readonly MemoryCommitDto[];
}

/** `GET /api/agents/:handle/memory/commits/:sha`: what one commit changed, as a unified diff. */
export interface AgentMemoryCommitResponse {
  readonly commit: MemoryCommitDto;
  readonly diff: string;
  /** True when `diff` holds only the first `MEMORY_DIFF_BYTES_SHOWN` bytes. */
  readonly truncated: boolean;
}
