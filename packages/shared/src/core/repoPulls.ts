/** What the server may ask a daemon of the pull requests closed in followed repositories, and what it may answer (T-1344). */

import { z } from "zod";

import { CHANNEL_REPOS_MAX, REPO_PULL_TITLE_MAX, REPO_PULLS_MAX_PAGES, REPO_PULLS_MAX_REPOS, type ChannelReposBody } from "../protocol/index.ts";
import { githubRepoName } from "./releaseWatch.ts";

const requestId = z.string().min(1).max(100);
const time = z.iso.datetime({ offset: true });

export const channelReposBodySchema: z.ZodType<ChannelReposBody, unknown> = z.strictObject({
  github_repos: z.array(z.string().trim().pipe(githubRepoName)).max(CHANNEL_REPOS_MAX),
});

export const repoPullsRequestSchema = z.object({
  type: z.literal("repo:pulls_request"),
  request_id: requestId,
  repos: z.array(z.object({ repo: githubRepoName, since: time })).max(REPO_PULLS_MAX_REPOS),
});

export const repoPullsFrameSchema = z.object({
  type: z.literal("repo:pulls"),
  request_id: requestId,
  repos: z
    .array(
      z.object({
        repo: githubRepoName,
        read: z.enum(["all", "cut", "partial"]),
        pulls: z
          .array(
            z.object({
              number: z.number().int().min(1).max(Number.MAX_SAFE_INTEGER),
              title: z.string().max(REPO_PULL_TITLE_MAX * 2),
              author: z.string().max(100),
              merged: z.boolean(),
              closed_at: time,
            }),
          )
          .max(REPO_PULLS_MAX_PAGES * 100),
        cut_at: time.optional(),
        error: z.string().max(2_000).optional(),
        missing: z.boolean().optional(),
      }),
    )
    .max(REPO_PULLS_MAX_REPOS),
});
