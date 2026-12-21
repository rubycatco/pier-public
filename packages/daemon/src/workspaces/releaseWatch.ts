/**
 * What is live of other repositories (T-1305), read with the owner's `gh` when the server asks
 * (`release:watch_request`): the deployment to `RELEASE_ENVIRONMENT` marked `success` last (`liveDeployment`), and
 * which of the merge commits asked about are in it, by GitHub's compare (the deployed commit is ahead of the merge
 * commit, or is it). Each compare that fails or comes too late leaves its commit unplaced, which the server takes as
 * "not known", never as "not live".
 *
 * Of a deployment the server already holds as live, only the commits it does not know of yet are placed. Of a new
 * one, a commit the server knows was in the old one is not looked at again when the old one is in the new one;
 * every other commit is placed in the new one, and one in the new one that the server did not know of in the old one
 * is placed in the old one too, so that one live all along is not taken as new. Nothing is kept here.
 */

import { homedir } from "node:os";

import {
  RELEASE_ENVIRONMENT,
  type LiveDeploymentDto,
  type ReleaseWatchFrame,
  type ReleaseWatchRequestFrame,
} from "@pier/shared/protocol";

import { execProgram, gh, PR_READ_TIMEOUT_MS, type Exec } from "./taskPrs.ts";

type Asked = ReleaseWatchRequestFrame["repos"][number];
type Answer = ReleaseWatchFrame["repos"][number];

/**
 * Compares running at once, and how long all of one request may take: less than the server waits for it. Each read
 * ends by then too (`timeLeft`), so what was read reaches the server.
 */
const COMPARES_AT_ONCE = 4;
export const RELEASE_WATCH_DEADLINE_MS = 75_000;

/**
 * The newest deployments read, by when they were created, all in one query: which of them was marked `success` last
 * is what is live. When none of them is, and there are more, which is live is not known rather than "none".
 */
const DEPLOYMENTS_READ = 100;
const DEPLOYMENTS_QUERY = `query($owner: String!, $name: String!) {
  repository(owner: $owner, name: $name) {
    deployments(environments: ["${RELEASE_ENVIRONMENT}"], first: ${DEPLOYMENTS_READ}, orderBy: {field: CREATED_AT, direction: DESC}) {
      nodes { databaseId commitOid latestStatus { state createdAt } }
      pageInfo { hasNextPage }
    }
  }
}`;

interface DeploymentNode {
  readonly databaseId?: unknown;
  readonly commitOid?: unknown;
  readonly latestStatus?: { readonly state?: unknown; readonly createdAt?: unknown } | null;
}

/** How long a read begun now may take: no longer than one read, and over by `deadline`. Throws when it is past. */
function timeLeft(deadline: number): number {
  const left = Math.min(PR_READ_TIMEOUT_MS, deadline - Date.now());
  if (left <= 0) throw new Error("there was no time left to read it");
  return left;
}

/** Of those read, the deployment marked `success` last: what is live, whichever was created first. */
function succeededLast(nodes: readonly DeploymentNode[]): LiveDeploymentDto | undefined {
  let live: LiveDeploymentDto | undefined;
  for (const node of nodes) {
    const status = node.latestStatus;
    if (status?.state !== "SUCCESS") continue;
    const { databaseId: id, commitOid: commit } = node;
    if (typeof id !== "number" || !Number.isSafeInteger(id) || id < 1) continue;
    if (typeof commit !== "string" || !/^[0-9a-f]{40,64}$/.test(commit)) continue;
    if (typeof status.createdAt !== "string" || Number.isNaN(Date.parse(status.createdAt))) continue;
    const at = new Date(status.createdAt).toISOString();
    if (live === undefined || at > live.live_at || (at === live.live_at && id > live.id)) live = { id, commit, live_at: at };
  }
  return live;
}

/**
 * The deployment to `RELEASE_ENVIRONMENT` marked `success` last, of the newest `DEPLOYMENTS_READ`; null when the
 * repository has none. Throws when it cannot say, as when none of those is marked `success` and there are more.
 */
export async function liveDeployment(exec: Exec, cwd: string, repo: string, deadline = Number.POSITIVE_INFINITY): Promise<LiveDeploymentDto | null> {
  const [owner = "", name = ""] = repo.split("/");
  const args = ["api", "graphql", "-f", `owner=${owner}`, "-f", `name=${name}`, "-f", `query=${DEPLOYMENTS_QUERY}`];
  const read = (await gh(exec, cwd, args, timeLeft(deadline))) as {
    data?: { repository?: { deployments?: { nodes?: unknown; pageInfo?: { hasNextPage?: unknown } } } | null };
  };
  const deployments = read.data?.repository?.deployments;
  if (!Array.isArray(deployments?.nodes)) throw new Error("GitHub did not list its deployments");
  const live = succeededLast(deployments.nodes as DeploymentNode[]);
  if (live !== undefined) return live;
  if (deployments.pageInfo?.hasNextPage === false) return null;
  throw new Error(`none of the newest ${DEPLOYMENTS_READ} deployments is marked success`);
}

