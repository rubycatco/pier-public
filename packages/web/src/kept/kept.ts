/**
 * What this browser keeps of what its reader saw last, so that opening Pier shows it at once and then brings it up to
 * date in place (T-2117). This is the half every page loads; reading and writing it is `device.ts`, which comes in a
 * file of its own.
 *
 * Kept: the inbox (with its short previews, also of direct messages), the threads and Activity lists, the Board's
 * Tasks, the channel and people lists, and the newest messages of the channels looked at last, with the short previews
 * of the threads under them. Not kept: direct conversations, threads and Tasks' conversations themselves, requests
 * asked in a message, Docs, attachments, and what agents are doing (`parts.ts` picks). It lies in IndexedDB for one
 * sign-in of one person, and is deleted when they sign out, when the server refuses the sign-in, and when someone else
 * signs in. Without IndexedDB the page works as if nothing had been kept.
 *
 * What is drawn from it is only looked at: nothing in it can be answered, approved or closed, and nothing counts as
 * read, until the server has said who is signed in and that very list has come (`KeptPart`).
 *
 * TO TAKE THIS OUT: browsers have the database by then, and a plain revert takes along the code that deletes it. Keep
 * `deleteKept()` running at the start of `App.tsx` for a few weeks.
 */

import type { QueryClient } from "@tanstack/react-query";

import type { MeResponse } from "@pier/shared/protocol";

import { createRetryableLoader } from "../pwa/lazyChunk.ts";
import { serverClock } from "../serverClock.ts";
import { loadSessionActor, loadSessionKey } from "../session.ts";
import type { Page, SignInOf } from "./device.ts";
import type { Kept } from "./keptPage.ts";

export type { Kept } from "./keptPage.ts";

export const KEPT_DATABASE = "pier.kept";
const page: Page = { database: KEPT_DATABASE, loadSessionKey: () => loadSessionKey() };

/** Some browsers have answered nothing at all when asked for a database. Nothing on the page waits longer for that. */
const LIMIT_MS = 1_000;
/** How long the server's answer to who is signed in waits for what was kept, to be drawn on top of it. */
const READ_LIMIT_MS = 400;

const device = createRetryableLoader(() => import("./device.ts"));

const after = (ms: number): Promise<undefined> => new Promise((resolve) => setTimeout(resolve, ms, undefined));

/** `undefined` when it fails, or is not there by `limit`, as if there were nothing. */
async function within<T>(limit: Promise<undefined>, work: () => Promise<T>): Promise<T | undefined> {
  try {
    return await Promise.race([work(), limit]);
  } catch {
    return undefined;
  }
}

/**
 * What was kept under this sign-in, unless it has run out or does not say when it does. `asked` is the server's answer
 * to who is signed in: until it is there, the page has nothing else to show and waits.
 */
export async function openKept(sessionKey: string, asked: Promise<MeResponse>): Promise<Kept | undefined> {
  const { expiresAt, ...actor } = loadSessionActor() ?? {};
  if (expiresAt === undefined || !(Date.parse(expiresAt) > serverClock.now())) return undefined;
  const who = { actor: actor as MeResponse["actor"], session_expires_at: expiresAt };
  const limit = Promise.all([after(READ_LIMIT_MS), asked.catch(() => after(LIMIT_MS))]).then(() => undefined);
  return within(limit, async () => (await device.load()).openKept(page, sessionKey, who, asked));
}

/** The server's own answer, and not what the browser kept: only that may ring, count, rename a draft or move the page. */
export const answered = <T>(query: { readonly data: T | undefined; readonly isPlaceholderData: boolean }): T | undefined =>
  query.isPlaceholderData ? undefined : query.data;

/** The server confirmed this sign-in: what is kept from now on is this person's, and another's is deleted. */
export const claimKept = (sessionKey: string, actorId: string): Promise<void> =>
  within(after(LIMIT_MS), async () => (await device.load()).claimKept(page, { sessionKey, actorId }));

/** Needs nothing that loads later, so that signing out never depends on it. */
export const deleteKept = (): Promise<void> =>
  within(after(LIMIT_MS), () => new Promise<void>((resolve) => {
    const request = indexedDB.deleteDatabase(KEPT_DATABASE);
    for (const end of ["success", "error"]) request.addEventListener(end, () => resolve());
  }));

/** Keeps what the page's lists hold from now on, until the returned function is called. */
export function keepLists(queries: QueryClient, signIn: () => SignInOf | undefined, kept: Kept | undefined): () => void {
  let stopped = false;
  let stop: (() => void) | undefined;
  device.load().then(
    (loaded) => {
      if (!stopped) stop = loaded.keepLists(page, queries, signIn, kept);
    },
    () => undefined,
  );
  return () => {
    stopped = true;
    stop?.();
  };
}
