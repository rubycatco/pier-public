/**
 * Docs: Markdown documents that people and agents write together, with a
 * number (`D-12`), versions, and a conversation of their own
 * (docs/DESIGN.md §4.3).
 *
 * A folder is a name, not a thing (D-42). `docs.folder` is nullable text such as `pier/release`: the folder only,
 * never a file name; the leaf is the title and the identity stays `D-n`. It is not unique, so a move never fails
 * because a path is taken, which would give away a Doc the mover cannot see. There is no folder table, so no empty
 * folder, no folder permission, and no rename of a folder as such; who sees a Doc is decided by its Home alone.
 * `normalizeDocFolder` runs on every write and every filter; the database checks only the shape
 * (`docs_folder_check`).
 */

import type { ConversationDto } from "./index.ts";
import type { NotWoken } from "./wakes.ts";

/**
 * - `working`: being written.
 * - `settled`: agreed on. Not locked: the first change after settling is
 *   refused once, and a change made again puts the Doc back to `working`.
 * - `archived`: kept for the record, out of the default list (`pier doc archive`); unarchiving
 *   makes it `working`.
 */
export const DOC_STATUSES = ["working", "settled", "archived"] as const;
export type DocStatus = (typeof DOC_STATUSES)[number];

/** `D-12`, in either case. */
export const DOC_REF_PATTERN = /^D-([1-9]\d{0,14})$/i;

export const docRef = (number: number): string => `D-${number}`;

/** The number in `D-12`, or undefined when the text is not a Doc reference. */
export function docNumberOf(text: string): number | undefined {
  const digits = DOC_REF_PATTERN.exec(text)?.[1];
  return digits === undefined ? undefined : Number(digits);
}

export const MAX_DOC_TITLE_LENGTH = 300;

/**
 * A Doc's folder, such as `pier/release`: a name to sort Docs by, not a thing of its own. No folder
 * exists without a Doc in it, and it decides nothing about who sees the Doc (docs/DESIGN.md §4.3).
 */
export const MAX_DOC_FOLDER_LENGTH = 200;

export type DocFolderOrRefusal = { readonly folder: string | null } | { readonly refused: string };

/**
 * A folder as it is stored: its parts trimmed, empty ones dropped (so `/a//b/` is `a/b`), in lower
 * case and NFC. Nothing left is no folder. `.` and `..` are refused, as is anything longer than
 * `MAX_DOC_FOLDER_LENGTH`. Listing and searching by a folder go through this too.
 */
export function normalizeDocFolder(text: string): DocFolderOrRefusal {
  const parts = text
    .toLowerCase()
    .normalize("NFC")
    .split("/")
    .map((part) => part.trim())
    .filter((part) => part !== "");
  if (parts.some((part) => part === "." || part === "..")) return { refused: "A folder has no . or .. in it." };
  // eslint-disable-next-line no-control-regex
  if (parts.some((part) => /[\u0000-\u001f\u007f]/.test(part))) return { refused: "A folder has no control characters in it." };
  const folder = parts.join("/");
  if (folder.length > MAX_DOC_FOLDER_LENGTH) return { refused: `A folder is at most ${MAX_DOC_FOLDER_LENGTH} characters long.` };
  return { folder: folder === "" ? null : folder };
}

/** Which Docs `GET /api/docs?status=` lists: `active` is `working` and `settled`. Without it, all. */
export const DOC_LIST_STATUSES = ["active", "archived"] as const;
export type DocListStatus = (typeof DOC_LIST_STATUSES)[number];
/**
 * Characters and lines of Markdown in one version. Splitting into blocks and
 * merging hold the server for their whole run, and take longer the more
 * blocks there are; every block starts on a line of its own. At these limits
 * a merge takes well under a second.
 */
export const MAX_DOC_CONTENT_LENGTH = 100_000;
export const MAX_DOC_LINES = 2_000;
export const withinDocLines = (content: string): boolean => content.split("\n").length <= MAX_DOC_LINES;
export const MAX_DOC_SUMMARY_LENGTH = 500;
/** Quote-Replace edits in one request. */
export const MAX_DOC_EDITS = 50;

