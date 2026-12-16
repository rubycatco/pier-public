/**
 * Each agent's memory as a git repository, served over git's own HTTP protocol
 * at `/git/memory/<handle>.git` (docs/DESIGN.md §4.4).
 *
 * The repositories are bare, on this machine's disk, one directory per agent
 * id. `git http-backend`, the program git ships for this, does the protocol;
 * this file decides who may reach which repository and passes the bytes
 * through. The branch `main` is the one truth of what an agent's memory is:
 * shared deployments persist the whole repository as a Git bundle.
 *
 * Only `info/refs`, `git-upload-pack` and `git-receive-pack` are routed; no file is ever served by path. The
 * caller gives a Pier API token as the git password, with any user name. Allowed are the agent itself, the
 * workspace's owner, and the runner token of the agent's default machine; any other runner gets 403. A later
 * phase may archive object packs to S3 or R2; a FUSE mount such as `s3fs` is never used.
 */

import { execFile, spawn } from "node:child_process";
import { mkdir, stat } from "node:fs/promises";
import { join } from "node:path";
import { Readable } from "node:stream";

import { and, eq } from "drizzle-orm";
import type { Hono } from "hono";

import { canAccessMemory } from "../auth/permissions.ts";
import { hashToken } from "../auth/tokens.ts";
import type { DbPool } from "../db/client.ts";
import { actors, runners } from "../db/schema.ts";
import { GIT_ENV, type MemoryRoot } from "./sharedMemory.ts";
import { callerKind, noteCaller } from "../slowOperations.ts";
import { actorNamed } from "../actors/handles.ts";

export interface MemoryRepositoriesOptions {
  readonly db: DbPool;
  /** Local repository directory or a per-request shared checkout. */
  readonly root: MemoryRoot;
}

/** What git's smart HTTP protocol asks for, and nothing else: no file of a repository is served by path. */
const ROUTE = /^\/git\/memory\/([^/]+)\.git\/(info\/refs|git-upload-pack|git-receive-pack)$/;
const METHOD_OF: Readonly<Record<string, string>> = {
  "info/refs": "GET",
  "git-upload-pack": "POST",
  "git-receive-pack": "POST",
};
const MAX_HEAD_BYTES = 64 * 1024;

const plain = (status: number, text: string, headers: Record<string, string> = {}): Response =>
  new Response(`${text}\n`, { status, headers: { "content-type": "text/plain; charset=utf-8", ...headers } });

/** The token of a request: sent as a bearer token, or as the password git asks its user for. */
function tokenOf(authorization: string | undefined): string | undefined {
  const [, scheme, value] = /^(Bearer|Basic) +(\S+)$/i.exec(authorization ?? "") ?? [];
  if (scheme === undefined || value === undefined) return undefined;
  if (scheme.toLowerCase() === "bearer") return value;
  const decoded = Buffer.from(value, "base64").toString("utf8");
  const colon = decoded.indexOf(":");
  return colon === -1 || colon === decoded.length - 1 ? undefined : decoded.slice(colon + 1);
}

type Access =
  /** `as` names who it is, for git's own log of the push. */
  | { readonly allowed: true; readonly agentId: string; readonly as: string }
  | { readonly allowed: false; readonly status: 401 | 403 | 404; readonly reason: string };

/**
 * Who may read and write an agent's memory: the daemon of the machine the agent
 * runs on, the agent itself, and the people who run the workspace. It may hold
 * what the agent took from private conversations, so nobody else.
 */
