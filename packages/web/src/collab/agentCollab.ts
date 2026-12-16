/**
 * The Collab tab of an agent's details (T-809): one agent's dealings with the reader, or with everyone, from what
 * `GET /api/collab` returned for the collaboration map. It counts nothing the map does not.
 */

import { COLLAB_KINDS, type CollabEdgeDto, type CollabKind } from "@pier/shared/protocol";

import { COLLAB_PERIODS, DEFAULT_COLLAB_PERIOD, totalOf, type CollabPeriod } from "./graph.ts";

/** Whose dealings with the agent the tab shows: the reader's only, or everyone's. */
export const AGENT_COLLAB_SCOPES = ["me", "all"] as const;
export type AgentCollabScope = (typeof AGENT_COLLAB_SCOPES)[number];
export const AGENT_COLLAB_SCOPE_LABEL: Record<AgentCollabScope, string> = { me: "With me", all: "Everyone" };

export interface AgentCollabChoice {
  readonly scope: AgentCollabScope;
  readonly period: CollabPeriod;
}

const STORAGE_KEY = "pier.agentCollab";
const DEFAULT_CHOICE: AgentCollabChoice = { scope: "me", period: DEFAULT_COLLAB_PERIOD };

/** What the tab showed last in this browser, for every agent alike. */
export function loadAgentCollabChoice(storage: Pick<Storage, "getItem"> | undefined = globalThis.localStorage): AgentCollabChoice {
  try {
    const saved: unknown = JSON.parse(storage?.getItem(STORAGE_KEY) ?? "null");
    if (typeof saved !== "object" || saved === null) return DEFAULT_CHOICE;
    const { scope, period } = saved as Record<string, unknown>;
    return {
      scope: AGENT_COLLAB_SCOPES.find((each) => each === scope) ?? DEFAULT_CHOICE.scope,
      period: COLLAB_PERIODS.find((each) => each === period) ?? DEFAULT_CHOICE.period,
    };
  } catch {
    return DEFAULT_CHOICE;
  }
}

export function saveAgentCollabChoice(choice: AgentCollabChoice, storage: Pick<Storage, "setItem"> | undefined = globalThis.localStorage): void {
  try {
    storage?.setItem(STORAGE_KEY, JSON.stringify(choice));
  } catch {
    // The choice still holds until the page closes if the browser denies storage.
  }
}

/** The two directions between the agent and one partner. A direction with nothing in the period is absent. */
export interface Pair {
  readonly out: CollabEdgeDto | undefined;
  readonly in: CollabEdgeDto | undefined;
}

export function pairOf(agent: string, partner: string, edges: readonly CollabEdgeDto[]): Pair {
  return {
    out: edges.find((edge) => edge.from === agent && edge.to === partner),
    in: edges.find((edge) => edge.from === partner && edge.to === agent),
  };
}

export interface CollabPartner {
  readonly handle: string;
  /** How many times the agent reached them. */
  readonly out: number;
  /** How many times they reached the agent. */
  readonly in: number;
  /** Their asks to the agent, and the agent's to them, still waiting. */
  readonly open: number;
}

/** Everyone the agent dealt with either way, the most first. */
export function partnersOf(agent: string, edges: readonly CollabEdgeDto[]): CollabPartner[] {
  const byHandle = new Map<string, { out: number; in: number; open: number }>();
  const of = (handle: string) => {
    let partner = byHandle.get(handle);
    if (partner === undefined) {
      partner = { out: 0, in: 0, open: 0 };
      byHandle.set(handle, partner);
    }
    return partner;
  };
  for (const edge of edges) {
    if (edge.from === edge.to) continue;
    if (edge.from === agent) {
      const partner = of(edge.to);
      partner.out += totalOf(edge);
      partner.open += edge.ask_open;
    } else if (edge.to === agent) {
      const partner = of(edge.from);
      partner.in += totalOf(edge);
      partner.open += edge.ask_open;
    }
  }
  return [...byHandle]
    .map(([handle, counts]) => ({ handle, ...counts }))
    .toSorted((a, b) => b.out + b.in - (a.out + a.in) || a.handle.localeCompare(b.handle));
}

/** The kinds a direction holds, in the map's order, leaving out what is none. */
export function kindsOf(edge: CollabEdgeDto | undefined): { readonly kind: CollabKind; readonly count: number }[] {
  if (edge === undefined) return [];
  return COLLAB_KINDS.filter((kind) => edge[kind] > 0).map((kind) => ({ kind, count: edge[kind] }));
}
