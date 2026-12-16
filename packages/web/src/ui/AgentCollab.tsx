import { useMemo, useState } from "react";

import type { CollabEdgeDto, CollabKind, CollabResponse } from "@pier/shared/protocol";

import { exactCount } from "../agents/agentDetails.ts";
import {
  AGENT_COLLAB_SCOPE_LABEL,
  AGENT_COLLAB_SCOPES,
  kindsOf,
  loadAgentCollabChoice,
  pairOf,
  partnersOf,
  saveAgentCollabChoice,
  type AgentCollabChoice,
} from "../collab/agentCollab.ts";
import { COLLAB_PERIODS, describeCounts, PERIOD_LABEL, sinceOf, totalOf, type CollabPeriod } from "../collab/graph.ts";
import { duration } from "../collab/network.ts";
import { hashForCollab } from "../routes.ts";
import { ALERT, Avatar, EMPTY_LIST, formatTime, Icon, LINK, QUIET_BUTTON } from "./bits.tsx";
import { CollabItemList, KIND_LABEL } from "./CollabItems.tsx";
import { Segmented } from "./Segmented.tsx";
import { messageOf, useActors, useCollab, useDisplayTimeZone, useSession } from "./session.ts";

const NOTE = "text-xs text-ink-500 dark:text-ink-400";
const TEAL = "text-teal-700 dark:text-teal-300";
const RED = "text-signal-700 dark:text-signal-300";
const IN_PERIOD: Record<CollabPeriod, string> = { today: "today", "7d": "in the last 7 days", "30d": "in the last 30 days" };

/** The Collab tab of an agent's details (T-809): its dealings with the reader, or with everyone, over a period. */
export function AgentCollab({ handle }: { readonly handle: string }) {
  const [choice, setChoice] = useState(() => loadAgentCollabChoice());
  const [partner, setPartner] = useState<string>();
  const { effective: timeZone } = useDisplayTimeZone();
  const [asOf, setAsOf] = useState(() => Date.now());
  const since = useMemo(() => sinceOf(choice.period, new Date(asOf), timeZone).toISOString(), [choice.period, asOf, timeZone]);
  const collab = useCollab(since, asOf);
  const data = collab.data;
  const { me } = useSession();
  const change = (next: AgentCollabChoice): void => {
    setChoice(next);
    saveAgentCollabChoice(next);
  };

  return (
    <section aria-label={`Collab of @${handle}`} className="px-4 py-3">
      <div className="flex flex-wrap items-center gap-2">
        <Segmented
          label="Whose dealings"
          options={AGENT_COLLAB_SCOPES}
          labels={AGENT_COLLAB_SCOPE_LABEL}
          value={choice.scope}
          onChange={(scope) => {
            setPartner(undefined);
            change({ ...choice, scope });
          }}
        />
        <Segmented
          label="Period"
          options={COLLAB_PERIODS}
          labels={PERIOD_LABEL}
          value={choice.period}
          onChange={(period) => {
            setAsOf(Date.now());
            change({ ...choice, period });
          }}
        />
      </div>
      <div className={`mt-2 flex flex-wrap items-center gap-x-2 ${NOTE}`}>
        {data !== undefined && <span>as of {formatTime(data.until, new Date(), timeZone)}</span>}
        <button type="button" className={`${QUIET_BUTTON} -ml-2 text-xs`} disabled={collab.isFetching} onClick={() => setAsOf(Date.now())}>
          {collab.isFetching ? "Loading…" : "Refresh"}
        </button>
        <a className={`ml-auto ${LINK}`} href={hashForCollab(choice.period)}>
          Open the Collab map
        </a>
      </div>
      {data === undefined ? (
        collab.error === null ? (
          <p className="mt-3 text-sm text-ink-500">Loading…</p>
        ) : (
          <p role="alert" className={`mt-3 ${ALERT}`}>
            {messageOf(collab.error)}
          </p>
        )
      ) : choice.scope === "me" ? (
        <Pair key={`${me.handle} ${data.since}`} data={data} agent={handle} partner={me.handle} me={me.handle} period={choice.period} />
      ) : partner === undefined ? (
        <Partners data={data} agent={handle} me={me.handle} period={choice.period} onSelect={setPartner} />
      ) : (
        <>
          <button type="button" className={`${QUIET_BUTTON} mt-3 -ml-2`} onClick={() => setPartner(undefined)}>
            <Icon name="back" className="size-3.5" />
            Everyone
          </button>
          <Pair key={`${partner} ${data.since}`} data={data} agent={handle} partner={partner} me={me.handle} period={choice.period} />
        </>
      )}
      <p className={`mt-4 ${NOTE}`}>Counted as on the Collab map: each recipient once per message, DMs without mentions, asks including reviews and approval requests.</p>
    </section>
  );
}

