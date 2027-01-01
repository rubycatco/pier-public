/**
 * Which versions of Pier each runtime session has been told, kept on this machine under the session's id like
 * what it has seen of its channel's guide (`guide/sessionGuides.ts`), so that a later Run that continues the
 * session is told only what changed since.
 *
 * A session told nothing yet, or one from before this was kept, is told the versions. One told other versions is
 * told what they are now and were then, and, when the server's changed, what changed for agents meanwhile, from
 * the deployment that session was told of: two sessions told of different deployments each see all of their own
 * difference. One told these versions is told nothing.
 *
 * Nothing is told, and nothing recorded, while the server's version or its changelog is still to come or cannot be
 * had, nor while it is still to come whether this daemon is from an earlier deployment: the input goes in at once,
 * and a later input is told. What the session was told is recorded only once a turn has it (`markSeen`).
 */

import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";

import type { Answer, PierVersions, ServerRelease } from "./pierVersions.ts";
import { releaseBlock, releaseUpdateBlock, RELEASE_TOKEN_LIMIT, type Versions } from "./releaseBlocks.ts";

/** What a session was told. */
export interface Told extends Versions {
  /**
   * The last of the server's deployments the session was told changes up to. It stays when the server names no
   * commit, as one that says only its version does.
   */
  readonly through?: string | undefined;
}

/** What to put above input for a session, and what the session has been told once a turn has it. */
export interface ReleaseBlock {
  readonly text: string;
  /** Undefined: nothing is to be recorded, and what the session was told before stays. */
  readonly tells?: Told | undefined;
}

export interface SessionReleases {
  /** `fresh`: the session has been given nothing yet. `runId`: the Run that asks, as which the server is asked. */
  blockFor(sessionId: string, options: { readonly fresh?: boolean; readonly runId: string }): Promise<ReleaseBlock>;
  /**
   * The session was given input that came with this block. `seenAs` is the id under which what the session was
   * told is kept so far; a runtime may give a session it continues a new id.
   */
  markSeen(seenAs: string, sessionId: string, block: ReleaseBlock): void;
  /** Resolves once what was marked so far is on disk, or failed to get there. */
  settled(): Promise<void>;
}

const fileName = (sessionId: string): string => `${createHash("sha256").update(sessionId).digest("hex").slice(0, 40)}.json`;

const sameServer = (a: ServerRelease | undefined, b: ServerRelease | undefined): boolean => a?.commit === b?.commit && a?.version === b?.version;
const same = (a: Told, b: Told): boolean =>
  sameServer(a.server, b.server) && a.through === b.through && a.daemon.version === b.daemon.version && a.daemon.sha === b.daemon.sha;

const text = (value: unknown): string | undefined => (typeof value === "string" ? value : undefined);

function toldOf(said: unknown): Told | null {
  if (typeof said !== "object" || said === null) return null;
  const { server, daemon, through } = said as Record<string, Record<string, unknown> | undefined>;
  const version = text(daemon?.version);
  if (version === undefined) return null;
  const serverVersion = text(server?.version);
  return {
    daemon: { version, sha: text(daemon?.sha) },
    ...(serverVersion === undefined ? {} : { server: { version: serverVersion, commit: text(server?.commit) } }),
    through: text(through),
  };
}

export function sessionReleases(directory: string, versions: PierVersions, tokenLimit: number = RELEASE_TOKEN_LIMIT): SessionReleases {
  /** What is known of each session, null for nothing told; read from disk the first time it is asked for. */
  const known = new Map<string, Told | null>();
  let writes: Promise<void> = Promise.resolve();

  const load = async (sessionId: string): Promise<Told | null> => {
    const cached = known.get(sessionId);
    if (cached !== undefined) return cached;
    const told = await readFile(join(directory, fileName(sessionId)), "utf8")
      .then((stored) => toldOf(JSON.parse(stored)))
      .catch(() => null);
    if (!known.has(sessionId)) known.set(sessionId, told);
    return known.get(sessionId) ?? null;
  };

  const store = (sessionId: string, told: Told): void => {
    known.set(sessionId, told);
    const path = join(directory, fileName(sessionId));
    writes = writes
      .then(async () => {
        await mkdir(directory, { recursive: true, mode: 0o700 });
        await writeFile(path, JSON.stringify(told), { mode: 0o600 });
      })
      .catch((error: unknown) => {
        // Not kept on disk, the next Run that continues the session is told the versions again: no harm done.
        console.error("Recording which versions of Pier a session was told failed.", error);
      });
  };

  /** Whether the server has changes for agents that this daemon's build lacks; false when that cannot be told. */
  const behind = (runId: string, commit: string | undefined): Answer<boolean> => {
    const { sha } = versions.daemon;
    if (commit === undefined || sha === undefined || sha === commit) return { state: "known", value: false };
    const changes = versions.changes(runId, sha, commit);
    if (changes.state === "pending") return changes;
    // Not one of the server's deployments, or the server could not say: whether it is older or newer cannot be told.
    return { state: "known", value: changes.state === "known" && changes.value.continuous && changes.value.entries.length > 0 };
  };

  return {
    async blockFor(sessionId, { fresh = false, runId }) {
      const answer = versions.server();
      if (answer.state !== "known") return { text: "" };
      const server = answer.value;
      await writes;
      const seen = fresh ? null : await load(sessionId);
      // A server that names no release leaves what the session knew of the server's as it was; one that names no
      // commit leaves where its changes were told up to.
      const current: Told = { server: server ?? seen?.server, daemon: versions.daemon, through: server?.commit ?? seen?.through };
      if (seen !== null && same(seen, current)) return { text: "" };

      const since = seen?.through;
      const through = current.through;
      const changed = since !== undefined && through !== undefined && since !== through;
      // Both asked at once, and neither waited for.
      const lacking = behind(runId, server?.commit);
      const changelog = changed ? versions.changes(runId, since, through) : undefined;
      if (lacking.state !== "known" || (changelog !== undefined && changelog.state !== "known")) return { text: "" };
      if (seen === null) return { text: releaseBlock(current, lacking.value), tells: current };
      if (changelog === undefined) return { text: releaseUpdateBlock(seen, current, undefined, lacking.value, tokenLimit), tells: current };
      return { text: releaseUpdateBlock(seen, current, { since: since as string, changelog: changelog.value }, lacking.value, tokenLimit), tells: current };
    },

    markSeen(seenAs, sessionId, { tells }) {
      if (tells !== undefined) return store(sessionId, tells);
      // Nothing told: what the session was told stays as it was, under the id it has now.
      if (seenAs === sessionId) return;
      const earlier = load(seenAs);
      writes = writes.then(async () => {
        const told = await earlier;
        if (told !== null && !known.has(sessionId)) store(sessionId, told);
      });
    },

    async settled() {
      for (let last; last !== writes; ) {
        last = writes;
        await last;
      }
    },
  };
}

/** What a Run's session asks of `SessionReleases`: as that Run. */
export interface RunReleases {
  blockFor(sessionId: string, options?: { readonly fresh?: boolean }): Promise<ReleaseBlock>;
  markSeen(seenAs: string, sessionId: string, block: ReleaseBlock): void;
}

export const releasesForRun = (releases: SessionReleases, runId: string): RunReleases => ({
  blockFor: (sessionId, options) => releases.blockFor(sessionId, { ...options, runId }),
  markSeen: (seenAs, sessionId, block) => releases.markSeen(seenAs, sessionId, block),
});
