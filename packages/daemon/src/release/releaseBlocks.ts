/**
 * The blocks that tell a session which versions of Pier it works with, in its input rather than its system
 * prompt, which must stay the same byte for byte (docs/SESSION_MEMORY_CACHE.md):
 *
 * `<pier-version>`: once per session, the server's version and this daemon's, whose CLI the session calls.
 *
 * `<pier-version-update>`: when either changed since the session was last told, what they are now and were then,
 * and, when the server changed, what changed for agents meanwhile as the server's changelog says: each note quoted
 * as its pull request's author wrote it.
 *
 * Both state facts and ask for nothing. Their whole text keeps to one allowance in estimated tokens; past it the
 * changes left out are counted, and a command that reads them all through the Run's proxy is given.
 */

import { escapePierTags, estimateTokens, RUN_AUTHORIZATION_FILE, type ChangelogResponse } from "@pier/shared/protocol";

import type { DaemonRelease, ServerRelease } from "./pierVersions.ts";

/** How much a session is shown of what changed: half of what it is shown of a channel's guide. */
export const RELEASE_TOKEN_LIMIT = 2_000;

/** The versions as a session was told them: the server's is absent when it was not known. */
export interface Versions {
  readonly server?: ServerRelease | undefined;
  readonly daemon: DaemonRelease;
}

const short = (sha: string): string => sha.slice(0, 7);

function serverPart(server: ServerRelease | undefined): string {
  if (server === undefined) return "server version unknown";
  if (server.commit === undefined) return `server ${server.version}`;
  // A build from no tag is named after its commit already.
  if (server.version === `0.0.0-${server.commit}`) return `server 0.0.0-${short(server.commit)}`;
  return `server ${server.version} (${short(server.commit)})`;
}

function daemonPart(daemon: DaemonRelease): string {
  // A package's version carries its commit as build metadata; a checkout's does not.
  const named = daemon.sha === undefined || daemon.version.includes(daemon.sha.slice(0, 12)) ? daemon.version : `${daemon.version} (${short(daemon.sha)})`;
  return `daemon and CLI ${named}`;
}

const line = ({ server, daemon }: Versions): string => escapePierTags(`Pier ${serverPart(server)} · ${daemonPart(daemon)}`);

/** Reads the changelog through the Run's proxy, as the Run: curl reads the key from its file, so that no argument holds it. */
const changelogCommand = (since: string): string =>
  `curl -s -H "@$PIER_STATE_DIR/${RUN_AUTHORIZATION_FILE}" "$PIER_PROXY_URL/api/changelog?since=${since}&audience=agent"`;

/**
 * `behind`: this daemon was built from one of the server's earlier deployments, and the server has changes for
 * agents since. Said only when that is known; a daemon built from any other commit may be newer or older.
 */
const behindLine = (behind: boolean): string[] =>
  behind ? ["This daemon and its CLI were built from an earlier deployment of the server: commands among its changes since then may not work here yet."] : [];

/** The `<pier-version>` block for a session that has been told nothing yet. */
export function releaseBlock(current: Versions, behind = false): string {
  return ["<pier-version>", line(current), ...behindLine(behind), "</pier-version>"].join("\n");
}

/**
 * One change: its pull request's number, then the note as its author wrote it, quoted line by line like the
 * messages of a delivery, so that it never reads as Pier's own words.
 */
const entryText = (entry: ChangelogResponse["entries"][number]): string =>
  [`[#${entry.pr}]`, ...escapePierTags(entry.text.trim()).split(/\r?\n/).map((part) => `  │ ${part}`)].join("\n");

/**
 * The `<pier-version-update>` block for a session told `seen` and working with `current` now. `changes` is the
 * server's changelog after the deployment `since`, which the session was told of last; absent when the server's
 * deployment did not change, or the session was told of none.
 */
export function releaseUpdateBlock(
  seen: Versions,
  current: Versions,
  changes?: { readonly since: string; readonly changelog: ChangelogResponse },
  behind = false,
  tokenLimit: number = RELEASE_TOKEN_LIMIT,
): string {
  const head = [line(current), `Before: ${line(seen)}`];
  const tail = behindLine(behind);
  if (changes === undefined) return ["<pier-version-update>", ...head, ...tail, "</pier-version-update>"].join("\n");
  const { since } = changes;

  const { continuous, entries } = changes.changelog;
  if (continuous) {
    head.push(entries.length === 0 ? "No changes for agents since then." : "Changes for agents since then, newest first, as their pull requests describe them:");
  } else {
    // After a rollback, or from a deployment the server has no record of: what is missing cannot be had.
    head.push(
      entries.length === 0
        ? "Pier cannot tell what changed since then, and has no recent records of changes for agents."
        : "Pier cannot tell what changed since then. Its most recent records of changes for agents, newest first, as their pull requests describe them:",
    );
  }

  const more = (count: number): string => `[and ${count} more: ${changelogCommand(since)}]`;
  const reserve = estimateTokens(more(entries.length)) + 1;
  const opening = (complete: boolean): string => `<pier-version-update continuous="${continuous}" complete="${complete}">`;
  let spent = estimateTokens([opening(false), ...head, ...tail, "</pier-version-update>"].join("\n"));
  const list: string[] = [];
  for (const [index, entry] of entries.entries()) {
    const text = entryText(entry);
    const cost = estimateTokens(text) + 1;
    // Room is kept for counting what is left out, unless nothing would be.
    if (spent + cost + (index < entries.length - 1 ? reserve : 0) > tokenLimit) break;
    list.push(text);
    spent += cost;
  }
  const left = entries.length - list.length;
  if (left > 0) list.push(more(left));
  return [opening(left === 0), ...head, ...list, ...tail, "</pier-version-update>"].join("\n");
}
