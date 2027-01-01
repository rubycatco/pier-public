/** What the server may ask a daemon of pull requests and issues, and what it may answer (T-2720, protocol/repoItems.ts). */

import { z } from "zod";

import {
  REPO_ITEM_LABEL_MAX,
  REPO_ITEM_LABELS_MAX,
  REPO_ITEM_TITLE_MAX,
  REPO_ITEMS_LIST_MAX,
  REPO_ITEMS_MAX_NUMBERS,
  REPO_ITEMS_MAX_REPOS,
} from "../protocol/index.ts";
import { githubRepoName } from "./releaseWatch.ts";

const requestId = z.string().min(1).max(100);
const time = z.iso.datetime({ offset: true });
const itemNumber = z.number().int().min(1).max(Number.MAX_SAFE_INTEGER);

export const repoItemsRequestSchema = z.object({
  type: z.literal("repo:items_request"),
  request_id: requestId,
  repos: z
    .array(z.object({ repo: githubRepoName, numbers: z.array(itemNumber).max(REPO_ITEMS_MAX_NUMBERS), open: z.boolean().optional() }))
    .max(REPO_ITEMS_MAX_REPOS),
});

const itemSchema = z.object({
  number: itemNumber,
  kind: z.enum(["pull", "issue"]),
  state: z.enum(["open", "draft", "merged", "closed"]),
  // Twice as many: a character of a title may take two of a string's.
  title: z.string().max(REPO_ITEM_TITLE_MAX * 2),
  author: z.string().max(100),
  association: z.string().max(50),
  labels: z.array(z.string().max(REPO_ITEM_LABEL_MAX * 2)).max(REPO_ITEM_LABELS_MAX),
  checks: z.enum(["passed", "failed", "running"]).optional(),
  created_at: time,
  updated_at: time,
  closed_at: time.optional(),
});

const listSchema = z.object({ total: z.number().int().min(0), items: z.array(itemSchema).max(REPO_ITEMS_LIST_MAX) });

export const repoItemsFrameSchema = z.object({
  type: z.literal("repo:items"),
  request_id: requestId,
  repos: z
    .array(
      z.object({
        repo: githubRepoName,
        public: z.boolean().optional(),
        items: z.array(itemSchema).max(REPO_ITEMS_MAX_NUMBERS),
        absent: z.array(itemNumber).max(REPO_ITEMS_MAX_NUMBERS),
        open_pulls: listSchema.optional(),
        open_issues: listSchema.optional(),
        error: z.string().max(2_000).optional(),
        missing: z.boolean().optional(),
      }),
    )
    .max(REPO_ITEMS_MAX_REPOS),
});
