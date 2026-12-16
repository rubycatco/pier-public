/**
 * `GET /api/links?center=<T-n, D-n or a thread>` (T-591, T-593): how work flows around one Task, one Doc or one
 * thread, read when asked from what Pier already records. Nothing is stored for it.
 *
 * Recorded relations are drawn as such: the message a Task came from, the Tasks made in its workroom, its
 * dependencies both ways, where its reports were posted (its `projection` messages), and the Doc its label
 * `outcome=D-n` puts it under. A reference written in a Task's brief or result is only a name: it is a relation of
 * its own kind, and a path takes at most one of them.
 */

/** The label that puts a Task under the Doc of the work it is part of (D-24, T-593): `outcome=D-12`. */
export const OUTCOME_LABEL = "outcome";

/** The Doc a Task's labels put it under, as `D-12`: only that form, as `GET /api/tasks?label=` matches it. */
export function outcomeOf(labels: Readonly<Record<string, string>>): string | undefined {
  const value = labels[OUTCOME_LABEL];
  return value !== undefined && /^D-[1-9]\d{0,14}$/.test(value) ? value : undefined;
}

/**
 * `GET /api/tasks` query for the first page of the Tasks under a Doc; later pages add `before`. Here rather than in
 * `outcome.ts`, so the web's first screen, which builds it, does not carry how the Tasks are summed up.
 */
export function outcomeTasksQuery(doc: string): URLSearchParams {
  return new URLSearchParams({ status: "all", label: `${OUTCOME_LABEL}=${doc.toUpperCase()}`, limit: "200" });
}

import type { ConversationKind } from "./index.ts";
import type { TaskStatus, TaskWaitingOn } from "./tasks.ts";

export const LINKS_PATH = "/api/links";

/** Tasks are followed at most this many hops up and down from the center. */
export const LINKS_MAX_DEPTH = 3;
/** At most this many nodes, the nearest and recorded ones first; past it the answer says it was cut. */
export const LINKS_MAX_NODES = 60;

/**
 * How one node leads to the next, always from upstream to downstream:
 *
 * - `made_from`: the Task was made from this message (`origin_message_id`), or, from a Task or a Doc, from a message
 *   in its conversation; `at` names that message.
 * - `needed_by`: the upstream Task must be done before the downstream one (`depends_on`).
 * - `reports_here`: the Task's reports were posted in the thread at the center.
 * - `named_in_brief`: the downstream Task's brief names the upstream node; `at` names the brief.
 * - `named_in_result`: the upstream Task's result names the downstream node.
 * - `outcome`: the downstream Task is labelled `outcome=<the upstream Doc>`.
 */
export const LINK_RELATIONS = ["made_from", "needed_by", "reports_here", "outcome", "named_in_brief", "named_in_result"] as const;
export type LinkRelation = (typeof LINK_RELATIONS)[number];

/** The relations that are only a name written in a text. */
export const NAMED_LINK_RELATIONS: readonly LinkRelation[] = ["named_in_brief", "named_in_result"];

export interface LinkEdgeDto {
  /** The upstream node's `id`. */
  readonly from: string;
  /** The downstream node's `id`. */
  readonly to: string;
  /** Every relation found between the two, in `LINK_RELATIONS` order: a Task may be both made from and needed by another. */
  readonly relations: readonly LinkRelation[];
  /** Where the first relation that is written in a message is written, as the reader names it (`T-576:15`). */
  readonly at?: string | undefined;
}

/** Above the center, the center, or below it. */
export type LinkSide = "up" | "center" | "down";

/** One of a Task's reports where it came from: when it was made, when it waited, and its outcome. */
export interface LinkReportDto {
  readonly kind: "created" | "waiting" | "result";
  /** The `projection` message, as the reader names it (`T-576:22`, `#general:12:3`). */
  readonly ref: string;
  readonly at: string;
}

/** A pull request of a Task: those merged when it was done, and those Pier watches while it is open. */
export interface LinkPrDto {
  /** `owner/name#n`. */
  readonly pr: string;
  readonly url: string | null;
  readonly state: "merged" | "open";
  /** For a merged one, as `TaskMergedPrDto.deployed` says: absent when the server cannot tell. */
  readonly deployed?: boolean | undefined;
}

