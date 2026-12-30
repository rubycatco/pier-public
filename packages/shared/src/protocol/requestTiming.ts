/** How long the server waits for what the machine says of a sign-in by code (runtimeLogins.ts). */
export const RUNTIME_LOGIN_TIMING = {
  /** For the link and the code: the daemon looks for the runtime, starts it, and the runtime asks its vendor. */
  codeWaitMs: 60_000,
  /** For how a cancelled one ended: the daemon waits for the runtime's own word, and for the sessions being opened. */
  cancelWaitMs: 20_000,
  /** After the code has expired, for the runtime to say so; then it is not known how the sign-in ended. */
  endWaitMs: 2 * 60_000,
} as const;

/**
 * How soon after a read the server reads again when asked to refresh, and how long it waits. Reading starts a
 * process of the runtime's on the machine, so the last answer is shown, however old, until someone asks for another.
 */
export const RUNTIME_USAGE_TIMING = {
  /** A refresh asked for sooner than this after the last read is answered with that read. */
  refreshAfterMs: 30_000,
  /** How long the daemon gives the runtime to answer. */
  readTimeoutMs: 20_000,
  /** Then the daemon answers that it came to nothing, whatever still runs: a read is also asked whose account it is of. */
  daemonWaitMs: 25_000,
  /**
   * How long the server waits for that answer: longer than the daemon takes to give it. When both gave up at the same
   * moment, the next request joined the read that was just ending, and failed with it at once (T-2403).
   */
  serverWaitMs: 30_000,
  /** How long the daemon gives the runtime to spend a reset; the server waits a little longer. */
  resetTimeoutMs: 30_000,
} as const;

/** How long the server waits for the daemon to report whether a limit reset was spent. */
export const LIMIT_RESET_SERVER_WAIT_MS = RUNTIME_USAGE_TIMING.resetTimeoutMs + 10_000;

/** A little longer than a daemon gives `gh` for each of its readings. */
export const PR_ANSWER_TIMEOUT_MS = 45_000;
/** How long a daemon may take to read the watched Tasks' pull requests: several readings, and less than the time between two. */
export const PR_WATCH_ANSWER_TIMEOUT_MS = 100_000;
/** How long the server waits for a worktree to return the diff for a code review. */
export const MATERIAL_REQUEST_TIMEOUT_MS = 35_000;
