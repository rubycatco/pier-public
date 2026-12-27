/**
 * A page drawn from what this browser kept (`kept.ts`) stands before the server has said who is signed in. Until it
 * has, reads wait here, and anything that would change something is refused rather than sent later. Then all that
 * waited goes at once, so the first round reads each list once, whichever comes first: the answer to `/api/me`, or the
 * event socket's `ready`, before which a read could miss a change.
 */

export interface Opening {
  /** What a read waits for; nothing once reads may go. */
  reads(): Promise<void> | undefined;
  mayWrite(): boolean;
  /** The server confirmed who is signed in. True the first time, when what waited here is what brings the page up to date. */
  confirmed(): boolean;
  /** The event socket is ready, or the page no longer waits for it. */
  connected(): void;
}

export function createOpening(): Opening {
  let confirmed = false;
  let connected = false;
  let open!: () => void;
  const opened = new Promise<void>((resolve) => {
    open = resolve;
  });
  const openIfReady = (): void => {
    if (confirmed && connected) open();
  };
  return {
    reads: () => (confirmed && connected ? undefined : opened),
    mayWrite: () => confirmed,
    confirmed() {
      const first = !confirmed;
      confirmed = true;
      openIfReady();
      return first;
    },
    connected() {
      connected = true;
      openIfReady();
    },
  };
}
