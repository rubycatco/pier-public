/**
 * Pull requests and issues of the repositories channels follow, as they stand on GitHub (T-2720): the server has no
 * GitHub login, so for what somebody is looking at it asks one daemon that can (`REPO_ITEMS_FEATURE`) to read them
 * with its `gh`. By number, those a text names; or as lists, what is open in a repository (what was closed lately is
 * `repo:pulls_request`, repoPulls.ts). Never the body or the comments: whoever writes on GitHub is not in Pier, and only a title is shown of theirs.
 */

/** A daemon that says this in `runner:ready` answers `repo:items_request`. */
export const REPO_ITEMS_FEATURE = "repo_items";

/** How long the server waits for the answer: a little longer than a daemon gives each question to GitHub. */
export const REPO_ITEMS_ANSWER_TIMEOUT_MS = 25_000;

/** Most repositories one request asks about, and most numbers of each. */
export const REPO_ITEMS_MAX_REPOS = 10;
export const REPO_ITEMS_MAX_NUMBERS = 50;
/** Most of each list that are read: past them, `total` says there are more. */
export const REPO_ITEMS_LIST_MAX = 100;
/** Characters of a title kept: all that GitHub allows. */
export const REPO_ITEM_TITLE_MAX = 256;
/** Labels kept of one, and the characters of each. */
export const REPO_ITEM_LABELS_MAX = 10;
export const REPO_ITEM_LABEL_MAX = 50;

export interface RepoItemsRequestFrame {
  readonly type: "repo:items_request";
  readonly request_id: string;
  readonly repos: readonly {
    /** `owner/name`. */
    readonly repo: string;
    /** Pull requests and issues to read; GitHub numbers both in one row. */
    readonly numbers: readonly number[];
    /** Also what is open there. */
    readonly open?: boolean | undefined;
  }[];
}

/** The `author` of one whose account is gone, as GitHub itself names it, or of whom GitHub did not say. */
export const NO_REPO_ITEM_AUTHOR = "ghost";

/** A pull request or an issue as it stands. */
export interface RepoItemDto {
  readonly number: number;
  readonly kind: "pull" | "issue";
  /** `draft` and `merged` are a pull request's only. */
  readonly state: "open" | "draft" | "merged" | "closed";
  readonly title: string;
  /** The GitHub login of whoever opened it, or `NO_REPO_ITEM_AUTHOR`. */
  readonly author: string;
  /** What the author is to the repository, in GitHub's own word (`MEMBER`, `NONE`, …). */
  readonly association: string;
  readonly labels: readonly string[];
  /** How the checks on the head of an open pull request stand; absent when it has none. */
  readonly checks?: "passed" | "failed" | "running" | undefined;
  readonly created_at: string;
  readonly updated_at: string;
  readonly closed_at?: string | undefined;
}

/** Those changed last come first. `total` counts those left out too. */
export interface RepoItemListDto {
  readonly total: number;
  readonly items: readonly RepoItemDto[];
}

/** The answer, repository by repository. What it says nothing of was not read, and `error` says why. */
export interface RepoItemsFrame {
  readonly type: "repo:items";
  readonly request_id: string;
  readonly repos: readonly {
    readonly repo: string;
    /** Whether anyone can read the repository on GitHub. Absent when it was not read. */
    readonly public?: boolean | undefined;
    /** Those of the numbers asked that are there. */
    readonly items: readonly RepoItemDto[];
    /** Those of the numbers asked that GitHub says are neither a pull request nor an issue. */
    readonly absent: readonly number[];
    /** With `open`. */
    readonly open_pulls?: RepoItemListDto | undefined;
    readonly open_issues?: RepoItemListDto | undefined;
    readonly error?: string | undefined;
    /** With `error`: GitHub says the repository is not there for this login. Another daemon's may read it. */
    readonly missing?: boolean | undefined;
  }[];
}
