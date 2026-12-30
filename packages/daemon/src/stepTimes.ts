/**
 * How long each step of a daemon's start takes, for one line in its log (T-2376): the computer takes no work until the
 * start is over, and at an upgrade what made one slow cannot be found out afterwards.
 */

const seconds = (ms: number): string => `${(ms / 1_000).toFixed(1)} s`;

export function stepTimes(now: () => number = () => performance.now()) {
  const began = now();
  let last = began;
  const steps: string[] = [];
  return {
    /** The step that is over now, which began when the one before it was. */
    done(step: string): void {
      const at = now();
      steps.push(`${step} ${seconds(at - last)}`);
      last = at;
    },
    /** Such as "10.5 s (background processes 0.4 s, 35 Runs taken over 10.1 s)". */
    all: (): string => `${seconds(last - began)} (${steps.join(", ")})`,
  };
}