const nameOf = (handle: string, me: string): string => (handle === me ? "you" : `@${handle}`);

function Partners({
  data,
  agent,
  me,
  period,
  onSelect,
}: {
  readonly data: CollabResponse;
  readonly agent: string;
  readonly me: string;
  readonly period: CollabPeriod;
  onSelect(partner: string): void;
}) {
  const partners = useMemo(() => partnersOf(agent, data.edges), [agent, data.edges]);
  const roster = useActors().data?.actors;
  if (partners.length === 0) {
    return <p className={`mt-3 ${EMPTY_LIST}`}>Nobody reached @{agent}, and @{agent} reached nobody, {IN_PERIOD[period]}.</p>;
  }
  const max = Math.max(...partners.map((each) => each.out + each.in));
  return (
    <section aria-label={`Who @${agent} dealt with`} className="mt-3">
      <h3 className="flex items-baseline justify-between text-sm font-semibold">
        Dealt with <span className={`font-normal ${NOTE}`}>{exactCount(partners.length)} {partners.length === 1 ? "partner" : "partners"}</span>
      </h3>
      <ol className="mt-2 divide-y divide-ink-100 rounded-xl border border-ink-200 bg-white dark:divide-ink-800 dark:border-ink-800 dark:bg-ink-950/60">
        {partners.map((each) => {
          const actor = data.actors.find((one) => one.handle === each.handle);
          const seed = roster?.find((one) => one.handle === each.handle)?.avatar_seed;
          return (
            <li key={each.handle}>
              <button
                type="button"
                className="block w-full px-3 py-2.5 text-left tabular-nums pointer-coarse:min-h-11 hover:bg-ink-50 focus-visible:bg-ink-50 dark:hover:bg-ink-900/60 dark:focus-visible:bg-ink-900/60"
                onClick={() => onSelect(each.handle)}
              >
                <span className="flex min-w-0 items-center gap-2 text-sm">
                  <Avatar handle={each.handle} agent={actor?.kind === "agent"} seed={seed} size="tiny" />
                  <span className="min-w-0 flex-1 font-medium wrap-anywhere">
                    @{each.handle}
                    {each.handle === me && <span className={`ml-1 font-normal ${NOTE}`}>(you)</span>}
                  </span>
                  <span className="shrink-0 font-semibold">{exactCount(each.out + each.in)}</span>
                </span>
                <span aria-hidden="true" className="my-1.5 flex h-1 overflow-hidden rounded-full bg-ink-100 dark:bg-ink-800">
                  <span className="block h-full bg-sky-700 dark:bg-sky-500" style={{ width: `${each.out / max * 100}%` }} />
                  <span className="block h-full bg-teal-500 dark:bg-teal-400" style={{ width: `${each.in / max * 100}%` }} />
                </span>
                <span className={`flex flex-wrap gap-x-3 ${NOTE}`}>
                  <span>
                    <span className="text-sky-700 dark:text-sky-400">@{agent} →</span> {exactCount(each.out)}
                  </span>
                  <span>
                    <span className="text-teal-700 dark:text-teal-400">→ @{agent}</span> {exactCount(each.in)}
                  </span>
                  {each.open > 0 && (
                    <span className={`ml-auto flex items-center gap-1 font-semibold ${RED}`}>
                      <Icon name="clock" className="size-3.5" />
                      {each.open} waiting
                    </span>
                  )}
                </span>
              </button>
            </li>
          );
        })}
      </ol>
    </section>
  );
}

type Way = "out" | "in";

