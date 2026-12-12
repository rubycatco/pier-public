/**
 * Who reached whom (T-251): `GET /api/collab` and `GET /api/collab/items`, read at request time from messages and
 * Task workroom events the reader may read. Nothing is stored for it.
 */

/** The ways one reaches another, each counted once per message for each one reached. */
export const COLLAB_KINDS = ["mention", "dm", "task", "ask"] as const;
/**
 * - `mention`: a chat message that @-mentions them.
 * - `dm`: a chat message in a direct conversation with them (or a thread under it) that does not mention them.
 * - `task`: made a Task for them, or gave them one.
 * - `ask`: made a Task wait for their answer or approval (`pier task block --for`), reviews included.
 */
export type CollabKind = (typeof COLLAB_KINDS)[number];

/** The longest span one request may cover. */
export const COLLAB_MAX_SPAN_DAYS = 31;
/** The most items `GET /api/collab/items` returns, the newest first. */
export const COLLAB_ITEMS_LIMIT = 200;

export interface CollabActorDto {
  readonly handle: string;
  readonly kind: "human" | "agent";
  readonly display_name: string;
}

/** One direction between two: how many times its first end reached its second, by kind. */
export interface CollabEdgeDto {
  readonly from: string;
  readonly to: string;
  readonly mention: number;
  readonly dm: number;
  readonly task: number;
  readonly ask: number;
  /** How long `from`'s questions waited for `to`, added up; one still waiting at `until` counts up to it. */
  readonly ask_waited_ms: number;
  /** How many of them still waited at `until`. */
  readonly ask_open: number;
}

/** `GET /api/collab?since=…[&until=…]`. `until` is the time it was read up to: pass it on to `items`. */
export interface CollabResponse {
  readonly since: string;
  readonly until: string;
  /** Everyone at either end of an edge. */
  readonly actors: readonly CollabActorDto[];
  readonly edges: readonly CollabEdgeDto[];
}

/** One time the one reached the other. */
export interface CollabItemDto {
  readonly kind: CollabKind;
  readonly at: string;
  /** The conversation as the reader opens it (for the owner looking on at two others' direct conversation, its id). */
  readonly target: string;
  readonly seq: number;
  /** How the message is referred to, such as `T-42:5`, `#general:12:3` or `dm:a+b:7`. */
  readonly ref: string;
  /** The Task, for a message in its workroom. */
  readonly task: string | null;
  /** The message's text, on one line, cut to 160 characters. */
  readonly excerpt: string;
  /** For an `ask`: how long it waited, up to `until` if it still waited then. */
  readonly waited_ms: number | null;
  /** For an `ask`: it still waited at `until`. */
  readonly open: boolean;
}

/** `GET /api/collab/items?since=…&until=…&from=…&to=…`: the newest first, at most `COLLAB_ITEMS_LIMIT` of `total`. */
export interface CollabItemsResponse {
  readonly since: string;
  readonly until: string;
  readonly from: string;
  readonly to: string;
  readonly total: number;
  readonly items: readonly CollabItemDto[];
}
