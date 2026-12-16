/**
 * An agent's memory read for the web page (`protocol/memory.ts`): the files of
 * the branch `main` of its repository, the commits that made them, and what
 * each commit changed. Read only, with git's own command line, from the bare
 * repository `memoryRepositories.ts` keeps for the agent.
 *
 * Who may read it is who may clone it: the agent itself, and the workspace's
 * owner. Every read is checked, the list of files included. Memory may hold summaries the agent wrote from
 * private channels or DMs; the page does not yet show a notice saying so.
 */

import { execFile, spawn } from "node:child_process";
import { stat } from "node:fs/promises";
import { join } from "node:path";

import { and, eq } from "drizzle-orm";

import {
  HANDLE_PATTERN,
  MEMORY_COMMITS_LISTED,
  MEMORY_DIFF_BYTES_SHOWN,
  MEMORY_FILE_BYTES_SHOWN,
  MEMORY_REV_PATTERN,
  type AgentMemoryCommitResponse,
  type AgentMemoryFileResponse,
  type AgentMemoryLogResponse,
  type AgentMemoryResponse,
  type MemoryCommitDto,
} from "@pier/shared/protocol";

import { canAccessMemory } from "../auth/permissions.ts";
import type { Actor } from "../auth/tokens.ts";
import type { DbPool } from "../db/client.ts";
import { actors } from "../db/schema.ts";
import { AgentNotFoundError, ForbiddenError, InvalidRequestError, MemoryNotFoundError } from "../errors.ts";
import { GIT_ENV, type MemoryRoot } from "./sharedMemory.ts";
import { actorNamed } from "../actors/handles.ts";

const MAIN = "refs/heads/main";
/** Bytes git may print for a read that is not cut: a list of files or of commits. */
const MAX_OUTPUT_BYTES = 8 * 1024 * 1024;
/** Where git looks for a NUL to call a file binary. */
const BINARY_SNIFF_BYTES = 8_000;

class GitFailed extends Error {
  /** What git itself wrote, empty when it wrote nothing. */
  readonly stderr: string;

  constructor(args: readonly string[], stderr: string, fallback: string) {
    super(`git ${args.join(" ")} failed: ${stderr.trim() || fallback}`);
    this.stderr = stderr;
  }
}

interface Repository extends AsyncDisposable {
  readonly handle: string;
  /** The bare repository; undefined while there is none on disk. */
  readonly directory: string | undefined;
}

function git(directory: string, args: readonly string[]): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    execFile(
      "git",
      ["--git-dir", directory, "-c", "core.quotePath=false", ...args],
      { env: GIT_ENV, encoding: "buffer", maxBuffer: MAX_OUTPUT_BYTES },
      (error, stdout, stderr) => {
        if (error === null) resolve(stdout);
        else reject(new GitFailed(args, stderr.toString("utf8"), error.message));
      },
    );
  });
}

/**
 * The first `limit` bytes git prints, and whether it printed more: git is stopped
 * once it has, so a large file or diff is never held whole.
 */
function gitPrefix(directory: string, args: readonly string[], limit: number): Promise<{ readonly bytes: Buffer; readonly truncated: boolean }> {
  return new Promise((resolve, reject) => {
    const child = spawn("git", ["--git-dir", directory, "-c", "core.quotePath=false", ...args], { env: GIT_ENV, stdio: ["ignore", "pipe", "pipe"] });
    const chunks: Buffer[] = [];
    let length = 0;
    let truncated = false;
    let stderr = "";
    child.stderr.on("data", (chunk: Buffer) => (stderr += chunk.toString("utf8")));
    child.stdout.on("data", (chunk: Buffer) => {
      if (truncated) return;
      chunks.push(chunk);
      length += chunk.length;
      if (length > limit) {
        truncated = true;
        child.kill();
      }
    });
    child.on("error", reject);
    child.on("close", (code) => {
      if (truncated) resolve({ bytes: Buffer.concat(chunks).subarray(0, limit + 1), truncated: true });
      else if (code === 0) resolve({ bytes: Buffer.concat(chunks), truncated: false });
      else reject(new GitFailed(args, stderr, `exit code ${code}`));
    });
  });
}