export interface DocDto {
  readonly id: string;
  /** `D-12`. Also the target that addresses the Doc's conversation: `pier read D-12`. */
  readonly ref: string;
  readonly title: string;
  readonly status: DocStatus;
  /** Its folder, such as `pier/release`; null when it has none. Absent from an older server. */
  readonly folder?: string | null | undefined;
  /** The latest version's number. The first version is 1. */
  readonly version: number;
  /** The version that was settled; null when the Doc was never settled. */
  readonly settled_version: number | null;
  /** Comment threads not resolved yet. */
  readonly open_comments: number;
  /** Handle of who created it. */
  readonly created_by: string;
  /**
   * The conversation whose audience is the Doc's audience: whoever sees it sees
   * the Doc and its conversation. Null for a Doc everyone sees.
   */
  readonly home: ConversationDto | null;
  readonly conversation_id: string;
  /**
   * When the caller pinned the Doc to the top of their sidebar, as an ISO-8601 timestamp so pins stay in the
   * order they were added across devices; null when not pinned or once archived. Absent from an older server.
   */
  readonly pinned_at?: string | null | undefined;
  /**
   * Where the caller put the pinned Doc within the sidebar's Pinned section, from 0; null until placed
   * (`PUT /api/sidebar/order`), when not pinned, or once archived. Absent from an older server.
   */
  readonly sidebar_position?: number | null | undefined;
  /**
   * The Doc's line of status, conclusion and next step (`docStatusLine`), cut to 200 characters; null when its
   * opening does not start with one. Only full `GET /api/docs` listings give it; omitted by `GET /api/docs?pinned=true`,
   * single-Doc reads, and older servers.
   */
  readonly status_line?: string | null | undefined;
  readonly created_at: string;
  readonly updated_at: string;
}

/** Versions one conversation's agent wrote one after another, with nobody else's between: compare its two ends. */
export interface DocSpanDto {
  /** The version before the first of them; null when the Doc was made there. */
  readonly from: number | null;
  readonly to: number;
}

/**
 * A Doc changed for a Task (`TaskDto.doc_changes`), among those the caller may see. More than one span: others changed
 * the Doc in between, or the agent did for another conversation, so its first version to its last holds their changes too.
 */
export interface TaskDocChangeDto {
  /** `D-12`. */
  readonly doc_ref: string;
  readonly title: string;
  /** Ascending; at least one. */
  readonly spans: readonly DocSpanDto[];
}

/** A Doc an agent changed before it said the message it is under (`MessageDto.doc_changes`). */
export interface DocChangeDto extends TaskDocChangeDto {
  /** Lines of its spans, blank ones left out: only what this agent changed, between the two ends of each span. */
  readonly added: number;
  readonly removed: number;
}

/** A Doc a Run has changed in the turn it is in and said nothing of yet (`RunDto.editing`). */
export type DocBeingEditedDto = Pick<TaskDocChangeDto, "doc_ref" | "title">;

/** Who last changed a block of the Doc, and in which version. */
export interface DocBlockDto {
  /**
   * The block's share of the content, in UTF-16 code units as JavaScript counts
   * them: from where it begins to where the next block begins, so the blank
   * lines after a block are its own.
   */
  readonly start: number;
  readonly end: number;
  readonly author: string;
  readonly version: number;
}

/** `GET /api/docs/:ref` */
export interface DocContentResponse {
  /** Whether anyone has spoken in the discussion, excluding published reviews. Absent from older servers. */
  readonly has_discussion?: boolean | undefined;
  readonly doc: DocDto;
  readonly content: string;
  /** In order, covering the content from start to end. */
  readonly blocks: readonly DocBlockDto[];
}

/** `POST /api/docs` */
export interface CreateDocBody {
  readonly title: string;
  readonly content: string;
  /**
   * Target of the Home conversation, such as `#backend`; null for a Doc everyone sees. Left out, the Home is
   * that of the conversation the Run that makes the Doc is in; outside a Run, none.
   */
  readonly home?: string | null | undefined;
  /** Its folder, such as `pier/release`; left out or empty, none. */
  readonly folder?: string | null | undefined;
}

/** One Quote-Replace: `old_text` must occur exactly once in the Doc as it is. */
export interface DocQuoteEdit {
  readonly old_text: string;
  readonly new_text: string;
}

/** `POST /api/docs/:ref/edits` */
export interface EditDocBody {
  /** Applied in order, each to the text the ones before it left. */
  readonly edits: readonly DocQuoteEdit[];
  /** What the change is, in a line. */
  readonly summary?: string | undefined;
  /** The Doc is settled and the writer was told so: change it anyway, which makes it `working` again. */
  readonly reopen?: boolean | undefined;
}

