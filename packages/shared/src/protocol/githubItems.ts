/**
 * What the web page shows of the pull requests and issues a text names (T-2720), `GET /api/github/items`: for the
 * owner in the web page only. An agent reads GitHub with its own `gh`, and what an outsider wrote in a title is not
 * put before one here. Naming one is only naming it: no Task watches it for that, and nobody is woken.
 */

export const GITHUB_ITEMS_PATH = "/api/github/items";

/** Most of them one request names, each once as `ref=owner/name#994`. */
export const GITHUB_ITEMS_MAX = 50;

/** `owner/name#994` in full: a short `#994` means one thing in one channel and another in the next. */
export const GITHUB_ITEM_REF = /^([\w.-]{1,100}\/[\w.-]{1,100})#([1-9]\d{0,9})$/;

/**
 * A pull request or an issue. What a Task's workroom was told of its pull request is known without GitHub: then
 * `state` and `tasks` are there and `title` is not, nor anything else only GitHub says.
 */
export interface GithubItemDto {
  /** `owner/name#994`, the repository in lower case. */
  readonly ref: string;
  readonly kind: "pull" | "issue";
  readonly state: "open" | "draft" | "merged" | "closed";
  readonly title?: string | undefined;
  /** The GitHub login of whoever opened it. */
  readonly author?: string | undefined;
  /** In a repository anyone can read: opened by somebody who is not of it, or not known to be. */
  readonly outside?: boolean | undefined;
  readonly labels?: readonly string[] | undefined;
  /** How the checks of an open pull request stand; absent when it has none. */
  readonly checks?: "passed" | "failed" | "running" | undefined;
  /** The Tasks whose pull request it is, those that merged it first. Only those the caller may see. */
  readonly tasks: readonly string[];
}

/** One that no channel the caller may see follows the repository of is in none of the three. */
export interface GithubItemsResponse {
  readonly items: readonly GithubItemDto[];
  /** GitHub says there is no such number in the repository. */
  readonly absent: readonly string[];
  /** GitHub has not answered yet, or no computer could ask: worth asking again. One may be in `items` too, by its Task. */
  readonly pending: readonly string[];
}
