/** What the server may ask a daemon of other repositories' deployments, and what it may answer (T-1305, releaseWatch.ts). */

import { z } from "zod";

import { RELEASE_WATCH_MAX_COMMITS, RELEASE_WATCH_MAX_REPOS } from "../protocol/index.ts";

const requestId = z.string().min(1).max(100);
/** `owner/name`, as GitHub allows them. */
export const githubRepoName = z.string().regex(/^[\w.-]{1,100}\/[\w.-]{1,100}$/);
const commit = z.string().regex(/^[0-9a-f]{40,64}$/);
const deploymentId = z.number().int().min(1).max(Number.MAX_SAFE_INTEGER);

export const releaseWatchRequestSchema = z.object({
  type: z.literal("release:watch_request"),
  request_id: requestId,
  repos: z
    .array(
      z.object({
        repo: githubRepoName,
        known: z.object({ id: deploymentId, commit }).optional(),
        commits: z.array(z.object({ commit, live: z.boolean().optional() })).max(RELEASE_WATCH_MAX_COMMITS),
      }),
    )
    .max(RELEASE_WATCH_MAX_REPOS),
});

export const releaseWatchFrameSchema = z.object({
  type: z.literal("release:watch"),
  request_id: requestId,
  repos: z
    .array(
      z.object({
        repo: githubRepoName,
        deployment: z.object({ id: deploymentId, commit, live_at: z.iso.datetime({ offset: true }) }).nullable().optional(),
        forward: z.boolean().optional(),
        commits: z
          .array(z.object({ commit, live: z.boolean().optional(), was: z.boolean().optional() }))
          .max(RELEASE_WATCH_MAX_COMMITS),
        error: z.string().max(2_000).optional(),
      }),
    )
    .max(RELEASE_WATCH_MAX_REPOS),
});
