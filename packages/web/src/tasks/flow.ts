/**
 * The words of a Task's Flow view (T-250): who had its next move, for how long, and what happened in between,
 * from `GET /api/tasks/:ref/flow`.
 */

import type { TaskFlowChange, TaskFlowHolder, TaskFlowNodeDto, TaskFlowResponse, TaskFlowStretchDto } from "@pier/shared/protocol";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

/** `<1m`, `4m`, `5h 1m`, `2d 3h`: two units at most. Wall-clock time, nights included. */
export function formatSpan(ms: number): string {
  const span = Math.max(0, ms);
  if (span < MINUTE) return "<1m";
  if (span < HOUR) return `${Math.floor(span / MINUTE)}m`;
  if (span < DAY) {
    const minutes = Math.floor((span % HOUR) / MINUTE);
    return `${Math.floor(span / HOUR)}h${minutes === 0 ? "" : ` ${minutes}m`}`;
  }
  const hours = Math.floor((span % DAY) / HOUR);
  return `${Math.floor(span / DAY)}d${hours === 0 ? "" : ` ${hours}h`}`;
}

/** How long a stretch lasted, or has lasted so far. Never below nothing: events of one moment may come in either order. */
export function spanOf(stretch: TaskFlowStretchDto, now: number): number {
  const to = stretch.to === null ? now : Date.parse(stretch.to);
  return Math.max(0, to - Date.parse(stretch.from));
}

/** Who had the next move, in a stretch's heading. */
export function stretchLabel(holder: TaskFlowHolder): string {
  switch (holder.kind) {
    case "actor":
      return `With @${holder.handle}`;
    case "person":
      return "With a person";
    case "nobody":
      return "Nobody has it";
    case "backlog":
      return "In the backlog";
    case "outside":
      return "Waiting on something outside Pier";
    case "done":
      return "Done";
    case "canceled":
      return "Canceled";
    case "unclear":
      return "Not clear from the record";
  }
}

/** Whose time a stretch is: a closed Task's, or one the record leaves unclear, is nobody's. */
export const countsFor = (holder: TaskFlowHolder): string | undefined =>
  holder.kind === "actor" ? `@${holder.handle}` : holder.kind === "person" ? "a person" : undefined;

/** Total time each one had the next move, most first. */
export function timeByHolder(flow: Pick<TaskFlowResponse, "stretches">, now: number): { readonly who: string; readonly ms: number }[] {
  const totals = new Map<string, number>();
  for (const stretch of flow.stretches) {
    const who = countsFor(stretch.holder);
    if (who !== undefined) totals.set(who, (totals.get(who) ?? 0) + spanOf(stretch, now));
  }
  return [...totals].map(([who, ms]) => ({ who, ms })).toSorted((a, b) => b.ms - a.ms || a.who.localeCompare(b.who));
}

export type NowTone = "waiting" | "working" | "idle" | "closed" | "unclear";

/** The Now card: where the Task is, and since when. */
export function describeNow(
  flow: TaskFlowResponse,
  now: number,
): {
  readonly headline: string;
  readonly detail: string | null;
  readonly tone: NowTone;
} {
  const { current, status } = flow;
  const since = current.since === null ? null : Date.parse(current.since);
  const forSo = since === null ? null : `for ${formatSpan(now - since)}`;
  if (status === "done" || status === "canceled") {
    const took = since === null ? null : `took ${formatSpan(since - Date.parse(flow.created_at))}`;
    return {
      headline: status === "done" ? "Done" : "Canceled",
      detail: took,
      tone: "closed",
    };
  }
  const holder = current.holder;
  const whose = holder.kind === "actor" ? `@${holder.handle}'s` : "a person's";
  // What it needs first is listed under the headline, with titles.
  const detail = forSo;
  switch (status) {
    case "waiting":
      if (current.waiting_on === "external")
        return {
          headline: "Waiting on something outside Pier",
          detail,
          tone: "waiting",
        };
      return {
        headline: `Waiting for ${whose} ${current.waiting_on === "approval" ? "approval" : "answer"}`,
        detail,
        tone: "waiting",
      };
    case "in_progress":
      return {
        headline: holder.kind === "actor" ? `With @${holder.handle}, in progress` : "In progress",
        detail,
        tone: "working",
      };
    case "todo":
      return {
        headline: holder.kind === "actor" ? `With @${holder.handle}, not started` : "Nobody has it",
        detail,
        tone: "idle",
      };
    case "backlog":
      return { headline: "In the backlog", detail, tone: "idle" };
  }
}