async function accessTo(db: DbPool, authorization: string | undefined, handle: string): Promise<Access> {
  const token = tokenOf(authorization);
  const hash = token === undefined ? undefined : hashToken(token);
  const [runner] = hash === undefined ? [] : await db.select({ id: runners.id, name: runners.name }).from(runners).where(eq(runners.tokenHash, hash));
  const [caller] =
    hash === undefined || runner !== undefined
      ? []
      : await db.select({ id: actors.id, kind: actors.kind, role: actors.role, handle: actors.handle }).from(actors).where(eq(actors.authHash, hash));
  if (runner !== undefined) noteCaller("runner");
  else if (caller !== undefined) noteCaller(callerKind(caller.kind));
  if (runner === undefined && caller === undefined) {
    return { allowed: false, status: 401, reason: "Give a Pier API token as the password. The user name can be anything." };
  }

  const [agent] = await db
    .select({ id: actors.id, defaultRunnerId: actors.defaultRunnerId })
    .from(actors)
    .where(and(actorNamed(handle), eq(actors.kind, "agent")));
  if (agent === undefined) return { allowed: false, status: 404, reason: `There is no agent @${handle}.` };

  if (runner !== undefined) {
    return runner.id === agent.defaultRunnerId
      ? { allowed: true, agentId: agent.id, as: `runner ${runner.name}` }
      : { allowed: false, status: 403, reason: `@${handle} does not run on this machine.` };
  }
  return caller !== undefined && canAccessMemory(caller, agent.id)
    ? { allowed: true, agentId: agent.id, as: `@${caller.handle}` }
    : { allowed: false, status: 403, reason: `The memory of @${handle} is for the agent itself and for the workspace's owner.` };
}

function git(args: readonly string[]): Promise<void> {
  return new Promise((resolve, reject) => {
    execFile("git", [...args], { env: GIT_ENV }, (error, _stdout, stderr) => {
      if (error === null) resolve();
      else reject(new Error(`git ${args[0]} failed: ${stderr.trim() || error.message}`));
    });
  });
}

/**
 * Reads what a CGI program prints before its body: `Name: value` lines up to an
 * empty one. Whatever was read past them is put back for whoever reads the body.
 */
function readHead(output: Readable): Promise<string> {
  return new Promise((resolve, reject) => {
    let seen = Buffer.alloc(0);
    const done = (): void => {
      output.off("readable", onReadable);
      output.off("end", onEnd);
      output.off("error", reject);
    };
    const onEnd = (): void => {
      done();
      reject(new Error("git http-backend ended before it answered"));
    };
    const onReadable = (): void => {
      for (let chunk = output.read() as Buffer | null; chunk !== null; chunk = output.read() as Buffer | null) {
        seen = Buffer.concat([seen, chunk]);
        const end = seen.indexOf("\r\n\r\n");
        if (end !== -1) {
          done();
          const rest = seen.subarray(end + 4);
          if (rest.length > 0) output.unshift(rest);
          resolve(seen.subarray(0, end).toString("latin1"));
          return;
        }
        if (seen.length > MAX_HEAD_BYTES) {
          done();
          reject(new Error("git http-backend sent no end of its headers"));
          return;
        }
      }
    };
    output.on("readable", onReadable);
    output.once("end", onEnd);
    output.once("error", reject);
  });
}

