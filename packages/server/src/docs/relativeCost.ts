async function timed(run: () => unknown): Promise<number> {
  const started = performance.now();
  await run();
  return performance.now() - started;
}

/**
 * For tests that guard against a slowdown on one shape of input: how many times longer `candidate` takes than
 * `control`, a run of the same size without that shape. The two are measured in turn, in one process, and the
 * fastest round of each is compared, so a busy machine slows both sides alike. A fixed number of milliseconds
 * does not have that property: it fails on a loaded machine and passes a real slowdown on a fast one.
 */
export async function relativeCost(
  candidate: () => unknown,
  control: () => unknown,
  rounds = 5,
): Promise<number> {
  let fastestCandidate = Number.POSITIVE_INFINITY;
  let fastestControl = Number.POSITIVE_INFINITY;
  for (let round = 0; round < rounds; round += 1) {
    fastestControl = Math.min(fastestControl, await timed(control));
    fastestCandidate = Math.min(fastestCandidate, await timed(candidate));
  }
  // A control faster than the timer can tell is counted as a tenth of a millisecond.
  return fastestCandidate / Math.max(fastestControl, 0.1);
}
