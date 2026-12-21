/**
 * The pull requests merged or closed in the repositories channels follow (T-1344): the server has no GitHub login, so
 * with each round of the PR watch it asks one daemon that can (`REPO_PULLS_FEATURE`) to list them with its `gh`.
 * GitHub's list of closed pull requests is read newest change first, down to the time asked for (`since`); it says
 * only how each stands now, so one closed and opened again between two rounds is not seen closed.
 */

/** A daemon that says this in `runner:ready` answers `repo:pulls_request`. */
export const REPO_PULLS_FEATURE = "repo_pulls";

/** Most repositories a channel may follow, and most one request asks about. */
export const CHANNEL_REPOS_MAX = 10;
export const REPO_PULLS_MAX_REPOS = 20;
/** Pages of 100 read of one repository at most in one request: past them, what is older is given up and said to be. */
export const REPO_PULLS_MAX_PAGES = 5;
/** Characters of a title kept. */
export const REPO_PULL_TITLE_MAX = 120;

/** `PATCH /api/channels/:name` with this body sets the repositories the channel follows; the owner only. */
export interface ChannelReposBody {
  /** `owner/name` each; an empty list follows none. */
  readonly github_repos: readonly string[];
}

/** The answer to it. */
export interface ChannelReposResponse {
  readonly channel: string;
  readonly github_repos: readonly string[];
}

/** Asked with each round of the PR watch, of one daemon that says `REPO_PULLS_FEATURE`. */
export interface RepoPullsRequestFrame {
  readonly type: "repo:pulls_request";
  readonly request_id: string;
  readonly repos: readonly {
    /** `owner/name`. */
    readonly repo: string;
    /** Pull requests changed at or after this time are listed (ISO 8601). */
    readonly since: string;
  }[];
}

/** A pull request merged or closed, as GitHub lists it now. */
export interface RepoPullDto {
  readonly number: number;
  /** Cut to `REPO_PULL_TITLE_MAX` characters. */
  readonly title: string;
  /** The GitHub login of whoever opened it. */
  readonly author: string;
  readonly merged: boolean;
  readonly closed_at: string;
}

/**
 * The answer, repository by repository, newest change first. `read` says how far: `all`, down to `since`; `cut`, not
 * that far, as the pages or the frame ran out: all changed at or after `cut_at` is listed, what is older is given up;
 * `partial`, a read failed or ran out of time: what is listed was read, and `error` says why the rest was not.
 */
export interface RepoPullsFrame {
  readonly type: "repo:pulls";
  readonly request_id: string;
  readonly repos: readonly {
    readonly repo: string;
    readonly read: "all" | "cut" | "partial";
    readonly pulls: readonly RepoPullDto[];
    readonly cut_at?: string | undefined;
    readonly error?: string | undefined;
    /** With `error`: GitHub says the repository is not there for this login (404, or 403 other than a rate limit). */
    readonly missing?: boolean | undefined;
  }[];
}
