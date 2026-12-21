import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";

import type {
  CredentialLimitDto,
  LimitResetResponse,
  RunnerDto,
  RunnersResponse,
  RuntimeUsageResponse,
  RuntimeUsageWindowDto,
} from "@pier/shared/protocol";
import { SWITCHABLE_RUNTIMES } from "@pier/shared/protocol";

import { ApiError } from "../api/client.ts";
import { runtimeName } from "../agents/agentDetails.ts";
import {
  balanceText,
  heldResets,
  keepPendingResetKey,
  pendingResetKey,
  percentUsed,
  randomUuid,
  readAgo,
  resetCount,
  resetNote,
  upcoming,
  usageLevel,
  usageRuntimes,
} from "../agents/runtimeUsage.ts";
import { ALERT, CHIP, DANGER_BUTTON, formatTime, OUTLINE_BUTTON, QUIET_BUTTON, RuntimeIcon, TONE } from "./bits.tsx";
import { reportFailure } from "./kit.tsx";
import { RuntimeAccounts } from "./RuntimeAccounts.tsx";
import { LimitNotice } from "./Runs.tsx";
import { COMPUTERS_QUERY, messageOf, useNow, useSession } from "./session.ts";

const NOTE = "text-xs text-ink-500 dark:text-ink-400";
const BAR = { normal: "bg-sky-700 dark:bg-sky-500", high: "bg-amber-500", full: "bg-rose-500" } as const;

/**
 * A card for each runtime on the computer: what it reported when last read, read again only on Refresh. `limits` are
 * the accounts that wait for a limit, from the Runs, which the server announces each change of.
 */
export function RuntimeUsage({ runner, limits }: { readonly runner: RunnerDto; readonly limits: readonly CredentialLimitDto[] }) {
  const runtimes = usageRuntimes(runner);
  if (runtimes.length === 0) {
    return <p className={`px-3 pb-3 ${NOTE}`}>No enabled runtime on this computer has reported being installed and signed in.</p>;
  }
  return (
    <div className="grid grid-cols-[repeat(auto-fit,minmax(min(100%,17rem),1fr))] gap-3 px-3 pb-3">
      {runtimes.map((runtime) => (
        <UsageCard
          key={runtime}
          runner={runner}
          runtime={runtime}
          limit={limits.find((each) => each.runner_id === runner.id && each.runtime === runtime)}
        />
      ))}
    </div>
  );
}

