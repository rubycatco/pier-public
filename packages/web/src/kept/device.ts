/**
 * Where the lists of `kept.ts` lie: one IndexedDB database, `pier.kept`, that belongs to one sign-in of one person at a
 * time and says whose it is. Only `claimKept` makes one, once the server confirmed the sign-in. A write that finds
 * none, or one under another sign-in, leaves nothing: an old tab may still have lists to write after its reader signed
 * out, and even after they signed in again.
 *
 * Each call opens the database and closes it, so that no tab keeps another from deleting it. What this needs of the
 * page is handed to it (`Page`), for the reason `parts.ts` gives.
 */

import type { QueryClient, QueryKey } from "@tanstack/react-query";

import type { ChannelsResponse, MeResponse } from "@pier/shared/protocol";

import { createKept, type Kept } from "./keptPage.ts";
import { channelsToDrop, listsOf, partOf, shapeOf, type KeptPart } from "./parts.ts";

/** How long changes to the lists gather before they are written. */
export const WRITE_AFTER_MS = 2_000;

const STORE = "lists";
const OWNER = "owner";

/** What the page around knows of its sign-in. */
export interface Page {
  readonly database: string;
  loadSessionKey(): string | undefined;
}

export interface SignInOf {
  readonly sessionKey: string;
  readonly actorId: string;
}

interface OwnerRecord extends SignInOf {
  readonly name: typeof OWNER;
}

interface ListRecord extends KeptPart {
  readonly shape: string;
  /** When it was last on the page. */
  readonly seen: number;
}

const answerOf = <T>(request: IDBRequest<T>): Promise<T> =>
  new Promise((resolve, reject) => {
    request.addEventListener("success", () => resolve(request.result));
    request.addEventListener("error", () => reject(request.error));
  });

/** Runs `work` in one transaction, all of it or nothing. `undefined` when there is no database and `create` is not set. */
async function inDatabase<T>(name: string, mode: IDBTransactionMode, work: (lists: IDBObjectStore) => Promise<T>, create = false): Promise<T | undefined> {
  const opening = indexedDB.open(name);
  opening.addEventListener("upgradeneeded", () => {
    if (create) opening.result.createObjectStore(STORE, { keyPath: "name" });
    // Opening is also what makes a database: giving it up leaves none.
    else opening.transaction!.abort();
  });
  let database: IDBDatabase;
  try {
    database = await answerOf(opening);
  } catch (error) {
    if (!create) return undefined;
    throw error;
  }
  database.addEventListener("versionchange", () => database.close());
  try {
    const transaction = database.transaction(STORE, mode);
    const done = new Promise<void>((resolve, reject) => {
      transaction.addEventListener("complete", () => resolve());
      transaction.addEventListener("abort", () => reject(transaction.error));
    });
    const working = work(transaction.objectStore(STORE)).catch((error: unknown) => {
      transaction.abort();
      throw error;
    });
    const [result] = await Promise.all([working, done]);
    return result;
  } finally {
    database.close();
  }
}

const isOwner = (owner: unknown, { sessionKey, actorId }: SignInOf): boolean =>
  (owner as OwnerRecord | undefined)?.sessionKey === sessionKey && (owner as OwnerRecord).actorId === actorId;

/** What was kept for this sign-in, if anything. */
export async function openKept(page: Page, sessionKey: string, me: MeResponse, asked: Promise<MeResponse>): Promise<Kept | undefined> {
  const lists = await readKept(page, { sessionKey, actorId: me.actor.id });
  return lists === undefined || lists.size === 0 ? undefined : createKept(me, asked, lists);
}

/** The kept lists by the hash of the query each answers; none when they are of another sign-in or person. */
async function readKept({ database, loadSessionKey }: Page, who: SignInOf): Promise<Map<string, unknown> | undefined> {
  const records = await inDatabase(database, "readonly", (lists) => answerOf(lists.getAll() as IDBRequest<(OwnerRecord | ListRecord)[]>));
  // Signed out, or as someone else, while this was read.
  if (records === undefined || loadSessionKey() !== who.sessionKey) return undefined;
  if (!isOwner(records.find(({ name }) => name === OWNER), who)) return undefined;
  const parts = new Map<string, unknown>();
  for (const record of records) if ("shape" in record && record.shape === shapeOf(record.kind)) parts.set(record.name, record.value);
  return listsOf(parts);
}

