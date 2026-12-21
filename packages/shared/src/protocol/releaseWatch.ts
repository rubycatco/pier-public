/**
 * What is live of repositories other than the server's own (T-1305): the server has no GitHub login, so it asks a
 * daemon to read each repository's GitHub Deployments with its `gh`. The newest deployment to `RELEASE_ENVIRONMENT`
 * whose latest status is `success` is taken as what runs there, and a merge commit is in it when GitHub's compare
 * of the two says the deployed commit is ahead of it or the same. The server's own build is told by its image.
 */

/** A daemon that says this in `runner:ready` answers `release:watch_request`. */
export const RELEASE_WATCH_FEATURE = "release_watch";

/** The GitHub environment whose deployments say what is live. */
export const RELEASE_ENVIRONMENT = "production";

/** Most repositories one request asks about, and most commits for each. */
export const RELEASE_WATCH_MAX_REPOS = 20;
export const RELEASE_WATCH_MAX_COMMITS = 200;

/** A GitHub deployment taken as live. */
export interface LiveDeploymentDto {
  /** GitHub's id of the deployment. */
  readonly id: number;
  /** The commit deployed, in full. */
  readonly commit: string;
  /** When GitHub was told it succeeded: the time of its latest status. */
  readonly live_at: string;
}

/** Asked with each round of the PR watch, of one daemon that says `RELEASE_WATCH_FEATURE`. */
export interface ReleaseWatchRequestFrame {
  readonly type: "release:watch_request";
  readonly request_id: string;
  readonly repos: readonly {
    /** `owner/name`. */
    readonly repo: string;
    /** The deployment the server holds as live now; absent before it has seen one. */
    readonly known?: { readonly id: number; readonly commit: string } | undefined;
    /** Merge commits to place, each with whether it is in `known` (absent when that is not known). */
    readonly commits: readonly { readonly commit: string; readonly live?: boolean | undefined }[];
  }[];
}

/**
 * The answer, repository by repository. A field left out means it could not be told: no deployment read, a compare
 * that failed or timed out. Of a deployment that is still `known`, only the commits whose `live` was absent are placed.
 * Of a new one, each commit is placed in it (`live`); one in `known` stays in when `known` is in the new one (`forward`)
 * and is not looked at again; and one not known in `known` that is in the new one is placed in `known` too (`was`).
 */
export interface ReleaseWatchFrame {
  readonly type: "release:watch";
  readonly request_id: string;
  readonly repos: readonly {
    readonly repo: string;
    /** `null`: the repository has no successful deployment to `RELEASE_ENVIRONMENT`. */
    readonly deployment?: LiveDeploymentDto | null | undefined;
    /** Whether `known.commit` is in `deployment.commit`. */
    readonly forward?: boolean | undefined;
    readonly commits: readonly { readonly commit: string; readonly live?: boolean | undefined; readonly was?: boolean | undefined }[];
    /** Why the repository could not be read. */
    readonly error?: string | undefined;
  }[];
}