/** Both directions between the agent and one partner, and the items of the one chosen. */
function Pair({
  data,
  agent,
  partner,
  me,
  period,
}: {
  readonly data: CollabResponse;
  readonly agent: string;
  readonly partner: string;
  readonly me: string;
  readonly period: CollabPeriod;
}) {
  const pair = pairOf(agent, partner, data.edges);
  const [way, setWay] = useState<Way>(() => (pair.out !== undefined || pair.in === undefined ? "out" : "in"));
  const [kind, setKind] = useState<CollabKind>();
  if (pair.out === undefined && pair.in === undefined) {
    return (
      <p className={`mt-3 ${EMPTY_LIST}`}>
        No mentions, DMs, Tasks or asks between @{agent} and {nameOf(partner, me)} {IN_PERIOD[period]}.
      </p>
    );
  }
  const edge = pair[way];
  const ends = (each: Way) => (each === "out" ? { from: agent, to: partner } : { from: partner, to: agent });
  const choose = (next: Way): void => {
    setWay(next);
    setKind(undefined);
  };
  const kinds = kindsOf(edge);
  return (
    <section aria-label={`@${agent} and ${nameOf(partner, me)}`} className="mt-3">
      <div className="grid grid-cols-2 gap-2">
        {(["out", "in"] as const).map((each) => (
          <Direction
            key={each}
            edge={pair[each]}
            until={data.until}
            label={each === "out" ? `@${agent} → ${nameOf(partner, me)}` : `${nameOf(partner, me)} → @${agent}`}
            selected={each === way}
            onChoose={() => choose(each)}
          />
        ))}
      </div>
      {edge === undefined ? (
        <p className={`mt-3 ${EMPTY_LIST}`}>Nothing this way {IN_PERIOD[period]}.</p>
      ) : (
        <>
          {kinds.length > 1 && (
            <div className="mt-3">
              <Segmented
                label="Kind"
                options={["all", ...kinds.map((each) => each.kind)] as (CollabKind | "all")[]}
                labels={{
                  all: `All ${totalOf(edge)}`,
                  ...Object.fromEntries(kinds.map((each) => [each.kind, `${KIND_LABEL[each.kind]} ${each.count}`])),
                } as Record<CollabKind | "all", string>}
                value={kind ?? "all"}
                onChange={(next) => setKind(next === "all" ? undefined : next)}
              />
            </div>
          )}
          <CollabItemList since={data.since} until={data.until} {...ends(way)} kind={kind} />
        </>
      )}
    </section>
  );
}

function Direction({
  edge,
  until,
  label,
  selected,
  onChoose,
}: {
  readonly edge: CollabEdgeDto | undefined;
  readonly until: string;
  readonly label: string;
  readonly selected: boolean;
  onChoose(): void;
}) {
  return (
    <button
      type="button"
      aria-pressed={selected}
      onClick={onChoose}
      className={`flex min-w-0 flex-col items-start justify-start rounded-xl border px-3 py-2.5 text-left tabular-nums transition-colors ${
        selected
          ? "border-ink-300 bg-ink-50 ring-1 ring-ink-300 dark:border-ink-600 dark:bg-ink-900 dark:ring-ink-600"
          : "border-ink-200 bg-white hover:bg-ink-50 dark:border-ink-800 dark:bg-ink-950/60 dark:hover:bg-ink-900/60"
      }`}
    >
      <span className={`block w-full truncate ${NOTE}`}>{label}</span>
      <span className="block text-xl font-bold tracking-tight">{exactCount(edge === undefined ? 0 : totalOf(edge))}</span>
      <span className={`block wrap-anywhere ${NOTE}`}>{edge === undefined ? "nothing" : describeCounts(edge)}</span>
      {edge !== undefined && edge.ask_open > 0 ? (
        <span className={`mt-0.5 flex items-center gap-1 text-xs font-semibold ${RED}`}>
          <Icon name="clock" className="size-3.5" />
          {edge.ask_open} waiting
          {edge.oldest_open_ask && ` · ${duration(Date.parse(until) - Date.parse(edge.oldest_open_ask.at))}`}
        </span>
      ) : edge?.replies ? (
        <span className={`mt-0.5 flex items-center gap-1 text-xs font-semibold ${TEAL}`}>
          <Icon name="backlink" className="size-3.5" />
          {duration(edge.replies.median_ms)} median reply
        </span>
      ) : null}
    </button>
  );
}