/** Called while holding the sign-in lock. The same person signed in anew keeps what is there; another starts empty. */
export async function claimKept({ database, loadSessionKey }: Page, who: SignInOf): Promise<void> {
  if (loadSessionKey() !== who.sessionKey) return;
  await inDatabase(database, "readwrite", async (lists) => {
    const owner = await answerOf(lists.get(OWNER) as IDBRequest<OwnerRecord | undefined>);
    if (isOwner(owner, who) || loadSessionKey() !== who.sessionKey) return;
    if (owner?.actorId !== who.actorId) lists.clear();
    lists.put({ name: OWNER, ...who } satisfies OwnerRecord);
  }, true);
}

/**
 * Writes `parts`, which came under `who`, unless this browser no longer belongs to that sign-in. It holds no lock, since
 * a browser that never answers would keep it for ever, and signing out needs the sign-in lock. The database keeps the
 * order: it is deleted once those who have it open are done, and whoever opens it later finds none, or another's.
 */
async function writeKept(
  { database, loadSessionKey }: Page,
  who: SignInOf,
  parts: readonly KeptPart[],
  channels: ChannelsResponse | undefined,
): Promise<void> {
  const seen = Date.now();
  if (loadSessionKey() !== who.sessionKey) return;
  await inDatabase(database, "readwrite", async (lists) => {
    if (!isOwner(await answerOf(lists.get(OWNER)), who) || loadSessionKey() !== who.sessionKey) return;
    for (const part of parts) lists.put({ ...part, shape: shapeOf(part.kind), seen } satisfies ListRecord);
    const held = (await answerOf(lists.getAll() as IDBRequest<(OwnerRecord | ListRecord)[]>)).filter((record) => "seen" in record);
    for (const name of channelsToDrop(held, channels)) lists.delete(name);
  });
}

/**
 * Follows the page's lists and writes them as they change: gathered for a moment, and at once when the page is put
 * away, which on a phone is often the last it runs. `signIn` says under which one the page asks; a list is written only
 * under the one it came with.
 */
export function keepLists(page: Page, queries: QueryClient, signIn: () => SignInOf | undefined, kept: Kept | undefined): () => void {
  const cache = queries.getQueryCache();
  const changed = new Map<string, { readonly who: SignInOf; readonly part: KeptPart }>();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let writing = false;

  const write = async (): Promise<void> => {
    clearTimeout(timer);
    timer = undefined;
    // One at a time: what changes meanwhile, or while a browser never answers, gathers here, the latest of each list.
    if (writing || changed.size === 0) return;
    writing = true;
    const bySignIn = new Map<string, { readonly who: SignInOf; readonly parts: KeptPart[] }>();
    for (const { who, part } of changed.values()) {
      const group = bySignIn.get(who.sessionKey) ?? { who, parts: [] };
      group.parts.push(part);
      bySignIn.set(who.sessionKey, group);
    }
    changed.clear();
    const channels = queries.getQueryData<ChannelsResponse>(["channels"]);
    // A full or broken store is no reason to trouble anyone: the page has all of this from the server.
    for (const { who, parts } of bySignIn.values()) await writeKept(page, who, parts, channels).catch(() => undefined);
    writing = false;
    void write();
  };

  const note = (queryHash: string, queryKey: QueryKey, data: unknown): void => {
    kept?.answered(queryHash);
    const part = partOf(queryKey, data);
    const who = signIn();
    if (part === undefined || who === undefined) return;
    changed.set(part.name, { who, part });
    timer ??= setTimeout(() => void write(), WRITE_AFTER_MS);
  };

  for (const { queryHash, queryKey, state } of cache.getAll()) if (state.data !== undefined) note(queryHash, queryKey, state.data);
  const stopFollowing = cache.subscribe((event) => {
    if (event.type === "updated" && event.action.type === "success") note(event.query.queryHash, event.query.queryKey, event.query.state.data);
  });
  const onHide = (): void => {
    if (document.visibilityState === "hidden") void write();
  };
  const onLeave = (): void => void write();
  document.addEventListener("visibilitychange", onHide);
  window.addEventListener("pagehide", onLeave);
  return () => {
    stopFollowing();
    document.removeEventListener("visibilitychange", onHide);
    window.removeEventListener("pagehide", onLeave);
    void write();
  };
}