/** Whether `commit` is in `deployed`: undefined when GitHub could not say by `deadline`. */
export async function contains(exec: Exec, cwd: string, repo: string, commit: string, deployed: string, deadline = Number.POSITIVE_INFINITY): Promise<boolean | undefined> {
  if (commit === deployed) return true;
  try {
    const args = ["api", `repos/${repo}/compare/${commit}...${deployed}?per_page=1`, "--jq", "{status}"];
    const read = (await gh(exec, cwd, args, timeLeft(deadline))) as { status?: unknown };
    if (read.status === "ahead" || read.status === "identical") return true;
    if (read.status === "behind" || read.status === "diverged") return false;
    return undefined;
  } catch {
    return undefined;
  }
}

/** Runs `each` over `items`, a few at once; an item not started by `deadline` is left undefined. */
async function inTurn<T, R>(items: readonly T[], deadline: number, each: (item: T) => Promise<R>): Promise<(R | undefined)[]> {
  const results: (R | undefined)[] = Array.from({ length: items.length }, () => undefined);
  let next = 0;
  const worker = async (): Promise<void> => {
    while (next < items.length && Date.now() < deadline) {
      const at = next++;
      // oxlint-disable-next-line no-await-in-loop -- each worker takes the next item once its last one is done.
      results[at] = await each(items[at]!);
    }
  };
  await Promise.all(Array.from({ length: Math.min(COMPARES_AT_ONCE, items.length) }, worker));
  return results;
}

/** A commit's place: in the new deployment (`live`) and in the one before (`was`), each left out when not known. */
const placed = (commit: string, inNew: boolean | undefined, inOld?: boolean): Answer["commits"][number] => ({
  commit,
  ...(inNew === undefined ? {} : { live: inNew }),
  ...(inOld === undefined ? {} : { was: inOld }),
});

async function answerRepo(exec: Exec, cwd: string, asked: Asked, deadline: number): Promise<Answer> {
  const { repo, known } = asked;
  let deployment: LiveDeploymentDto | null;
  try {
    deployment = await liveDeployment(exec, cwd, repo, deadline);
  } catch (error) {
    return { repo, commits: [], error: (error instanceof Error ? error.message : String(error)).slice(0, 2_000) };
  }
  if (deployment === null) return { repo, deployment: null, commits: [] };
  const live = deployment.commit;

  if (known?.id === deployment.id) {
    const unknown = asked.commits.filter((each) => each.live === undefined);
    const commits = await inTurn(unknown, deadline, async ({ commit }) => placed(commit, await contains(exec, cwd, repo, commit, live, deadline)));
    return { repo, deployment, commits: commits.flatMap((each, at) => each ?? [placed(unknown[at]!.commit, undefined)]) };
  }

  const forward = known === undefined ? undefined : await contains(exec, cwd, repo, known.commit, live, deadline);
  const commits = await inTurn(asked.commits, deadline, async ({ commit, live: inKnown }) => {
    const inNew = inKnown === true && forward === true ? true : await contains(exec, cwd, repo, commit, live, deadline);
    const inOld = known !== undefined && inKnown === undefined && inNew === true ? await contains(exec, cwd, repo, commit, known.commit, deadline) : undefined;
    return placed(commit, inNew, inOld);
  });
  return {
    repo,
    deployment,
    ...(forward === undefined ? {} : { forward }),
    commits: commits.flatMap((each, at) => each ?? [placed(asked.commits[at]!.commit, undefined)]),
  };
}

/** The answer to `release:watch_request`. Never rejects: what could not be read is said as such. */
export async function answerReleaseWatch(
  frame: ReleaseWatchRequestFrame,
  { exec = execProgram, cwd = homedir(), deadlineMs = RELEASE_WATCH_DEADLINE_MS }: { readonly exec?: Exec; readonly cwd?: string; readonly deadlineMs?: number } = {},
): Promise<ReleaseWatchFrame> {
  const deadline = Date.now() + deadlineMs;
  const repos: Answer[] = [];
  for (const asked of frame.repos) {
    // oxlint-disable-next-line no-await-in-loop -- one repository after the other, so the compares of one share the time left.
    repos.push(await answerRepo(exec, cwd, asked, deadline).catch((error: unknown) => ({ repo: asked.repo, commits: [], error: String(error).slice(0, 2_000) })));
  }
  return { type: "release:watch", request_id: frame.request_id, repos };
}
