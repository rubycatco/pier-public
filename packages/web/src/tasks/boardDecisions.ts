import type { InboxRequest, LinkPrDto, LinksResponse, TaskDto } from "@pier/shared/protocol";
import { requestHeadline } from "../messages/ownerRequests.ts";
import type { TaskCard } from "./board.ts";
import { CITED_LIMIT, citedItems, type CitedItem } from "./decisionContext.ts";
import type { Desk } from "./desk.ts";
import { requestKeyForTask } from "./waitingPrompt.ts";

export type Decision = {
  readonly id: string;
  readonly request: string | null;
  readonly title: string;
} & ({ readonly card: TaskCard } | { readonly message: InboxRequest });

/** Use the existing request order, including message approvals and urgent Tasks. */
export function boardDecisions({ messages, requests }: Pick<Desk, "messages" | "requests">): Decision[] {
  return [
    ...messages.map((entry) => ({ id: entry.message.id, request: entry.message.id, title: requestHeadline(entry.message), message: entry })),
    ...requests.map((card) => ({ id: card.task.ref, request: requestKeyForTask(card.task), title: card.task.title, card })),
  ];
}

export interface DecisionCursor {
  readonly id: string;
  readonly request: string | null;
  readonly index: number;
  readonly askedAgain: boolean;
}

/** New arrivals do not move the reader. When their request leaves, the next takes its place. */
export function decisionCursor(items: readonly Decision[], before: DecisionCursor | undefined, choose?: string): DecisionCursor | undefined {
  const found = items.findIndex((item) => item.id === (choose ?? before?.id));
  const previous = before?.index ?? 0;
  const index = found >= 0 ? found : previous < items.length ? previous : 0;
  const current = items[index];
  if (!current) return undefined;
  const { id, request } = current;
  const same = before?.id === id;
  if (same && before.index === index && before.request === request) return before;
  return { id, request, index, askedAgain: same && (before.askedAgain || before.request !== request) };
}

export function requestSources(task: TaskDto, viewer: string): CitedItem[] {
  const text = [
    task.waiting_note, task.waiting_urgent,
    ...(task.waiting_questions ?? []).flatMap((q) => [q.text, q.detail, ...q.options.flatMap((o) => [o.text, o.detail])]),
    ...(task.waiting_options ?? []).flatMap((o) => [o.text, o.detail]),
  ].join("\n");
  return citedItems(text, task.ref, viewer);
}

/** One more hop catches e.g. the review and the two pull requests linked by the cited instructions. */
export function nestedSources(direct: readonly CitedItem[], messages: readonly string[], own: string, viewer: string) {
  const found = new Map(direct.map((item) => [item.key, item]));
  for (const text of messages) {
    if (found.size >= CITED_LIMIT) break;
    for (const item of citedItems(text, own, viewer)) {
      if (!found.has(item.key)) found.set(item.key, item);
      if (found.size >= CITED_LIMIT) break;
    }
  }
  return [...found.values()];
}

const GITHUB_PR = /^([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)#([1-9]\d*)$/;

/** A link alone does not say whether the PR is open, merged or has passed CI. */
export function decisionPrs(task: TaskDto, sources: readonly CitedItem[], links: LinksResponse | undefined) {
  const known = new Map<string, LinkPrDto>();
  for (const node of links?.nodes ?? []) {
    if (node.kind === "task") for (const pr of node.prs) known.set(pr.pr.toLowerCase(), pr);
  }
  const relevant = new Set<string>();
  for (const source of sources) if (source.kind === "pr") relevant.add(source.key);
  for (const { pr } of task.watched_prs ?? []) {
    known.set(pr.toLowerCase(), { pr, url: null, state: "open" });
    relevant.add(pr.toLowerCase());
  }
  for (const merged of task.merged_prs ?? []) {
    const pr = merged.repo + "#" + merged.number;
    relevant.add(pr.toLowerCase());
    known.set(pr.toLowerCase(), { pr, url: merged.url, state: "merged", deployed: merged.deployed });
  }
  return [...relevant].flatMap((key) => {
    const status = known.get(key);
    const pr = status?.pr ?? key;
    const match = GITHUB_PR.exec(pr);
    return match ? [{ pr, url: `https://github.com/${match[1]}/pull/${match[2]}`, state: status?.state, deployed: status?.deployed }] : [];
  });
}
