/** Reads again what waits for a time, once that has passed: no event tells of it. */

import { useQueryClient } from "@tanstack/react-query";
import { useEffect } from "react";

import type { CredentialLimitDto, ManagedAgentDto } from "@pier/shared/protocol";

const RUNS_KEY = ["runs"];
const AGENTS_KEY = ["manage", "agents"];

/**
 * Reads what is under `runs` again once the first of these limits has run out. The server announces a change to
 * Runs, and when nothing waited for the account no Run starts at that moment: the note would stay up past its time.
 */
export function useRefreshWhenLimitsEnd(limits: readonly CredentialLimitDto[]): void {
  useRefreshAfter(limits.map((limit) => limit.until), RUNS_KEY);
}

/** Reads the agents again once the first of the times passes at which an account of theirs is judged anew. */
export function useRefreshWhenAccountsReturn(agents: readonly ManagedAgentDto[]): void {
  useRefreshAfter(agents.flatMap((agent) => (agent.claude_accounts ?? []).flatMap(({ until }) => until ?? [])), AGENTS_KEY);
}

function useRefreshAfter(times: readonly string[], queryKey: readonly string[]): void {
  const queries = useQueryClient();
  const first = Math.min(...times.map((iso) => Date.parse(iso)));
  useEffect(() => {
    if (!Number.isFinite(first)) return;
    // A second late, so that the server has passed the time as well.
    const timer = setTimeout(() => void queries.invalidateQueries({ queryKey }), Math.max(0, first - Date.now()) + 1_000);
    return () => clearTimeout(timer);
  }, [first, queries, queryKey]);
}