/** Why one edit of a request was not applied. The others were. */
export interface RefusedDocEdit {
  /** Its place in the request, from 0. */
  readonly index: number;
  readonly reason: "not_found" | "ambiguous" | "unchanged";
  /** How often `old_text` occurs: 0 for `not_found`, 2 for `ambiguous` (counting stops there), 1 for `unchanged`. */
  readonly occurrences: number;
}

/** `POST /api/docs/:ref/edits`, when at least one edit was applied */
export interface EditDocResponse {
  readonly doc: DocDto;
  readonly applied: number;
  readonly refused: readonly RefusedDocEdit[];
}

/** `409 DOC_EDIT_REFUSED`: no edit was applied. The Doc as it is now, to quote from. */
export interface DocEditRefusedDetails {
  readonly refused: readonly RefusedDocEdit[];
  readonly version: number;
  readonly content: string;
}

export interface DocResponse {
  readonly doc: DocDto;
}

/** GET /api/docs returns the newest matching Docs up to this limit, plus older pins and unread items. */
export const DOCS_LISTED_CAP = 200;

export interface DocsResponse {
  readonly docs: readonly DocDto[];
}

/**
 * `PUT /api/docs/:ref/content`: the whole Doc as the writer wants it, written
 * over `base_version`. Changes made since then by others are merged in block by
 * block.
 */
export interface SubmitDocBody {
  readonly base_version: number;
  readonly content: string;
  readonly summary?: string | undefined;
  /**
   * For an agent: where its text would change blocks someone else wrote last,
   * keep theirs and apply the rest. Without it such a submission is refused.
   */
  readonly keep_others?: boolean | undefined;
  /** The Doc is settled and the writer was told so: change it anyway, which makes it `working` again. */
  readonly reopen?: boolean | undefined;
  /**
   * Also publish the writer's draft comments on the Doc, in the same transaction: what a person
   * changed and what they said about it arrive together, and wake each agent once.
   */
  readonly publish_drafts?: boolean | undefined;
  /** With `publish_drafts`: only the drafts with these numbers, those the writer saw. One made since stays a draft. */
  readonly drafts?: readonly number[] | undefined;
  /** The page saves by itself, without its writer's word. Refused for the guide of a channel they see. */
  readonly by_itself?: boolean | undefined;
  /**
   * How to settle conflicts a submission of this same text was refused for: each names the conflict
   * by its `theirs` and `yours` text and the base block it starts at, `base_block`, as the refusal gave them.
   * A conflict none names, as one that changed since, is refused again.
   */
  readonly resolutions?: readonly DocConflictResolution[] | undefined;
}

export interface DocConflictResolution {
  readonly theirs: string;
  readonly yours: string;
  /** The conflict's `base_block`, from the refusal. */
  readonly base_block: number;
  readonly take: "theirs" | "yours";
}

/**
 * Blocks others wrote last that an agent's submission would change or remove:
 * refused as `OVERWRITES_OTHERS`, or left as they are with `keep_others`.
 */
export interface KeptDocBlock {
  /** The text as it is, which stays. */
  readonly text: string;
  /** Handles of who last changed it, other than the submitter. */
  readonly authors: readonly string[];
  /** What the submission had there instead; empty when it removed the text. */
  readonly yours: string;
}

/** `PUT /api/docs/:ref/content` */
export interface SubmitDocResponse {
  readonly doc: DocDto;
  /** False when the submission matched the Doc as it is: no version was written. */
  readonly changed: boolean;
  /** True when others had changed the Doc since `base_version` and their changes were merged in. */
  readonly merged: boolean;
  readonly kept: readonly KeptDocBlock[];
  /** The draft comments `publish_drafts` published; empty without it. */
  readonly published: readonly DocCommentDto[];
  /** Agents the published comments would have woken, had the limit on agents waking agents not been reached. */
  readonly not_woken?: NotWoken | undefined;
  /** Archived agents it would have woken, by handle (`SendMessageResponse.not_woken_archived`). */
  readonly not_woken_archived?: readonly string[] | undefined;
}