/** Adds the routes under `/git/`. Register before anything that answers every path. */
export function serveMemoryRepositories<E extends object>(app: Hono<E>, { db, root }: MemoryRepositoriesOptions): void {
  /** Repositories made or found since the server started, by agent id. */
  const ready = new Map<string, Promise<void>>();
  const ensureRepository = (localRoot: string, agentId: string): Promise<void> => {
    const known = ready.get(agentId);
    if (known !== undefined) return known;
    const directory = join(localRoot, `${agentId}.git`);
    const made = (async () => {
      const there = await stat(join(directory, "HEAD")).then(
        () => true,
        () => false,
      );
      if (there) return;
      await mkdir(localRoot, { recursive: true, mode: 0o700 });
      await git(["init", "--quiet", "--bare", "--initial-branch=main", directory]);
      // The history of a memory only grows: what was once recorded stays readable.
      await git(["--git-dir", directory, "config", "receive.denyNonFastForwards", "true"]);
      await git(["--git-dir", directory, "config", "receive.denyDeletes", "true"]);
    })();
    ready.set(agentId, made);
    made.catch(() => ready.delete(agentId));
    return made;
  };

  app.all("/git/*", async (c) => {
    const [, handle, service] = ROUTE.exec(c.req.path) ?? [];
    if (handle === undefined || service === undefined || METHOD_OF[service] !== c.req.method) {
      return plain(404, `No route for ${c.req.method} ${c.req.path}.`);
    }
    const access = await accessTo(db, c.req.header("authorization"), handle);
    if (!access.allowed) {
      // git asks its user for a password only when told which kind.
      return plain(access.status, access.reason, access.status === 401 ? { "www-authenticate": 'Basic realm="Pier"' } : {});
    }
    if (typeof root === "string") await ensureRepository(root, access.agentId);
    const { searchParams } = new URL(c.req.url);
    const copy = typeof root === "string" ? undefined : await root(db, access.agentId);
    const contentLength = c.req.header("content-length");
    const child = spawn("git", ["http-backend"], {
      stdio: ["pipe", "pipe", "pipe"],
      env: {
        ...GIT_ENV,
        GIT_PROJECT_ROOT: typeof root === "string" ? root : copy?.root,
        GIT_HTTP_EXPORT_ALL: "1",
        PATH_INFO: `/${access.agentId}.git/${service}`,
        REQUEST_METHOD: c.req.method,
        QUERY_STRING: searchParams.toString(),
        CONTENT_TYPE: c.req.header("content-type") ?? "",
        // Without it git reads to the end of what it is sent, as a chunked request needs.
        ...(contentLength === undefined ? {} : { CONTENT_LENGTH: contentLength }),
        ...(c.req.header("content-encoding") === undefined ? {} : { HTTP_CONTENT_ENCODING: c.req.header("content-encoding") }),
        ...(c.req.header("git-protocol") === undefined ? {} : { GIT_PROTOCOL: c.req.header("git-protocol") }),
        // Who it is, for git's record of a push. git takes pushes over HTTP only from someone who has a name.
        REMOTE_USER: access.as,
        REMOTE_ADDR: "127.0.0.1",
      },
    });
    const finished = new Promise<boolean>((resolve) => {
      child.on("error", () => resolve(false));
      child.on("close", (code) => resolve(code === 0));
    });
    const publishing = copy !== undefined && service === "git-receive-pack";
    const clean = async () => {
      await finished;
      await copy?.dispose().catch(() => console.warn("Could not remove a temporary memory repository."));
    };
    if (!publishing) void clean();
    let complaints = "";
    child.stderr.on("data", (chunk: Buffer) => (complaints += chunk.toString("utf8")));
    child.on("close", (code) => {
      if (code !== 0) console.error(`git http-backend for @${handle} ended with ${code}: ${complaints.trim()}`);
    });
    // The program may stop reading before the request ends; that is its answer, not a failure here.
    child.stdin.on("error", () => undefined);
    c.req.raw.signal.addEventListener("abort", () => child.kill(), { once: true });
    const { body } = c.req.raw;
    if (body === null) child.stdin.end();
    else Readable.fromWeb(body as Parameters<typeof Readable.fromWeb>[0]).on("error", () => child.kill()).pipe(child.stdin);

    let head: string;
    try {
      head = await readHead(child.stdout);
    } catch (error) {
      child.kill();
      if (publishing) void clean();
      console.error(`Serving the memory of @${handle} failed:`, error);
      return plain(500, "The server could not run git for this request.");
    }
    const headers = new Headers();
    let status = 200;
    for (const line of head.split("\r\n")) {
      const colon = line.indexOf(":");
      if (colon < 1) continue;
      const [name, value] = [line.slice(0, colon).trim(), line.slice(colon + 1).trim()];
      if (name.toLowerCase() === "status") status = Number.parseInt(value, 10) || 500;
      else headers.append(name, value);
    }
    if (publishing) {
      try {
        // Git's report-status must not reach the client before COMMIT.
        const bytes = await new Response(Readable.toWeb(child.stdout) as ReadableStream).arrayBuffer();
        if (!await finished) return plain(500, "Git did not finish the push.");
        if (status === 200 && !await copy.publish()) return plain(409, "Memory changed during the push. Fetch and retry.");
        return new Response(bytes, { status, headers });
      } finally {
        await clean();
      }
    }
    return new Response(Readable.toWeb(child.stdout) as ReadableStream, { status, headers });
  });
}
