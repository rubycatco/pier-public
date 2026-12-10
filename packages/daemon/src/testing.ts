/** Test support shared by the daemon's tests. Not for production code. */

export interface Changes {
  /** Call after anything a waiting test may be looking for has changed. */
  notify(): void;
  /** Resolves once `holds()` is true, checking again after each `notify`. */
  until(holds: () => boolean): Promise<void>;
}

export function changes(): Changes {
  const waiting = new Set<() => void>();
  return {
    notify() {
      for (const wake of waiting) wake();
    },
    async until(holds) {
      while (!holds()) {
        await new Promise<void>((resolve) => {
          const wake = (): void => {
            waiting.delete(wake);
            resolve();
          };
          waiting.add(wake);
        });
      }
    },
  };
}
