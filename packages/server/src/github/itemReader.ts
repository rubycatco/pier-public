/**
 * How pull requests and issues stand on GitHub (T-2720), read when somebody looks and kept in memory for a few minutes.
 * Everything that wants one asks `read` with repositories and numbers; that a daemon's `gh` reads them
 * (`daemonItems.ts`) is one way of doing it, handed in as `source`.
 *
 * Who may see one is not decided here: whoever asks checks that before it asks, and again before it answers.
 *
 * `outdate` says that anything may have changed. What was asked before then may answer with what was so before, so it
 * is neither kept nor given to who asks after. A number that could not be read is never kept: the next one to look
 * asks again. While one is asked for, nobody asks for it a second time.
 */

import type { RepoItemDto } from "@pier/shared/protocol";

/** What GitHub says of a number: a pull request or an issue, or that it is neither. */
export type ItemRead = { readonly item: RepoItemDto; readonly public: boolean } | "absent";

/** `owner/name#n`, the repository in lower case. */
export const itemKey = (repo: string, number: number): string => `${repo.toLowerCase()}#${number}`;

/** Reads numbers of repositories. What it could not read it leaves out; it never rejects for one of them. */
export type ItemSource = (asked: ReadonlyMap<string, readonly number[]>) => Promise<ReadonlyMap<string, ItemRead>>;

export interface ItemReader {
  /** What is known of these now, by key. */
  known(keys: Iterable<string>): Map<string, ItemRead>;
  /**
   * Asks for those not known. Resolves when all have been answered or given up, to whether all were answered; `known`
   * then has what was read, unless it is outdated by then.
   */
  read(keys: Iterable<string>): Promise<boolean>;
  /** Takes nothing read or asked for so far as still so. Resolves to whether anything was. */
  outdate(): boolean;
}

/** How long one read is taken as still so. */
export const ITEM_KEPT_MS = 3 * 60_000;
const MOST_KEPT = 5_000;

export function createItemReader({ source, now = Date.now }: { readonly source: ItemSource; readonly now?: () => number }): ItemReader {
  let kept = new Map<string, { readonly read: ItemRead; readonly at: number }>();
  /** By key, the question it is in: resolves to what was answered. */
  let asking = new Map<string, Promise<ReadonlyMap<string, ItemRead>>>();

  const fresh = (key: string): ItemRead | undefined => {
    const found = kept.get(key);
    return found === undefined || now() - found.at >= ITEM_KEPT_MS ? undefined : found.read;
  };

  const ask = async (keys: readonly string[], mine: typeof asking, into: typeof kept): Promise<ReadonlyMap<string, ItemRead>> => {
    const asked = new Map<string, number[]>();
    for (const key of keys) {
      const at = key.lastIndexOf("#");
      const numbers = asked.get(key.slice(0, at)) ?? [];
      numbers.push(Number(key.slice(at + 1)));
      asked.set(key.slice(0, at), numbers);
    }
    // As old as the question: what changed while it was on its way may not be in the answer.
    const at = now();
    try {
      // After `outdate`, both maps are nobody's: what comes late falls away with them.
      const found = await source(asked);
      for (const [key, read] of found) {
        into.delete(key);
        into.set(key, { read, at });
      }
      for (const key of into.keys()) {
        if (into.size <= MOST_KEPT) break;
        into.delete(key);
      }
      return found;
    } finally {
      for (const key of keys) mine.delete(key);
    }
  };

  return {
    known(keys) {
      const found = new Map<string, ItemRead>();
      for (const key of keys) {
        const read = fresh(key);
        if (read !== undefined) found.set(key, read);
      }
      return found;
    },
    async read(keys) {
      const wanted = [...new Set(keys)].filter((key) => fresh(key) === undefined);
      const missing = wanted.filter((key) => !asking.has(key));
      if (missing.length > 0) {
        const answer = ask(missing, asking, kept);
        for (const key of missing) asking.set(key, answer);
      }
      const answers = await Promise.all(wanted.map(async (key) => (await asking.get(key))?.has(key) === true));
      return answers.every(Boolean);
    },
    outdate() {
      const any = kept.size > 0 || asking.size > 0;
      kept = new Map();
      asking = new Map();
      return any;
    },
  };
}

/** When a bell is heard: at least so long after it rang, for GitHub's API to have caught up, and so far apart. */
export const BELL_DELAY_MS = 10_000;
export const BELL_GAP_MS = 30_000;

/**
 * Runs `heard` after `ring`, however often it rings: never sooner than `BELL_DELAY_MS` after a ring it answers, never
 * twice within `BELL_GAP_MS`, and always once more after the last ring.
 */
export function createBell(heard: () => void, { now = Date.now }: { readonly now?: () => number } = {}): { ring(): void; stop(): void } {
  let timer: NodeJS.Timeout | undefined;
  let rang = Number.NEGATIVE_INFINITY;
  let last = Number.NEGATIVE_INFINITY;
  const wait = (): void => {
    timer = setTimeout(hear, Math.max(rang + BELL_DELAY_MS, last + BELL_GAP_MS) - now());
    timer.unref();
  };
  const hear = (): void => {
    timer = undefined;
    last = now();
    // One that rang too lately for this to answer it is answered by the next.
    const again = rang + BELL_DELAY_MS > last;
    heard();
    if (again) wait();
  };
  return {
    ring() {
      rang = now();
      if (timer === undefined) wait();
    },
    stop() {
      clearTimeout(timer);
      timer = undefined;
    },
  };
}
