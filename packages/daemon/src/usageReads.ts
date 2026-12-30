/** Answers `runtime:usage_request`: how much of its limits a runtime's account has used, read by a process of the runtime's started now. */

import { setTimeout as sleep } from "node:timers/promises";

import { OWN_CLAUDE_ACCOUNT, RUNTIME_USAGE_TIMING, USAGE_LATE, type ClaudeAccountRef, type RuntimeUsageDto, type RuntimeUsageFrame, type RuntimeUsageRequestFrame } from "@pier/shared/protocol";

import { onClaudeAccount } from "./runtime/claudeAccounts.ts";
import { isRuntimeKind, RUNTIME_LIST, type RuntimeDriver, type RuntimeKind } from "./runtime/runtimeSession.ts";

const keyOf = (runtime: string, account: ClaudeAccountRef | undefined): string => (account === undefined ? runtime : `${runtime}/${account.name}/${account.who}`);

export interface UsageReads {
  answer(frame: RuntimeUsageRequestFrame): Promise<void>;
  /** The machine's own sign-in of the runtime may be another now, or its limits reset: the next request reads anew. */
  forget(runtime: string): void;
}

export function createUsageReads(options: {
  readonly pierHome: string;
  readonly loadDriver: (kind: RuntimeKind) => Promise<RuntimeDriver>;
  readonly send: (frame: RuntimeUsageFrame) => void;
}): UsageReads {
  async function usageNow(kind: RuntimeKind, account: ClaudeAccountRef | undefined): Promise<RuntimeUsageDto> {
    const { readTimeoutMs: timeoutMs, daemonWaitMs } = RUNTIME_USAGE_TIMING;
    try {
      const loaded = await options.loadDriver(kind);
      const driver = account === undefined ? loaded : onClaudeAccount(loaded, options.pierHome, account);
      if (driver.accountUsage === undefined) return { status: "unsupported", reason: "It cannot report its usage." };
      // The adapter bounds the read itself; this is for one that hangs regardless.
      const late = sleep(daemonWaitMs, { status: "unavailable", reason: USAGE_LATE } as const, { ref: false });
      return await Promise.race([driver.accountUsage({ timeoutMs }), late]);
    } catch (error) {
      return { status: "unavailable", reason: (error instanceof Error ? error.message : String(error)).slice(0, 500) };
    }
  }

  /** Every request that came while an account's usage was being read is answered with the same read: the page may ask more than once. */
  const reads = new Map<string, Promise<RuntimeUsageDto>>();
  function read(kind: RuntimeKind, account: ClaudeAccountRef | undefined): Promise<RuntimeUsageDto> {
    const key = keyOf(kind, account);
    const underWay = reads.get(key);
    if (underWay !== undefined) return underWay;
    const started: Promise<RuntimeUsageDto> = usageNow(kind, account).finally(() => {
      if (reads.get(key) === started) reads.delete(key);
    });
    reads.set(key, started);
    return started;
  }

  return {
    async answer({ request_id, runtime, claude_account: account }) {
      const usage: RuntimeUsageDto = isRuntimeKind(runtime)
        ? await read(runtime, account)
        : { status: "unavailable", reason: `This daemon runs ${RUNTIME_LIST}, not "${runtime}".`.slice(0, 500) };
      options.send({ type: "runtime:usage", request_id, runtime, usage });
    },
    forget(runtime) {
      for (const key of reads.keys()) if (key === runtime || key.startsWith(`${runtime}/${OWN_CLAUDE_ACCOUNT}/`)) reads.delete(key);
    },
  };
}