/** At most this many of a Task's asks, and of its reviews, are said: the newest. */
export const LINKS_COLLAB_LIMIT = 6;

/**
 * Someone the Task waited on, read from its workroom's events as the Task flow reads them. It waits until the next
 * event that changes what the Task waits for: an answer, a decision, or anything else (`moved_on`, as when the Task
 * was put to someone else).
 */
export interface LinkAskDto {
  readonly from: string;
  readonly to: string;
  readonly waiting_on: TaskWaitingOn;
  readonly state: "waiting" | "answered" | "approved" | "declined" | "moved_on";
  /** Who answered, decided or moved it on; null for the server. Absent while it waits. */
  readonly by?: string | null;
  /** The event that asked, as `T-12:5`. */
  readonly at: string;
}

/** What Pier said of one of Codex's reviews of a pull request: of which pull request, at which commit, how it ended. */
export interface LinkReviewDto {
  /** `owner/name#n`. */
  readonly pr: string;
  readonly url: string;
  /** `code` or `security`. */
  readonly kind: string;
  /** The pull request's head when it was read, shortened to 7. */
  readonly head: string;
  /** As Codex said it, such as `completed`. */
  readonly status: string;
}

/**
 * How people and agents worked on a Task, from its workroom's events only: who had it in turn, whom it waited on,
 * and Codex's reviews. Nothing here says who wrote a pull request.
 */
export interface LinkCollabDto {
  /** Who had it in turn, from when it was made: null for nobody. Each change of hands adds one. */
  readonly holders: readonly (string | null)[];
  readonly asks: readonly LinkAskDto[];
  readonly reviews: readonly LinkReviewDto[];
}

interface LinkNodeBase {
  /** Unique in the answer: a Task's or a Doc's reference, or a message's (`#general:12`), or `thread:<target>`. */
  readonly id: string;
  readonly side: LinkSide;
  /** Task hops from the center; 0 for the center. */
  readonly depth: number;
}

export interface LinkTaskNodeDto extends LinkNodeBase {
  readonly kind: "task";
  readonly ref: string;
  /** Null for a dependency the reader may not see: only its number and status are shown, and it is not followed. */
  readonly title: string | null;
  readonly status: TaskStatus;
  readonly assignee: string | null;
  readonly created_by: string | null;
  readonly prs: readonly LinkPrDto[];
  /** The newest report of each kind the reader may see. Absent when none was found, which says nothing of where it went. */
  readonly reports: readonly LinkReportDto[];
  /** Absent for a Task the reader may not see. */
  readonly collab?: LinkCollabDto;
}

export interface LinkMessageNodeDto extends LinkNodeBase {
  readonly kind: "message";
  /** As the reader names it: `#general:12`, `dm:a+b:7`, `#general:12:3`. */
  readonly ref: string;
  /** The target of the conversation it is in, and its number there, to open it. */
  readonly conversation_target: string;
  readonly seq: number;
  readonly conversation_kind: ConversationKind;
  readonly sender_handle: string;
  /** Its first line, shortened. */
  readonly excerpt: string;
}

export interface LinkDocNodeDto extends LinkNodeBase {
  readonly kind: "doc";
  readonly ref: string;
  readonly title: string;
}

/** The thread at the center: the one under `root`, whether or not anybody has replied yet. */
export interface LinkThreadNodeDto extends LinkNodeBase {
  readonly kind: "thread";
  /** The message the thread is under, as the reader names it. */
  readonly root: string;
  /** Its conversation, to open it, and that conversation's kind. */
  readonly conversation_target: string;
  readonly seq: number;
  readonly conversation_kind: ConversationKind;
  readonly sender_handle: string;
  readonly excerpt: string;
}

export type LinkNodeDto = LinkTaskNodeDto | LinkMessageNodeDto | LinkDocNodeDto | LinkThreadNodeDto;

export interface LinksResponse {
  /** The center node's `id`. */
  readonly center: string;
  /** The center first, then by side and depth, the nearest first. */
  readonly nodes: readonly LinkNodeDto[];
  readonly edges: readonly LinkEdgeDto[];
  /** True when `LINKS_MAX_NODES` or `LINKS_MAX_DEPTH` left out something found: how much is not counted. */
  readonly truncated: boolean;
}
