import type { InboxRequest, LinkPrDto, LinksResponse, TaskDto } from "@pier/shared/protocol";
import { requestHeadline } from "../messages/ownerRequests.ts";
import type { TaskCard } from "./board.ts";
import { CITED_LIMIT, citedItems, type CitedItem } from "./decisionContext.ts";
import { decisionExcerpts, otherCitations, type DecisionExcerpt } from "./decisionExcerpts.ts";
import type { Desk } from "./desk.ts";
import { requestKeyForTask } from "./waitingPrompt.ts";

export type Decision = {
  readonly id: string;
  readonly request: string | null;
  readonly title: string;
} & ({ readonly card: TaskCard } | { readonly message: InboxRequest });

/** Use the existing request order, including message approvals. */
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

/** The requests before and after the reader's place. Once theirs has left the list, the next one stands in its place. */
export function besideCursor(items: readonly Decision[], cursor: DecisionCursor | undefined, left: boolean) {
  const index = Math.min(cursor?.index ?? 0, items.length);
  return { previous: items[index - 1], next: items[left ? index : index + 1] };
}

/** Only the request itself can choose the first source. Keep references in answers and supporting material
 * available on demand, without fetching their messages or letting them crowd out a later question. */
export function requestSources(task: TaskDto, viewer: string) {
  const questions = task.waiting_questions ?? [];
  const { note, excerpts } = decisionExcerpts(task.waiting_note ?? "", task.ref, viewer);
  const prompt = [note, ...questions.map((q) => q.text)].join("\n");
  const direct = otherCitations(citedItems(prompt, task.ref, viewer), excerpts);
  const details = [
    ...questions.flatMap((q) => [q.detail, ...q.options.flatMap((o) => [o.text, o.detail])]),
    ...(task.waiting_options ?? []).flatMap((o) => [o.text, o.detail]),
  ].join("\n");
  return {
    note, excerpts, direct,
    all: nestedSources(direct, [details], task.ref, viewer, excerpts),
    hasPrimary: excerpts.length > 0 || direct.some(({ kind }) => kind !== "pr"),
  };
}

/** One more hop catches e.g. the review and the two pull requests linked by the cited instructions. */
export function nestedSources(direct: readonly CitedItem[], messages: readonly string[], own: string, viewer: string, excerpts: readonly DecisionExcerpt[] = []) {
  const found = new Map(direct.map((item) => [item.key, item]));
  const limit = CITED_LIMIT - excerpts.length;
  for (const text of messages) {
    if (found.size >= limit) break;
    for (const item of otherCitations(citedItems(text, own, viewer), excerpts)) {
      if (!found.has(item.key)) found.set(item.key, item);
      if (found.size >= limit) break;
    }
  }
  return [...found.values()];
}

/**
 * The order the decision page offers what a request cites, the first opened (D-237 1a): the messages of this Task
 * that the request names itself come first, the asker's before others' answers, since an old review on top reads as
 * still to be acted on; everything else follows as it was found, so what turns up one hop further, once a cited
 * message has loaded, only ever joins the end. `senders` holds the messages the request names itself, by key:
 * `undefined` while one is being read counts as the asker's, so the first tab only moves off a message still loading.
 */
export function sourcesInOrder<T extends CitedItem>(
  items: readonly T[],
  own: string,
  asker: string | null | undefined,
  senders: ReadonlyMap<string, string | null | undefined>,
): T[] {
  const ownRef = own.toUpperCase();
  const by = asker?.toLowerCase();
  const rank = (item: T) => {
    if (item.kind !== "message" || item.in?.toUpperCase() !== ownRef || !senders.has(item.key)) return 2;
    const sender = senders.get(item.key);
    return sender === undefined || by === undefined || sender?.toLowerCase() === by ? 0 : 1;
  };
  return items.map((item) => ({ item, rank: rank(item) })).toSorted((a, b) => a.rank - b.rank).map(({ item }) => item);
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
