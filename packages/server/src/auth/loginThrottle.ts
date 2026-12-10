/**
 * Limits on signing in with a password, each checked before the deliberately
 * slow password hash runs, so a refused attempt costs nothing:
 * - a handle that failed `perHandle` times in the window is refused until the
 *   oldest of those failures is out of it; a success clears its failures;
 * - after `overall` failures in the window, across all handles (guessing at
 *   many handles, or at ones that do not exist), every password sign-in is;
 * - at most `concurrent` passwords are checked at once.
 * Signing in with an API token is not limited: a token is not guessed.
 * The counts live in this process and start over when it restarts.
 */

export const LOGIN_LIMITS = { concurrent: 4, perHandle: 5, overall: 50, windowMs: 15 * 60_000 } as const;

export interface LoginThrottle {
  /**
   * Checks a password for `handle` with `verify` unless a limit refuses it, and
   * records the outcome. Returns undefined when it went ahead, or else in how
   * many seconds to try again.
   */
  attempt(handle: string, verify: () => Promise<boolean>): Promise<number | undefined>;
}

export function loginThrottle(limits: typeof LOGIN_LIMITS = LOGIN_LIMITS): LoginThrottle {
  /** Times of recent failures, oldest first: for each handle, and for all of them. */
  const byHandle = new Map<string, number[]>();
  let overall: number[] = [];
  let checking = 0;

  const recent = (times: readonly number[], now: number): number[] => times.filter((time) => time > now - limits.windowMs);
  /** Seconds until fewer than `limit` of the failures are in the window; undefined when they are already. */
  const wait = (times: readonly number[], limit: number, now: number): number | undefined => {
    const oldest = times.at(-limit);
    return times.length < limit || oldest === undefined ? undefined : Math.ceil((oldest + limits.windowMs - now) / 1_000);
  };

  return {
    async attempt(handle, verify) {
      const now = Date.now();
      overall = recent(overall, now);
      const mine = recent(byHandle.get(handle) ?? [], now);
      if (mine.length === 0) byHandle.delete(handle);
      else byHandle.set(handle, mine);

      const refusal = wait(mine, limits.perHandle, now) ?? wait(overall, limits.overall, now);
      if (refusal !== undefined) return refusal;
      if (checking >= limits.concurrent) return 1;

      checking += 1;
      try {
        if (await verify()) {
          byHandle.delete(handle);
        } else {
          const at = Date.now();
          byHandle.set(handle, [...(byHandle.get(handle) ?? []), at]);
          overall.push(at);
        }
        return undefined;
      } finally {
        checking -= 1;
      }
    },
  };
}