function UsageCard({
  runner,
  runtime,
  limit,
}: {
  readonly runner: RunnerDto;
  readonly runtime: string;
  readonly limit: CredentialLimitDto | undefined;
}) {
  const { api, me } = useSession();
  const queries = useQueryClient();
  const queryKey = ["runtime-usage", runner.id, runtime];
  const switchable = me.kind === "human" && me.role === "owner" && SWITCHABLE_RUNTIMES.includes(runtime);
  const updateSummary = () => void queries.invalidateQueries({ queryKey: COMPUTERS_QUERY });
  // Each read starts the runtime on the computer, so the server reads it only the first time, or on Refresh, and
  // otherwise answers with the last read, however old. Asking the server again costs nothing on the computer.
  // Asked again only after a reset is spent: what Pier knows of the account's limit comes with `limit` (T-424).
  const usage = useQuery({
    queryKey,
    queryFn: async () => {
      const answer = await api.runtimeUsage(runner.id, runtime, false);
      const cached = queries.getQueryData<RunnersResponse>(COMPUTERS_QUERY)?.usage
        ?.find((entry) => entry.runner_id === runner.id && entry.runtime === runtime);
      if (answer.usage.status === "available" && answer.read_at !== cached?.read_at) updateSummary();
      return answer;
    },
    staleTime: 60_000,
    refetchOnWindowFocus: false,
    retry: false,
  });
  const [refreshing, setRefreshing] = useState(false);
  // While a reset is being spent, a read would show the account as it was before.
  const [spending, setSpending] = useState(false);
  // Counts the times the sign-in changed or may have: an attempt to spend a reset begun before is not retried on the
  // account there is now, here or on the server (T-749).
  const [signIn, setSignIn] = useState(0);
  const moved = (): void => {
    keepPendingResetKey(runner.id, runtime, undefined);
    setSignIn((count) => count + 1);
    // What was read may be of the account before, also when the switch could not be checked: it is read anew.
    void queries.resetQueries({ queryKey }).then(updateSummary);
  };
  const now = new Date(useNow(true, 30_000));
  const name = runtimeName(runtime);

  const show = (fresh: RuntimeUsageResponse): void => {
    queries.setQueryData(queryKey, fresh);
    updateSummary();
  };
  const refresh = async (): Promise<void> => {
    setRefreshing(true);
    try {
      // An answer under way may be older than the read asked for here, and would replace it when it came.
      await queries.cancelQueries({ queryKey });
      show(await api.runtimeUsage(runner.id, runtime, true));
    } catch (error) {
      reportFailure(`${name}'s usage was not read again`, messageOf(error));
    } finally {
      setRefreshing(false);
    }
  };

  const data = usage.data;
  return (
    <article aria-label={`${name} usage`} className="min-w-0 rounded-xl border border-ink-200 bg-white p-3 shadow-xs dark:border-ink-800 dark:bg-ink-950">
      <header className="flex flex-wrap items-center gap-x-2 gap-y-1">
        <h3 className="flex min-w-0 items-center gap-1.5 text-sm font-semibold">
          <RuntimeIcon runtime={runtime} className="size-4" />
          <span className="truncate">{name}</span>
        </h3>
        {data?.usage.status === "available" && data.usage.plan !== undefined && <span className={`${CHIP} ${TONE.neutral} max-w-full wrap-anywhere`}>{data.usage.plan}</span>}
        {data?.usage.status === "available" && data.usage.rate_limited && <span className={`${CHIP} ${TONE.rose}`}>Rate limited</span>}
        <button
          type="button"
          className={`${QUIET_BUTTON} -my-1 ml-auto text-xs`}
          onClick={() => void refresh()}
          // Not while the server is merely asked again: that reads nothing on the computer, and would flash (T-424).
          disabled={refreshing || spending || usage.isPending}
        >
          {refreshing ? "Reading…" : "Refresh"}
        </button>
      </header>
      {data?.usage.status === "available" && data.usage.account !== undefined && <p className={`wrap-anywhere ${NOTE}`}>{data.usage.account}</p>}
      {/* A switch: what was read of the old account is not shown again, and the new one is read on the next look. */}
      {switchable && <RuntimeAccounts runner={runner} runtime={runtime} onMoved={moved} />}
      {limit !== undefined && Date.parse(limit.until) > now.getTime() && <LimitNotice limit={limit} className="mt-2" />}

      {data === undefined ? (
        usage.error === null ? (
          <p className={`mt-2 ${NOTE}`}>Reading {name} on {runner.name}…</p>
        ) : (
          <p className={`mt-2 ${ALERT}`}>{messageOf(usage.error)}</p>
        )
      ) : data.usage.status !== "available" ? (
        <p className={`mt-2 text-sm break-words ${data.usage.status === "reauth_required" ? "text-amber-800 dark:text-amber-300" : "text-ink-600 dark:text-ink-400"}`}>
          {data.usage.reason}
        </p>
      ) : (
        <>
          {data.usage.windows.length === 0 ? (
            <p className={`mt-2 ${NOTE}`}>{name} reported no usage limits.</p>
          ) : (
            <ul className="mt-3 space-y-3 border-t border-ink-100 pt-3 dark:border-ink-800">
              {data.usage.windows.map((window, index) => (
                <UsageWindow key={window.id ?? index} window={window} now={now} />
              ))}
            </ul>
          )}
          {data.usage.credits !== undefined && (
            <p className="mt-3 flex justify-between gap-2 text-sm wrap-anywhere">
              <span className="text-ink-600 dark:text-ink-400">Credits</span>
              <span className="font-medium tabular-nums">
                {data.usage.credits.unlimited === true
                  ? "Unlimited"
                  : data.usage.credits.balance !== undefined
                    ? balanceText(data.usage.credits.balance)
                    : data.usage.credits.available
                      ? "Available"
                      : "None"}
              </span>
            </p>
          )}
          <LimitResets
            key={signIn}
            runner={runner}
            runtime={runtime}
            data={data}
            spending={spending}
            setSpending={setSpending}
            // What the server shows now, a reset spent since the last read: the runtime is read on Refresh.
            onSettled={() => {
              updateSummary();
              void queries.invalidateQueries({ queryKey });
            }}
            now={now}
          />
        </>
      )}
      {data !== undefined && (
        <p className={`mt-3 ${NOTE}`}>
          Read <time dateTime={data.read_at}>{readAgo(data.read_at, now)}, {formatTime(data.read_at, now)}</time>
        </p>
      )}
      {data?.refresh_failed !== undefined && (
        <p role="status" className="mt-1 text-xs text-amber-800 dark:text-amber-300">
          The last refresh ({readAgo(data.refresh_failed.at, now)}) read nothing new: {data.refresh_failed.reason}
        </p>
      )}
    </article>
  );
}

function UsageWindow({ window, now }: { readonly window: RuntimeUsageWindowDto; readonly now: Date }) {
  const level = usageLevel(window.used_ratio);
  const note = resetNote(window, now, (iso) => formatTime(iso, now));
  const percent = percentUsed(window.used_ratio);
  return (
    <li>
      <div className="flex items-baseline justify-between gap-2 text-sm">
        <span className="min-w-0 font-medium wrap-anywhere text-ink-700 dark:text-ink-300">{window.label}</span>
        <span className={`shrink-0 font-semibold tabular-nums ${level === "full" ? "text-rose-700 dark:text-rose-400" : level === "high" ? "text-amber-800 dark:text-amber-300" : ""}`}>{percent} <span className="text-xs font-normal">used</span></span>
      </div>
      <div
        role="meter"
        aria-label={window.label}
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={window.used_ratio * 100}
        aria-valuetext={`${percent} used`}
        className="mt-1.5 h-2 overflow-hidden rounded-sm bg-ink-100 dark:bg-ink-800"
      >
        <div className={`h-full rounded-sm ${BAR[level]}`} style={{ width: `${Math.min(100, Math.max(0, window.used_ratio * 100))}%` }} />
      </div>
      {note !== undefined && <p className={`mt-1 ${NOTE}`}>{note}</p>}
    </li>
  );
}