/** Finds the agent, checks the caller may read its memory, and where its repository is: on disk by the agent's id, not its handle. */
async function repositoryOf(db: DbPool, actor: Actor, handle: string, root: MemoryRoot | undefined): Promise<Repository> {
  const wanted = handle.toLowerCase();
  if (!HANDLE_PATTERN.test(wanted)) throw new AgentNotFoundError(handle);
  const [agent] = await db
    .select({ id: actors.id, handle: actors.handle })
    .from(actors)
    .where(and(actorNamed(wanted), eq(actors.kind, "agent")));
  if (agent === undefined) throw new AgentNotFoundError(handle);
  if (!canAccessMemory(actor, agent.id)) {
    throw new ForbiddenError(`The memory of @${agent.handle} is for the agent itself and for the workspace's owner.`);
  }
  if (typeof root === "function") {
    const copy = await root(db, agent.id);
    return { handle: agent.handle, directory: copy.directory, [Symbol.asyncDispose]: copy.dispose };
  }
  const local = { handle: agent.handle, [Symbol.asyncDispose]: async () => {} };
  if (root === undefined) return { ...local, directory: undefined };
  const directory = join(root, `${agent.id}.git`);
  const there = await stat(join(directory, "HEAD")).then(
    () => true,
    () => false,
  );
  return { ...local, directory: there ? directory : undefined };
}

/** The commit `main` is at; undefined while nothing was pushed. */
async function mainOf(directory: string | undefined): Promise<string | undefined> {
  if (directory === undefined) return undefined;
  try {
    return (await git(directory, ["rev-parse", "--verify", "--quiet", `${MAIN}^{commit}`])).toString("utf8").trim() || undefined;
  } catch (error) {
    // `--quiet` makes a missing branch fail without a word.
    if (error instanceof GitFailed && error.stderr.trim() === "") return undefined;
    throw error;
  }
}

/**
 * The commit a read is about: `rev` when it is one `main` holds, `main` itself
 * when none is given. An object of another ref, or one nobody can reach, is
 * not shown, even by its hash.
 */
async function commitOf(repository: Repository, rev: string | undefined): Promise<string> {
  const notFound = new MemoryNotFoundError(`@${repository.handle}'s memory has no commit ${rev ?? "yet"}.`);
  const head = await mainOf(repository.directory);
  if (head === undefined || repository.directory === undefined) throw notFound;
  if (rev === undefined || rev === head) return head;
  if (!MEMORY_REV_PATTERN.test(rev)) throw new InvalidRequestError("Name a commit by its full hash, in lowercase hex.");
  try {
    await git(repository.directory, ["merge-base", "--is-ancestor", rev, head]);
    return rev;
  } catch (error) {
    if (error instanceof GitFailed) throw notFound;
    throw error;
  }
}

/** A path inside the repository, as git names it: relative, with no step out of it or into `.git`. */
function checkedPath(path: string | undefined): string {
  if (path === undefined || path === "") throw new InvalidRequestError("Name a file with `path`.");
  const parts = path.split("/");
  if (
    path.length > 1_024 ||
    /[\0\\]/.test(path) ||
    parts.some((part) => part === "" || part === "." || part === ".." || part.toLowerCase() === ".git")
  ) {
    throw new InvalidRequestError(`${JSON.stringify(path)} is not a path of a file in the memory.`);
  }
  return path;
}

const FIELD = "\x1f";
const RECORD = "\x1e";
const COMMIT_FORMAT = `--format=%H${FIELD}%an${FIELD}%aI${FIELD}%B${RECORD}`;

function commitsIn(output: Buffer): MemoryCommitDto[] {
  return output
    .toString("utf8")
    .split(RECORD)
    .map((record) => record.replace(/^\n/, ""))
    .filter((record) => record !== "")
    .map((record) => {
      const [sha = "", author = "", at = "", message = ""] = record.split(FIELD);
      return { sha, author, at: new Date(at).toISOString(), message: message.trim() };
    });
}

async function commitInfo(directory: string, sha: string): Promise<MemoryCommitDto> {
  const [commit] = commitsIn(await git(directory, ["log", "-1", "--no-walk", COMMIT_FORMAT, sha]));
  if (commit === undefined) throw new Error(`git log printed nothing for ${sha}`);
  return commit;
}

/** Text cut to at most `limit` bytes, at a character's start. */
function textWithin(bytes: Buffer, limit: number): string {
  if (bytes.length <= limit) return bytes.toString("utf8");
  let end = limit;
  // Not in the middle of a UTF-8 sequence: continuation bytes are 10xxxxxx.
  while (end > 0 && ((bytes[end] ?? 0) & 0xc0) === 0x80) end -= 1;
  return bytes.subarray(0, end).toString("utf8");
}

