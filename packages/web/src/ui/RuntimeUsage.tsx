import { CancelledError, skipToken, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useRef, useState, type ReactNode } from "react";

import type {
  CredentialLimitDto,
  LimitResetResponse,
  RunnerDto,
  RunnersResponse,
  RuntimeUsageResponse,
  RuntimeUsageWindowDto,
} from "@pier/shared/protocol";
import { SWITCHABLE_RUNTIMES } from "@pier/shared/protocol";
import { ALERT, ALERT_TEXT, CHIP, DANGER_BUTTON, METER_FILL, OUTLINE_BUTTON, QUIET_BUTTON, TONE, INSET, PANEL } from "@pier/design/bits";
import { reportFailure } from "@pier/design/kit";

import { ApiError } from "../api/client.ts";
import { runtimeName } from "../agents/agentDetails.ts";
import {
  balanceText,
  heldResets,
  keepPendingReset,
  pendingReset,
  percentUsed,
  randomUuid,
  readAgo,
  resetBody,
  resetCount,
  resetNote,
  upcoming,
  usageLevel,
  type ResetAttempt,
} from "../agents/runtimeUsage.ts";
import { accountInUse, listedSignedOut, needsSignIn, usageCards } from "../agents/runtimeLogin.ts";
import { RuntimeIcon } from "./RuntimeIcon.tsx";
import { serverClock } from "../serverClock.ts";
import { formatTime } from "../time.ts";
import { RuntimeAccounts } from "./RuntimeAccounts.tsx";
import { RuntimeSignIn } from "./RuntimeSignIn.tsx";
import { LimitNotice } from "./Runs.tsx";
import { COMPUTERS_QUERY, messageOf, useNow, useSession } from "./session.ts";
import { useRuntimeSignIn } from "./useRuntimeSignIn.ts";

const NOTE = "text-xs text-ink-500 dark:text-ink-400";
/** Longer than what a card read is kept once it is closed, which is five minutes from its last read. */
const REFUSED_KEPT_MS = 15 * 60_000;
/** What became of an attempt to spend a reset, known or not. */
const SAID = { settled: "text-ink-700 dark:text-ink-300", open: "text-amber-800 dark:text-amber-300" } as const;

/**
 * A card for each runtime on the computer: what it reported when last read, read again only on Refresh. `limits` are
 * the accounts that wait for a limit, from the Runs, which the server announces each change of.
 */
