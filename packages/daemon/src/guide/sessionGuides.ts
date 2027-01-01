/**
 * Which version of its channel's guide each runtime session has been shown, kept on this machine under the
 * session's id like what it has seen of its agent's memory, so that a later Run that continues the session
 * goes on from there.
 *
 * A session is shown the guide whole when it has seen none, or another Doc; what changed when it has seen an
 * earlier version; nothing when it has seen this one. Where there is no guide it can see, it is shown nothing,
 * and what it had seen is forgotten: a guide bound again later is shown whole.
 *
 * The text of the version seen is kept, to measure changes against. The session's own transcript holds it as well.
 */

import { createHash } from "node:crypto";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";

import type { ChannelGuideSnapshot } from "@pier/shared/protocol";

import { channelGuideBlock, channelGuideUpdateBlock, GUIDE_TOKEN_LIMIT } from "./guideBlocks.ts";

/**
 * What a delivery says of the guide: the guide as it stands, null for none the agent can see, undefined when it
 * says nothing (a notice, a turn Pier starts itself, a server older than guides).
 */
export type GuideState = ChannelGuideSnapshot | null | undefined;

export interface SessionGuides {
  /** The block to put above input for the session, or an empty string. `fresh`: the session has been given nothing yet. */
  blockFor(sessionId: string, guide: GuideState, options?: { readonly fresh?: boolean }): Promise<string>;
  /**
   * The session was given input that came with the guide in that state. `seenAs` is the id under which what the
   * session saw is kept so far; a runtime may give a session it continues a new id.
   */
  markSeen(seenAs: string, sessionId: string, guide: GuideState): void;
  /** Resolves once what was marked so far is on disk, or failed to get there. */
  settled(): Promise<void>;
}

interface Seen {
  readonly doc_id: string;
  readonly version: number;
  readonly content: string;
}

const fileName = (sessionId: string): string => `${createHash("sha256").update(sessionId).digest("hex").slice(0, 40)}.json`;

export function sessionGuides(directory: string, tokenLimit: number = GUIDE_TOKEN_LIMIT): SessionGuides {
  /** What is known of each session, null for nothing seen; read from disk the first time it is asked for. */
  const known = new Map<string, Seen | null>();
  /** Writes, one at a time and in order; a read waits for them. */
  let writes: Promise<void> = Promise.resolve();

  const load = async (sessionId: string): Promise<Seen | null> => {
    const cached = known.get(sessionId);
    if (cached !== undefined) return cached;
    // None there, or not to be read: nothing seen, and the session is shown the whole guide.
    const seen = await readFile(join(directory, fileName(sessionId)), "utf8")
      .then((text) => JSON.parse(text) as Seen)
      .catch(() => null);
    // A write may have come first while the file was read.
    if (!known.has(sessionId)) known.set(sessionId, seen);
    return known.get(sessionId) ?? null;
  };

  const store = (sessionId: string, seen: Seen | null): void => {
    known.set(sessionId, seen);
    const path = join(directory, fileName(sessionId));
    writes = writes
      .then(async () => {
        if (seen === null) return rm(path, { force: true });
        await mkdir(directory, { recursive: true, mode: 0o700 });
        await writeFile(path, JSON.stringify(seen), { mode: 0o600 });
      })
      .catch((error: unknown) => {
        // Not kept on disk, the next Run that continues the session is shown the whole guide again: no harm done.
        console.error("Recording which guide a session has seen failed.", error);
      });
  };

  return {
    async blockFor(sessionId, guide, { fresh = false } = {}) {
      if (guide === undefined || guide === null) return "";
      await writes;
      const seen = fresh ? null : await load(sessionId);
      if (seen === null || seen.doc_id !== guide.doc_id) return channelGuideBlock(guide, tokenLimit);
      if (seen.version >= guide.version) return "";
      return channelGuideUpdateBlock(seen, guide, tokenLimit);
    },

    markSeen(seenAs, sessionId, guide) {
      if (guide === null) return store(sessionId, null);
      if (guide !== undefined) return store(sessionId, { doc_id: guide.doc_id, version: guide.version, content: guide.content });
      // Nothing said of the guide: what the session saw stays as it was, under the id it has now.
      if (seenAs === sessionId) return;
      const earlier = load(seenAs);
      writes = writes.then(async () => {
        const seen = await earlier;
        if (!known.has(sessionId)) store(sessionId, seen);
      });
    },

    async settled() {
      // A copy from one id to another adds its write when it has read: wait for that one too.
      for (let last; last !== writes; ) {
        last = writes;
        await last;
      }
    },
  };
}
