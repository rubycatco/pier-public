/**
 * How long a Run lasts that nothing is heard of. The server gives each Run its lease (`runs/runLease.ts` there), and a
 * Run's process in the daemon reckons with it (`runs/host/runProcess.ts`): both read it here, as a change to only one
 * would let either act on a Run that the other still takes for alive.
 */

/**
 * How long a Run lasts at least with no word from its daemon; the server ends it then or a few minutes later. A Run in
 * a turn is reported only when its runtime does something, and one waiting for a command of its own or for subagents is
 * quiet for as long as they take: Claude's longest command alone is 10 minutes.
 */
export const RUN_LEASE_MS = 30 * 60_000;

/** How much longer than it has to be a renewed lease is, as a share of the lease, so that few reports have to write it. */
export const RUN_LEASE_AHEAD = 1 / 5;

/**
 * How often a daemon reports a Run between turns, as `runner:welcome` tells it to. The lease of an idle Run is that
 * much longer, so that one whose daemon loses its connection just before the next report lasts no shorter for it.
 */
export const IDLE_REPORT_MS = 2 * 60_000;

/**
 * The longest lease a Run has. A Run's process that no daemon is connected to stops itself after this long, once the
 * server has ended the Run and kept its turn to be done again. Stopped sooner, it would leave the next daemon to say
 * that the Run stopped as asked, and the server, taking its word, would not have the rest of the turn done.
 */
export const RUN_LEASE_LONGEST_MS = RUN_LEASE_MS + IDLE_REPORT_MS + RUN_LEASE_MS * RUN_LEASE_AHEAD;
