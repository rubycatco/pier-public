/**
 * Pull requests and issues read by the daemons' `gh` (T-2720, `repo:items_request`): the server has no GitHub login.
 * One daemon that says `REPO_ITEMS_FEATURE` is asked for everything; what it could not read, for a login of its own
 * that does not reach the repository or for any other failure, the next one is asked for. Never rejects: what nobody
 * could read is left out.
 */

import { REPO_ITEMS_MAX_NUMBERS, REPO_ITEMS_MAX_REPOS, type RepoItemsFrame } from "@pier/shared/protocol";

import type { TaskPrs } from "../tasks/taskPrs.ts";
import { itemKey, type ItemRead, type ItemSource } from "./itemReader.ts";

type Asked = { readonly repo: string; readonly numbers: readonly number[] };

/** What is asked, in requests no larger than one may be. */
export function requestsFor(asked: ReadonlyMap<string, readonly number[]>): Asked[][] {
  const parts = [...asked].flatMap(([repo, numbers]) =>
    Array.from({ length: Math.ceil(numbers.length / REPO_ITEMS_MAX_NUMBERS) }, (_, at): Asked => ({
      repo,
      numbers: numbers.slice(at * REPO_ITEMS_MAX_NUMBERS, (at + 1) * REPO_ITEMS_MAX_NUMBERS),
    })),
  );
  return Array.from({ length: Math.ceil(parts.length / REPO_ITEMS_MAX_REPOS) }, (_, at) => parts.slice(at * REPO_ITEMS_MAX_REPOS, (at + 1) * REPO_ITEMS_MAX_REPOS));
}

export function daemonItems(taskPrs: Pick<TaskPrs, "repoItemsReaders" | "readRepoItems">): ItemSource {
  /** Asked first: the last one that answered, so that one that hangs is not waited for by everybody. */
  let first: string | undefined;

  return async (asked) => {
    const found = new Map<string, ItemRead>();
    const readers = (taskPrs.repoItemsReaders?.() ?? []).toSorted((a, b) => Number(b === first) - Number(a === first));
    let left = new Map([...asked].map(([repo, numbers]) => [repo.toLowerCase(), numbers] as const));
    for (const runnerId of readers) {
      if (left.size === 0) break;
      // oxlint-disable-next-line no-await-in-loop -- the next daemon is asked only for what this one could not read.
      const answers = await Promise.all(requestsFor(left).map((repos) => taskPrs.readRepoItems?.(runnerId, { repos }).catch((): RepoItemsFrame | undefined => undefined)));
      if (answers.some((answer) => answer !== undefined)) first = runnerId;
      for (const answer of answers) {
        for (const each of answer?.repos ?? []) {
          for (const item of each.items) found.set(itemKey(each.repo, item.number), { item, public: each.public === true });
          for (const number of each.absent) found.set(itemKey(each.repo, number), "absent");
        }
      }
      left = new Map([...left].flatMap(([repo, numbers]) => {
        const unread = numbers.filter((number) => !found.has(itemKey(repo, number)));
        return unread.length === 0 ? [] : [[repo, unread] as const];
      }));
    }
    return found;
  };
}