export function RuntimeUsage({ runner, limits }: { readonly runner: RunnerDto; readonly limits: readonly CredentialLimitDto[] }) {
  const runtimes = usageCards(runner);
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
  // Why the server refused to spend a reset, and when what the card showed then had come. The account may be another:
  // until the card is read again, no reset is spent on the one it shows. Kept beside what was read, which a card that is
  // closed and opened again shows too.
  const refusedKey = ["runtime-reset-refused", runner.id, runtime];
  const refused =
    useQuery<{ readonly reason: string; readonly shownAt: number | undefined } | null>({
      queryKey: refusedKey,
      queryFn: skipToken,
      gcTime: REFUSED_KEPT_MS,
    }).data ?? undefined;
  // Counts the times the sign-in changed or may have: an attempt to spend a reset begun before is not retried on the
  // account there is now, here or on the server (T-749).
  const [signIn, setSignIn] = useState(0);
  const moved = (first = false): void => {
    keepPendingReset(runner.id, runtime, undefined);
    setSignIn((count) => count + 1);
    // What was read may be of the account before, also when the switch could not be checked: it is read anew, and an
    // answer still to come is dropped. At a first look it is most likely of the account there is now: it stays meanwhile.
    void (first ? queries.cancelQueries({ queryKey }).then(() => queries.invalidateQueries({ queryKey })) : queries.resetQueries({ queryKey })).then(updateSummary);
  };
  const byCode = useRuntimeSignIn(runner, runtime, moved);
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
      // Under the card's own key, so that this too is dropped once the account may be another, also when the card was
      // closed and opened again meanwhile.
      const fresh = await queries.fetchQuery({
        queryKey: [...queryKey, "refresh"],
        queryFn: () => api.runtimeUsage(runner.id, runtime, true),
        staleTime: 0,
        gcTime: 0,
        retry: false,
        networkMode: "always",
      });
      show(fresh);
    } catch (error) {
      if (!(error instanceof CancelledError)) reportFailure(`${name}'s usage was not read again`, messageOf(error));
    } finally {
      setRefreshing(false);
    }
  };

  // What the server shows now, after a reset was spent or refused: the runtime itself is read on Refresh.
  const askAgain = (): void => {
    updateSummary();
    void queries.invalidateQueries({ queryKey });
  };

  const data = usage.data;
  // Since when the computer's list has said here that the runtime is signed in nowhere (agents/runtimeLogin.ts).
  const listedOut = listedSignedOut(runner.runtimes?.[runtime]);
  const [listedSince, setListedSince] = useState(() => (listedOut ? serverClock.now() : undefined));
  if (listedOut !== (listedSince !== undefined)) setListedSince(listedOut ? serverClock.now() : undefined);
  const account = accountInUse(data, listedSince);
  // The server answers a refresh that read nothing with the last read, and says so.
  const outdated = refused !== undefined && (data === undefined || data.refresh_failed !== undefined || refused.shownAt === usage.dataUpdatedAt);
  const refusal = refused !== undefined && (
    <p role="status" className={`mt-2 text-sm break-words ${SAID.settled}`}>
      {refused.reason}{" "}
      {!outdated
        ? account !== undefined && "Check the account shown above before you spend a reset."
        : usage.isFetching || refreshing
          ? `Reading ${name}'s account again…`
          : `Couldn't read the current ${name} account. Select Refresh to try again.`}
    </p>
  );
  return (
    <article aria-label={`${name} usage`} className={`${PANEL} min-w-0 p-3`}>
      <header className="flex flex-wrap items-center gap-x-2 gap-y-1">
        <h3 className="flex min-w-0 items-center gap-1.5 text-sm font-semibold">
          <RuntimeIcon runtime={runtime} className="size-4" />
          <span className="truncate">{name}</span>
        </h3>
        {data?.usage.status === "available" && data.usage.plan !== undefined && <span className={`${CHIP} ${TONE.neutral} max-w-full wrap-anywhere`}>{data.usage.plan}</span>}
        {data?.usage.status === "available" && data.usage.rate_limited && <span className={`${CHIP} ${TONE.amber}`}>Rate limited</span>}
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
      {account !== undefined && <p className={`wrap-anywhere ${NOTE}`}>{account}</p>}
      {/* Another account: what was read of the old one is not shown again, and the new one is read on the next look. */}
      {byCode.offered ? (
        <RuntimeSignIn runner={runner} runtime={runtime} signIn={byCode} inUse={account} signedOut={needsSignIn(data, listedSince)} held={spending} />
      ) : (
        switchable && <RuntimeAccounts runner={runner} runtime={runtime} onMoved={() => moved()} />
      )}
      {limit !== undefined && Date.parse(limit.until) > now.getTime() && <LimitNotice limit={limit} className="mt-2" />}

      {data === undefined ? (
        usage.error === null ? (
          <p className={`mt-2 ${NOTE}`}>Reading {name} on {runner.name}…</p>
        ) : (
          <p className={`mt-2 ${ALERT}`}>{messageOf(usage.error)}</p>
        )
      ) : data.usage.status !== "available" ? (
        // That it must be signed in is no news while it is being signed in, here and after a refresh below.
        !(byCode.underWay && data.usage.status === "reauth_required") && (
          <p className={`mt-2 text-sm break-words ${data.usage.status === "reauth_required" ? "text-amber-800 dark:text-amber-300" : "text-ink-600 dark:text-ink-400"}`}>
            {data.usage.reason}
          </p>
        )
      ) : (
        <>
          {data.usage.windows.length === 0 ? (
            <p className={`mt-2 ${NOTE}`}>{name} reported no usage limits.</p>
          ) : (
            <ul className="mt-3 space-y-3 border-t border-hairline pt-3">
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
            signingIn={byCode.underWay}
            movedSince={byCode.movedSince}
            setSpending={setSpending}
            onSettled={askAgain}
            refusal={refusal}
            outdated={outdated}
            onRefused={(reason) => {
              queries.setQueryData(refusedKey, reason === undefined ? null : { reason, shownAt: queries.getQueryState(queryKey)?.dataUpdatedAt });
              if (reason === undefined) return;
              // It may be for a sign-in from elsewhere, which would else call off the next attempt too.
              byCode.askAgain();
              askAgain();
            }}
            now={now}
          />
        </>
      )}
      {/* The account there is now may have no usage to show: why nothing was spent is still told. */}
      {data?.usage.status !== "available" && refusal}
      {data !== undefined && (
        <p className={`mt-3 ${NOTE}`}>
          Read <time dateTime={data.read_at}>{readAgo(data.read_at, now)}, {formatTime(data.read_at, now)}</time>
        </p>
      )}
      {data?.refresh_failed !== undefined && (
        <p role="status" className="mt-1 text-xs text-amber-800 dark:text-amber-300">
          The last refresh ({readAgo(data.refresh_failed.at, now)}) read nothing new
          {byCode.underWay && data.refresh_failed.status === "reauth_required" ? "." : `: ${data.refresh_failed.reason}`}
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
        <span className={`shrink-0 font-semibold tabular-nums ${level === "normal" ? "" : ALERT_TEXT}`}>{percent} <span className="text-xs font-normal">used</span></span>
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
        <div className={`h-full rounded-sm ${METER_FILL[level]}`} style={{ width: `${Math.min(100, Math.max(0, window.used_ratio * 100))}%` }} />
      </div>
      {note !== undefined && <p className={`mt-1 ${NOTE}`}>{note}</p>}
    </li>
  );
}

/**
 * The limit resets the account holds, and for its owner the means to spend one. An attempt is named by a key kept
 * until its outcome is known: trying again uses the same key, so the runtime cannot spend a second reset for it. It
 * also names the account the owner saw when they were asked to confirm, and the server refuses it on another.
 */
function LimitResets({
  runner,
  runtime,
  data,
  spending,
  signingIn,
  movedSince,
  setSpending,
  onSettled,
  refusal,
  outdated,
  onRefused,
  now,
}: {
  readonly runner: RunnerDto;
  readonly runtime: string;
  readonly data: RuntimeUsageResponse;
  readonly spending: boolean;
  /** The runtime is being signed in: whose reset it would be is not known. */
  readonly signingIn: boolean;
  /** Asks whether the account may be another than the one shown. */
  movedSince(): Promise<boolean>;
  setSpending(spending: boolean): void;
  onSettled(): void;
  /** Why the server refused the last attempt, to show here. */
  readonly refusal: ReactNode;
  /** It did, and the card has not been read again since. */
  readonly outdated: boolean;
  /** Told the reason, and nothing once the owner begins anew. */
  onRefused(reason: string | undefined): void;
  readonly now: Date;
}) {
  const { api } = useSession();
  const [pending, setPending] = useState(() => pendingReset(runner.id, runtime));
  /** The owner is asked to confirm, on the usage of this account. */
  const [confirming, setConfirming] = useState<Pick<ResetAttempt, "accountRef"> | undefined>(undefined);
  const [said, setSaid] = useState<{ readonly text: string; readonly settled: boolean } | undefined>(undefined);
  const usage = data.usage;
  const count = usage.status === "available" ? (usage.limit_resets?.available ?? 0) : 0;
  const held = heldResets(usage);
  const name = runtimeName(runtime);

  // Asked about one account, they do not answer for another that the card shows since.
  if (confirming !== undefined && (!data.can_redeem || confirming.accountRef !== data.account_ref)) setConfirming(undefined);

  const remember = (attempt: ResetAttempt | undefined): void => {
    keepPendingReset(runner.id, runtime, attempt);
    setPending(attempt);
  };

  // While it is asked whether one may be spent, nothing has been sent: that is called off when the account may be
  // another, or the card is closed, and not taken up again by the answer.
  const checking = useRef(false);
  const callOff = (): void => {
    if (!checking.current) return;
    checking.current = false;
    setSpending(false);
    reportFailure("No reset was spent", `${name} on ${runner.name} may be on another account now, or its card was closed. Look at the card again first.`);
  };
  useEffect(() => callOff, []);

  const spend = async (attempt: ResetAttempt): Promise<void> => {
    setConfirming(undefined);
    setSpending(true);
    // A reset goes to whichever account the runtime is on: not to one the reader has not seen here. The card then
    // reads it anew.
    checking.current = true;
    try {
      if (await movedSince()) return callOff();
    } catch (error) {
      if (!checking.current) return;
      checking.current = false;
      setSpending(false);
      return setSaid({ text: `${messageOf(error)} No reset was spent just now.`, settled: false });
    }
    if (!checking.current) return;
    checking.current = false;
    remember(attempt);
    try {
      const result: LimitResetResponse = await api.spendLimitReset(runner.id, runtime, resetBody(attempt));
      if (result.settled) remember(undefined);
      setSaid({ text: result.message, settled: result.settled });
      if (result.settled) onSettled();
    } catch (error) {
      // Refused before anything was sent: the attempt is over. Otherwise its outcome is not known, and the key stays.
      const refused = error instanceof ApiError && [400, 403, 404, 409].includes(error.status);
      if (refused) remember(undefined);
      if (refused && error.status === 409) {
        setSaid(undefined);
        return onRefused(messageOf(error));
      }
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

  if (count === 0 && data.redeem_note === undefined && pending === undefined && said === undefined && !refusal) return null;
  return (
    <div className="mt-3 border-t border-hairline pt-2.5">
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
        <p role="status" className={`mt-2 text-sm break-words ${said.settled ? SAID.settled : SAID.open}`}>
          {said.text}
        </p>
      )}
      {refusal}

      {pending !== undefined ? (
        <div className="mt-2 flex flex-wrap items-center gap-2">
          {said === undefined && <p className="text-sm text-amber-800 dark:text-amber-300">An earlier attempt to spend a reset here has no known outcome.</p>}
          <button type="button" className={OUTLINE_BUTTON} onClick={() => void spend(pending)} disabled={spending || signingIn || outdated}>
            {spending ? "Asking…" : "Try that attempt again"}
          </button>
        </div>
      ) : confirming !== undefined ? (
        <div className={`${INSET} mt-2 p-2.5`}>
          <p className="text-sm">
            Spend a limit reset now? {name} resets this account's usage limits, and the reset is used up. The account holds {resetCount(count)}.
          </p>
          <div className="mt-2 flex gap-2">
            <button type="button" className={DANGER_BUTTON} onClick={() => void spend({ key: randomUuid(), ...confirming })} disabled={spending || signingIn}>
              Spend a reset
            </button>
            <button type="button" className={QUIET_BUTTON} onClick={() => setConfirming(undefined)}>
              Cancel
            </button>
          </div>
        </div>
      ) : (
        data.can_redeem && (
          <button
            type="button"
            className={`${OUTLINE_BUTTON} mt-2`}
            onClick={() => {
              onRefused(undefined);
              setConfirming({ accountRef: data.account_ref });
            }}
            disabled={spending || signingIn || outdated || !runner.online}
          >
            {spending ? "Spending…" : "Use a reset"}
          </button>
        )
      )}
      {signingIn && data.can_redeem && <p className={`mt-1 ${NOTE}`}>Not while {name} is being signed in.</p>}
    </div>
  );
}