/**
 * The limit resets the account holds, and for its owner the means to spend one. An attempt is named by a key kept
 * until its outcome is known: trying again uses the same key, so the runtime cannot spend a second reset for it.
 */
function LimitResets({
  runner,
  runtime,
  data,
  spending,
  setSpending,
  onSettled,
  now,
}: {
  readonly runner: RunnerDto;
  readonly runtime: string;
  readonly data: RuntimeUsageResponse;
  readonly spending: boolean;
  setSpending(spending: boolean): void;
  onSettled(): void;
  readonly now: Date;
}) {
  const { api } = useSession();
  const [pending, setPending] = useState(() => pendingResetKey(runner.id, runtime));
  const [confirming, setConfirming] = useState(false);
  const [said, setSaid] = useState<{ readonly text: string; readonly settled: boolean } | undefined>(undefined);
  const usage = data.usage;
  const count = usage.status === "available" ? (usage.limit_resets?.available ?? 0) : 0;
  const held = heldResets(usage);
  const name = runtimeName(runtime);

  const remember = (key: string | undefined): void => {
    keepPendingResetKey(runner.id, runtime, key);
    setPending(key);
  };

  const spend = async (): Promise<void> => {
    const key = pending ?? randomUuid();
    remember(key);
    setConfirming(false);
    setSpending(true);
    try {
      const result: LimitResetResponse = await api.spendLimitReset(runner.id, runtime, { idempotency_key: key });
      if (result.settled) remember(undefined);
      setSaid({ text: result.message, settled: result.settled });
      if (result.settled) onSettled();
    } catch (error) {
      // Refused before anything was sent: the attempt is over. Otherwise its outcome is not known, and the key stays.
      const refused = error instanceof ApiError && [400, 403, 404, 409].includes(error.status);
      if (refused) remember(undefined);
      setSaid({
        text: refused
          ? messageOf(error)
          : `${messageOf(error)} It is not known whether a reset was spent. Try again to find out: the same attempt cannot spend a second one.`,
        settled: refused,
      });
    } finally {
      setSpending(false);
    }
  };

  if (count === 0 && data.redeem_note === undefined && pending === undefined && said === undefined) return null;
  return (
    <div className="mt-3 border-t border-ink-100 pt-2.5 dark:border-ink-800">
      {count > 0 && (
        <>
          <p className="flex justify-between gap-2 text-sm">
            <span className="text-ink-600 dark:text-ink-400">Limit resets</span>
            <span className="font-medium tabular-nums">{count}</span>
          </p>
          {held.length > 0 && (
            <ul className={`mt-0.5 space-y-0.5 ${NOTE}`}>
              {held.map((reset) => {
                const expires = upcoming(reset.expires_at, now);
                return (
                  <li key={reset.id} className="break-words">
                    {reset.title ?? "Limit reset"}
                    {expires === undefined ? "" : `, to use by ${formatTime(expires.toISOString(), now)}`}
                  </li>
                );
              })}
            </ul>
          )}
        </>
      )}
      {data.redeem_note !== undefined && <p className={`mt-1 ${NOTE}`}>{data.redeem_note}</p>}

      {said !== undefined && (
        <p role="status" className={`mt-2 text-sm break-words ${said.settled ? "text-ink-700 dark:text-ink-300" : "text-amber-800 dark:text-amber-300"}`}>
          {said.text}
        </p>
      )}

      {pending !== undefined ? (
        <div className="mt-2 flex flex-wrap items-center gap-2">
          {said === undefined && <p className="text-sm text-amber-800 dark:text-amber-300">An earlier attempt to spend a reset here has no known outcome.</p>}
          <button type="button" className={OUTLINE_BUTTON} onClick={() => void spend()} disabled={spending}>
            {spending ? "Asking…" : "Try that attempt again"}
          </button>
        </div>
      ) : confirming ? (
        <div className="mt-2 rounded-md bg-ink-50 p-2.5 ring-1 ring-ink-200 ring-inset dark:bg-ink-900/60 dark:ring-ink-800">
          <p className="text-sm">
            Spend a limit reset now? {name} resets this account's usage limits, and the reset is used up. The account holds {resetCount(count)}.
          </p>
          <div className="mt-2 flex gap-2">
            <button type="button" className={DANGER_BUTTON} onClick={() => void spend()} disabled={spending}>
              Spend a reset
            </button>
            <button type="button" className={QUIET_BUTTON} onClick={() => setConfirming(false)}>
              Cancel
            </button>
          </div>
        </div>
      ) : (
        data.can_redeem && (
          <button type="button" className={`${OUTLINE_BUTTON} mt-2`} onClick={() => setConfirming(true)} disabled={spending || !runner.online}>
            {spending ? "Spending…" : "Use a reset"}
          </button>
        )
      )}
    </div>
  );
}
