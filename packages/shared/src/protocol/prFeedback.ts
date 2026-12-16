/** What a person wrote on a Task's pull request, as a daemon reads it for the server (T-874, `task:pr_watch`). */

/**
 * A comment or a submitted review on a pull request, written and last edited by the daemon's own `gh` account
 * (`viewerDidAuthor`). Agents write with that account too, and end what they write with their handle in backticks:
 * `signed` is the handle a text ends with so, and the server tells by it whose words they are. A text is cut to
 * `PR_FEEDBACK_BODY_MAX` characters, an inline comment's to `PR_FEEDBACK_INLINE_MAX`; `cut` says it was, and an
 * empty `body` with `cut` that none of it was carried, for room in the frame.
 */
export interface PrFeedbackDto {
  /** `comment:<n>` or `review:<n>`, by GitHub's database id: an edit keeps it. */
  readonly id: string;
  readonly url: string;
  /** The GitHub login. */
  readonly author: string;
  /** `commented` on the conversation; a review that `reviewed` (only commented), `approved` or `changes_requested`. */
  readonly action: "commented" | "reviewed" | "approved" | "changes_requested";
  readonly created_at: string;
  readonly body: string;
  readonly cut?: true | undefined;
  readonly signed?: string | undefined;
  /** A review's inline comments, `PR_FEEDBACK_INLINE_COUNT` at most; `more` counts those left out. */
  readonly inline?:
    | readonly { readonly path: string; readonly line: number | null; readonly url: string; readonly body: string; readonly cut?: true | undefined; readonly signed?: string | undefined }[]
    | undefined;
  readonly more?: number | undefined;
}

export const PR_FEEDBACK_BODY_MAX = 1_500;
export const PR_FEEDBACK_INLINE_MAX = 500;
export const PR_FEEDBACK_INLINE_COUNT = 20;
/** At most this many of one pull request: the last 100 comments and 30 reviews are read. */
export const PR_FEEDBACK_PER_PR = 130;
/** At most this many ids of a Task's feedback said already go in a request, the latest; older ones are said again of nothing. */
export const PR_FEEDBACK_SAID_MAX = 1_000;
/** At most this many agents' handles go in a request. */
export const PR_FEEDBACK_SIGNERS_MAX = 2_000;