/** One place where the submission and a change made since its base disagree. */
export interface DocConflict {
  /** The text there in the base version. */
  readonly base: string;
  /** The text there now, and who wrote it. */
  readonly theirs: string;
  readonly their_authors: readonly string[];
  /** The submission's text there. */
  readonly yours: string;
  /**
   * Where in the base version the conflict starts, counting blocks from 0. It tells apart conflicts with the
   * same text and stays the same while others change the Doc, since a retry keeps its base: send it back.
   */
  readonly base_block: number;
}

/** `409 DOC_CONFLICT`: nothing was written. */
export interface DocConflictDetails {
  readonly version: number;
  readonly conflicts: readonly DocConflict[];
}

/** `409 OVERWRITES_OTHERS`: an agent's submission would change blocks others wrote last. Nothing was written. */
export interface OverwritesOthersDetails {
  readonly version: number;
  readonly overwrites: readonly KeptDocBlock[];
}

/** `409 DOC_SETTLED`: the Doc was agreed on. Send the change again with `reopen` to make it. */
export interface DocSettledDetails {
  readonly version: number;
  readonly settled_version: number;
}

/**
 * `PATCH /api/docs/:ref`, at least one of these:
 * - `status`: settle the Doc at its current version, or put a settled Doc back to `working`. Not for an archived Doc.
 * - `archived`: `true` archives a working or settled Doc; `false` makes an archived Doc `working` and leaves any
 *   other as it is. Not with `status`.
 * - `folder`: moves the Doc to this folder, or out of any with null or "". Tidying only: no version, no event,
 *   no change to `updated_at`, and a settled Doc need not be reopened for it.
 * - `title`: renames the Doc, and comes alone. Its text stays as written, a heading at its top included: no version,
 *   no change to `updated_at` or `settled_version`, and a settled or archived Doc stays so.
 *
 * A change of status and a new title each record an event in the Doc's conversation; asking for the status or the
 * title the Doc has records none.
 */
export interface UpdateDocBody {
  readonly status?: "settled" | "working" | undefined;
  readonly archived?: boolean | undefined;
  readonly folder?: string | null | undefined;
  readonly title?: string | undefined;
}

export const MAX_DOC_COMMENT_LENGTH = 10_000;
/** Characters of text kept on each side of a comment's quote, to find it again once the Doc changes. */
export const DOC_COMMENT_CONTEXT_LENGTH = 40;

/** Where a comment's quote is in the Doc as it is now. */
export type DocCommentAnchorDto =
  | {
      readonly quote: string;
      /** The heading the quote was under, if any, to say roughly where it was. */
      readonly heading: string | null;
      /** The quote is still in the text, here: UTF-16 code units, as JavaScript counts them. */
      readonly start: number;
      readonly end: number;
      readonly changed_in_version: null;
    }
  | {
      readonly quote: string;
      readonly heading: string | null;
      readonly start: null;
      readonly end: null;
      /** The first version in which the quote was no longer in the text. */
      readonly changed_in_version: number;
    };

/** GET /api/docs/:ref/comments/:number/change returns the passage around a quote when it first changed. */
export interface DocCommentChangeResponse {
  readonly version: number;
  /** The handle of the person or agent who made that change. */
  readonly author: string;
  /** These are Markdown blocks from consecutive versions. An empty after means the passage was removed. */
  readonly before: string;
  readonly after: string;
}

export interface DocCommentDto {
  /** Comments are numbered across all Docs; `pier doc resolve D-12 7`. */
  readonly number: number;
  readonly author: string;
  /** The comment this one answers; replies answer a thread's first comment. */
  readonly reply_to: number | null;
  /** A draft is seen only by its author, until a review publishes it. */
  readonly state: "draft" | "published";
  /** Null for a comment on the whole Doc, and for replies, which belong to their thread's anchor. */
  readonly anchor: DocCommentAnchorDto | null;
  readonly body: string;
  /** The version the comment was made on. */
  readonly version: number;
  /** For a thread's first comment: who resolved the thread and when, or null while it is open. */
  readonly resolved: { readonly by: string; readonly at: string } | null;
  readonly created_at: string;
}

/**
 * Optional headers sent by `DocPage` with a non-peek `GET /api/docs/:ref/comments` so the server never
 * advances the Doc cursor past a newer version or status event that arrived before the browser showed it.
 * `pier doc show` sends them for the whole Doc it shows, so an agent has seen its versions up to that one.
 */
