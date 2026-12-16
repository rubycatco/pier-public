/**
 * Whether this process is the primary, and who is when it is not (T-849). A standby looks at the lease every
 * `lookEveryMs` and takes it once it has run out; the primary renews it every `renewEveryMs`.
 *
 * The primary acts only until its own deadline: the moment it sent its last renewal that succeeded, plus the lease,
 * less a margin. The database dates the lease from a later moment, so nobody can be elected before that deadline.
 * Past it, or as soon as a renewal finds the term gone, the primary is lost for good: `onLost` is called once, and
 * whatever answers arrive after that are dropped. Safety does not rest on this clock: every write is fenced on the
 * term in the database (writeFence.ts). The clock only decides how soon a primary that cannot renew lets go.
 */

import { DEFAULT_LEASE_TIMES, type LeaseHolder, type LeaseStore, type LeaseTimes } from "./lease.ts";

export type Standing = "standby" | "primary" | "lost" | "retired";

export interface Leader {
  readonly term: number;
  readonly url: string;
}

export interface Leadership {
  readonly standing: Standing;
  /** This process's term while it is the primary and within its deadline; undefined otherwise. */
  term(): number | undefined;
  /** The primary in force as last read: this process or another. Undefined while there is none. */
  leader(): Leader | undefined;
  /** Asks the database whether this process's term is still in force; false when it is not the primary. */
  confirm(): Promise<boolean>;
  /** Called whenever `leader()` changes. */
  onChange(listener: () => void): () => void;
  /** Gives the lease up now and never takes it again: for a primary that has finished its own work. */
  release(): Promise<void>;
  /** A standby that is shutting down: it takes the lease no more, and only looks who holds it. */
  retire(): void;
}

export interface LeadershipOptions {
  readonly store: LeaseStore;
  /** Where the others reach this process. */
  readonly url: string;
  readonly times?: Partial<LeaseTimes>;
  /** This process was elected. Leadership waits for it before it renews for the first time. */
  readonly onElected: (term: number) => Promise<void> | void;
  /** This process was the primary and is no more, for the reason given. Called once. */
  readonly onLost: (reason: string) => void;
  /** A monotonic clock in milliseconds. */
  readonly now?: () => number;
}

export function startLeadership(options: LeadershipOptions): Leadership {
  const times: LeaseTimes = { ...DEFAULT_LEASE_TIMES, ...options.times };
  const now = options.now ?? (() => performance.now());
  const listeners = new Set<() => void>();
  let standing: Standing = "standby";
  let mine: number | undefined;
  let deadline = 0;
  let known: Leader | undefined;
  let timer: NodeJS.Timeout | undefined;
  let watchdog: NodeJS.Timeout | undefined;
  let looking = false;
  /** A process neither retired nor lost has stopped only looking. */
  const done = (): boolean => standing !== "retired" && standing !== "lost";


  const changed = (): void => {
    for (const listener of listeners) {
      try {
        listener();
      } catch (error) {
        console.error("A listener for the primary's changes failed:", error);
      }
    }
  };
  const setKnown = (next: Leader | undefined): void => {
    if (next?.term === known?.term && next?.url === known?.url) return;
    known = next;
    changed();
  };

  const lose = (reason: string): void => {
    if (standing !== "primary") return;
    standing = "lost";
    mine = undefined;
    clearTimeout(timer);
    clearInterval(watchdog);
    setKnown(undefined);
    options.onLost(reason);
    // It still forwards what it holds, to whoever is elected next.
    void lookOnly();
  };

  const renew = async (): Promise<void> => {
    const term = mine;
    if (standing !== "primary" || term === undefined) return;
    const sentAt = now();
    let renewed: boolean;
    try {
      renewed = await options.store.renew(term, options.url);
    } catch (error) {
      // The deadline decides; the next renewal may get through.
      console.warn(`Renewing the primary's lease failed: ${error instanceof Error ? error.message : String(error)}`);
      if (standing === "primary" && mine === term) schedule(renew, times.renewEveryMs);
      return;
    }
    // An answer for a term this process no longer holds says nothing.
    if (standing !== "primary" || mine !== term) return;
    if (!renewed) return lose("the lease was taken over or ran out");
    deadline = Math.max(deadline, sentAt + times.ttlMs - times.marginMs);
    schedule(renew, times.renewEveryMs);
  };

  const look = async (): Promise<void> => {
    if (standing !== "standby" || looking) return;
    looking = true;
    try {
      let holder: LeaseHolder = await options.store.read();
      if (!holder.live) {
        const sentAt = now();
        const term = await options.store.elect(options.url);
        if (standing !== "standby") return;
        if (term !== undefined) {
          standing = "primary";
          mine = term;
          deadline = sentAt + times.ttlMs - times.marginMs;
          watchdog = setInterval(() => {
            if (now() >= deadline) lose("its lease ran out before it could renew it");
          }, Math.min(250, times.marginMs / 2));
          watchdog.unref();
          setKnown({ term, url: options.url });
          try {
            await options.onElected(term);
          } catch (error) {
            console.error("Starting as the primary failed:", error);
            return lose("it could not start as the primary");
          }
          schedule(renew, times.renewEveryMs);
          return;
        }
        holder = await options.store.read();
      }
      setKnown(holder.live ? { term: holder.term, url: holder.url } : undefined);
    } catch (error) {
      console.warn(`Looking at the primary's lease failed: ${error instanceof Error ? error.message : String(error)}`);
    } finally {
      looking = false;
      if ((standing as Standing) === "standby") schedule(look, times.lookEveryMs);
    }
  };

  function schedule(work: () => Promise<void>, ms: number): void {
    clearTimeout(timer);
    timer = setTimeout(() => void work(), ms);
    timer.unref();
  }

  // A process retired or lost only looks, so that what it still forwards goes to the new primary.
  const lookOnly = async (): Promise<void> => {
    if (done()) return;
    try {
      const holder = await options.store.read();
      if (!done()) setKnown(holder.live && holder.url !== options.url ? { term: holder.term, url: holder.url } : undefined);
    } catch {
      // Looked at again shortly.
    } finally {
      if (!done()) schedule(lookOnly, Math.min(250, times.lookEveryMs));
    }
  };

  void look();

  return {
    get standing() {
      return standing;
    },
    term: () => (standing === "primary" && now() < deadline ? mine : undefined),
    leader: () => (standing === "primary" && now() >= deadline ? undefined : known),
    async confirm() {
      const term = mine;
      if (standing !== "primary" || term === undefined || now() >= deadline) return false;
      const confirmed = await options.store.confirm(term);
      if (!confirmed) lose("the database says its term is over");
      return confirmed && standing === "primary" && mine === term && now() < deadline;
    },
    onChange(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    async release() {
      const term = mine;
      if (standing !== "primary" || term === undefined) return;
      standing = "retired";
      mine = undefined;
      clearTimeout(timer);
      clearInterval(watchdog);
      setKnown(undefined);
      await options.store.release(term);
      void lookOnly();
    },
    retire() {
      if (standing !== "standby") return;
      standing = "retired";
      clearTimeout(timer);
      void lookOnly();
    },
  };
}