export async function getAgentMemory(db: DbPool, actor: Actor, handle: string, root: MemoryRoot | undefined): Promise<AgentMemoryResponse> {
  await using repository = await repositoryOf(db, actor, handle, root);
  const head = await mainOf(repository.directory);
  if (head === undefined || repository.directory === undefined) return { rev: null, commit: null, files: [] };
  const [commit, tree] = await Promise.all([
    commitInfo(repository.directory, head),
    git(repository.directory, ["ls-tree", "-r", "-l", "-z", head]),
  ]);
  const files = tree
    .toString("utf8")
    .split("\0")
    .filter((entry) => entry !== "")
    .flatMap((entry) => {
      // `<mode> <type> <object> <size>\t<path>`
      const tab = entry.indexOf("\t");
      const [, type, , size] = entry.slice(0, tab).split(/ +/);
      return type === "blob" ? [{ path: entry.slice(tab + 1), bytes: Number(size) }] : [];
    })
    .toSorted((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  return { rev: head, commit, files };
}

export async function getAgentMemoryFile(
  db: DbPool,
  actor: Actor,
  handle: string,
  root: MemoryRoot | undefined,
  query: { readonly path?: string | undefined; readonly rev?: string | undefined },
): Promise<AgentMemoryFileResponse> {
  const path = checkedPath(query.path);
  await using repository = await repositoryOf(db, actor, handle, root);
  const rev = await commitOf(repository, query.rev);
  const directory = repository.directory as string;
  const notFound = new MemoryNotFoundError(`@${repository.handle}'s memory has no file ${path} at ${rev.slice(0, 12)}.`);
  let type: string;
  try {
    type = (await git(directory, ["cat-file", "-t", `${rev}:${path}`])).toString("utf8").trim();
  } catch (error) {
    if (error instanceof GitFailed) throw notFound;
    throw error;
  }
  if (type !== "blob") throw notFound;
  const [size, shown] = await Promise.all([
    git(directory, ["cat-file", "-s", `${rev}:${path}`]).then((output) => Number(output.toString("utf8").trim())),
    gitPrefix(directory, ["cat-file", "blob", `${rev}:${path}`], MEMORY_FILE_BYTES_SHOWN),
  ]);
  if (shown.bytes.subarray(0, BINARY_SNIFF_BYTES).includes(0)) return { rev, path, bytes: size, content: null, truncated: false };
  return { rev, path, bytes: size, content: textWithin(shown.bytes, MEMORY_FILE_BYTES_SHOWN), truncated: shown.truncated };
}

export async function getAgentMemoryLog(
  db: DbPool,
  actor: Actor,
  handle: string,
  root: MemoryRoot | undefined,
  query: { readonly path?: string | undefined; readonly rev?: string | undefined },
): Promise<AgentMemoryLogResponse> {
  const path = query.path === undefined ? undefined : checkedPath(query.path);
  await using repository = await repositoryOf(db, actor, handle, root);
  if (query.rev === undefined && (await mainOf(repository.directory)) === undefined) return { commits: [] };
  const rev = await commitOf(repository, query.rev);
  const output = await git(repository.directory as string, [
    "log",
    `--max-count=${MEMORY_COMMITS_LISTED}`,
    COMMIT_FORMAT,
    rev,
    "--",
    ...(path === undefined ? [] : [path]),
  ]);
  return { commits: commitsIn(output) };
}

export async function getAgentMemoryCommit(
  db: DbPool,
  actor: Actor,
  handle: string,
  root: MemoryRoot | undefined,
  sha: string,
): Promise<AgentMemoryCommitResponse> {
  if (!MEMORY_REV_PATTERN.test(sha)) throw new InvalidRequestError("Name a commit by its full hash, in lowercase hex.");
  await using repository = await repositoryOf(db, actor, handle, root);
  const rev = await commitOf(repository, sha);
  const directory = repository.directory as string;
  const [commit, patch] = await Promise.all([
    commitInfo(directory, rev),
    gitPrefix(directory, ["show", "--format=", "--patch", "--no-color", "--no-ext-diff", "--no-textconv", rev], MEMORY_DIFF_BYTES_SHOWN),
  ]);
  return { commit, diff: textWithin(patch.bytes, MEMORY_DIFF_BYTES_SHOWN).replace(/^\n+/, ""), truncated: patch.truncated };
}