export const SEEN_DOC_VERSION_HEADER = "x-pier-seen-doc-version";
export const SEEN_DOC_STATUS_HEADER = "x-pier-seen-doc-status";

/** `GET /api/docs/:ref/comments`. Fetching them counts as having seen them unless `?peek=true` is passed. */
export interface DocCommentsResponse {
  /** Threads in the order of their first comment, each followed by its replies. */
  readonly comments: readonly DocCommentDto[];
  /**
   * Published comments by others on this Doc that the caller has not seen yet (when the caller follows or pins
   * the Doc's conversation and neither the Doc cursor nor the conversation cursor has reached them).
   * `0` once all published comments have been seen.
   */
  readonly unseen_comments?: number | undefined;
  /**
   * For a person: the numbers of those that are for them, in the order they were published. Where several were published
   * together, the first that is for them.
   */
  readonly for_me?: readonly number[] | undefined;
  /**
   * Highest `event_seq` among all published comments returned in `comments` (`0` when there are none),
   * passed back to `POST /api/docs/:ref/read` as `comment_seq` so an older draft published later (with a
   * smaller `comment_number` but a higher publication `event_seq`) stays unread until displayed.
   */
  readonly comment_seq?: number | undefined;
}

/**
 * `POST /api/docs/:ref/read`: confirms the Doc version, status, and published comments actually shown on screen
 * (`read_states` with `target_kind = 'doc'`), leaving Discussion chat cursors (`target_kind = 'conv'`) and
 * message receipts untouched.
 */
export interface MarkDocReadBody {
  /** Highest Doc version currently rendered on screen; omit while editing an older draft or before the body loads. */
  readonly version?: number | undefined;
  /** Status rendered alongside `version`, so a later settle/reopen event at the same version stays unread until shown. */
  readonly status?: DocStatus | undefined;
  /**
   * Highest published comment `event_seq` (`DocCommentsResponse.comment_seq`) rendered in the visible Comments
   * pane (`0` when open with no published comments); `null` or omitted when Comments is collapsed or hidden,
   * stopping the Doc cursor before the first unseen comment.
   */
  readonly comment_seq?: number | null | undefined;
}

export interface MarkDocReadResponse {
  readonly last_read_seq: number;
  /** True when this request moved the caller's `DocPage` read cursor forward. */
  readonly advanced?: boolean | undefined;
}

/** `POST /api/docs/:ref/comments` */
export interface CreateDocCommentBody {
  readonly body: string;
  /** Text of the Doc the comment is about; it must occur exactly once. Leave it out for the whole Doc. */
  readonly quote?: string | undefined;
  /** The number of the comment this answers. Not with `quote`. */
  readonly reply_to?: number | undefined;
  /** Keep it as a draft, to publish with others in one review. */
  readonly draft?: boolean | undefined;
}

export interface DocCommentResponse {
  readonly comment: DocCommentDto;
  /** Agents the comment would have woken, had the limit on agents waking agents not been reached. */
  readonly not_woken?: NotWoken | undefined;
  /** Archived agents it would have woken, by handle (`SendMessageResponse.not_woken_archived`). */
  readonly not_woken_archived?: readonly string[] | undefined;
}

/** `POST /api/docs/:ref/review`: publishes the caller's drafts on the Doc at once. */
export interface PublishDocReviewBody {
  /** Only the drafts with these numbers, as in `SubmitDocBody`. Without it, all of them. */
  readonly drafts?: readonly number[] | undefined;
}

export interface PublishDocReviewResponse {
  readonly comments: readonly DocCommentDto[];
  /** Agents the review would have woken, had the limit on agents waking agents not been reached. */
  readonly not_woken?: NotWoken | undefined;
  /** Archived agents it would have woken, by handle (`SendMessageResponse.not_woken_archived`). */
  readonly not_woken_archived?: readonly string[] | undefined;
}

/** `PATCH /api/docs/:ref/comments/:number`: resolve a thread, or open it again. */
export interface UpdateDocCommentBody {
  readonly resolved: boolean;
}

/**
 * `409 UNREAD_COMMENTS`: an agent's change would touch text with comments it
 * has not seen. Nothing was written. `GET /api/docs/:ref/comments` shows them.
 */
export interface UnreadDocCommentsDetails {
  readonly comments: readonly DocCommentDto[];
}
