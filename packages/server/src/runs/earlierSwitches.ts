/**
 * Pier switched a runtime on a computer to another account itself, for a server from before T-2390; Codex too, until
 * T-2300. Its daemon may have done so, been cut off, and kept how that ended on disk: the daemon that follows it says so
 * here. If the account may be another, the usage read of the one before is dropped, before the daemon is welcomed: else a
 * limit reset the owner confirmed on the account before could be spent on the new one (T-2284). Only a runtime whose
 * resets Pier spends needs that. No wait for a limit ends, as nobody asked this server for the switch.
 *
 * It counts the first time only. A daemon says it once more when it was welcomed before it could, and by then the read may
 * be the new account's, with a reset confirmed on it. This can go once no server from before T-2300 is upgraded to this one.
 */

import { REDEEMABLE_RUNTIMES, type RuntimeAccountResultFrame } from "@pier/shared/protocol";

export function createEarlierSwitches(forgetUsage: (runnerId: string, runtime: string) => Promise<void>) {
  const heard = new Set<string>();
  return function answered(runnerId: string, { request_id: requestId, runtime, outcome }: RuntimeAccountResultFrame): void {
    const mayHaveMoved = outcome === "switched" || outcome === "unknown";
    if (!mayHaveMoved || heard.has(requestId) || !REDEEMABLE_RUNTIMES.includes(runtime)) return;
    heard.add(requestId);
    void forgetUsage(runnerId, runtime);
  };
}