/** One line of what an event did, and the words quoted with it. */
export interface ChangeLine {
  readonly text: string;
  readonly quote: string | null;
}

/**
 * What a node says, a line per change. A status change that only follows from another change of the same event
 * (waiting because something was asked, back in progress because it was answered) is not said twice.
 */
export function describeNode(node: TaskFlowNodeDto): ChangeLine[] {
  const asked = node.changes.some((change) => change.kind === "asked");
  const replied = node.changes.some((change) => change.kind === "answered" || change.kind === "decided");
  const lines: ChangeLine[] = [];
  for (const change of node.changes) {
    if (change.kind === "status" && ((asked && change.to === "waiting") || (replied && change.from === "waiting" && change.to === "in_progress")))
      continue;
    lines.push(describeChange(change));
  }
  return lines;
}

const closed = (status: string): boolean => status === "done" || status === "canceled";
const spoken = (status: string): string => status.replace("_", " ");

const line = (text: string, quote: string | null = null): ChangeLine => ({ text, quote });

export function describeChange(change: TaskFlowChange): ChangeLine {
  switch (change.kind) {
    case "created":
      return line(change.assignee === null ? "made it" : `made it for @${change.assignee}`);
    case "assigned":
      return line(change.to === null ? "left it to nobody" : `gave it to @${change.to}`);
    case "took":
      return line(`@${change.who} took it`);
    case "status":
      if (change.to === "done") return line("closed it as done");
      if (change.to === "canceled") return line("canceled it");
      if (closed(change.from)) return line(`reopened it (${spoken(change.to)})`);
      if (change.from === "todo" && change.to === "in_progress") return line("started it");
      return line(`${spoken(change.from)} → ${spoken(change.to)}`);
    case "asked": {
      if (change.waiting_on === "external") return line("waits for something outside Pier", change.note);
      const what = change.waiting_on === "approval" ? "approval" : "an answer";
      return line(`asked ${change.whom === null ? "a person" : `@${change.whom}`} for ${what}`, change.note);
    }
    case "answered":
      return line("answered", change.text);
    case "decided":
      return line(change.decision, change.note);
    case "needs":
      return line(`now needs ${change.tasks.join(", ")} first`);
    case "no_longer_needs":
      return line(`no longer needs ${change.tasks.join(", ")}`);
    case "unblocked":
      return line(`${change.task}, needed first, is done`);
    case "pr":
      return line(
        change.seen === "watching"
          ? `started watching PR ${change.pr}`
          : change.seen === "merged"
            ? `saw PR ${change.pr} merged`
            : `saw PR ${change.pr} closed without merging`,
      );
    case "merged_recorded":
      return line(`recorded as merged: ${change.prs}`);
    case "result":
      return line("result", change.text);
    case "unclear":
      return line("did something the record does not say for sure", change.text);
  }
}

/** The stretches, oldest first, each with the events that happened in it. */
export function groupFlow(flow: Pick<TaskFlowResponse, "nodes" | "stretches">): {
  readonly stretch: TaskFlowStretchDto;
  readonly nodes: readonly TaskFlowNodeDto[];
}[] {
  return flow.stretches.map((stretch, index) => {
    const next = flow.stretches[index + 1]?.from_seq ?? Number.POSITIVE_INFINITY;
    // The first stretch also holds anything said before it.
    const from = index === 0 ? Number.NEGATIVE_INFINITY : stretch.from_seq;
    return {
      stretch,
      nodes: flow.nodes.filter((node) => node.seq >= from && node.seq < next),
    };
  });
}
