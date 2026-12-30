import type { MessageDto, TaskDto } from "@pier/shared/protocol";

export interface ReleaseAnnouncement {
  /** `v1.2.0 (d81d022)` or `d81d022` of the server's own build; `3b90c62` of another repository's deployment. */
  readonly version: string;
  /** How many pull requests the server's own build added; absent of another repository's, which counts only those of Tasks here. */
  readonly total?: string;
  /** The repository of another's deployment (server `tasks/releaseWatch.ts`, T-1305); absent of the server's own build. */
  readonly repo?: string;
  /** Where that deployment went live, such as `production`; given with `repo`. */
  readonly environment?: string;
  /** In the order of their numbers. */
  readonly tasks: readonly { ref: string; prs: string; title: string | undefined }[];
}

const OWN = /^is live at (v\d[\w.+-]* \([a-f0-9]{7}\)|[a-f0-9]{7}), with (\d+) new pull requests?\. From Tasks here: (.+)\.$/;
const ELSEWHERE = /^sees ([\w.-]+\/[\w.-]+) live at ([a-f0-9]{7}) \(([\w.-]+)\)\. From Tasks here: (.+)\.$/;

/**
 * Only a Home summary, of the server's own build (tasks/announceRelease.ts, with a release-wide total) or of another
 * repository's deployment (tasks/releaseWatch.ts), lists the Tasks local to this Home. Leave a workroom event or an
 * unfamiliar format intact, including any detail we cannot account for.
 */
export function parseReleaseAnnouncement(
  message: Pick<MessageDto, "by_server" | "kind" | "content">,
  tasksByRef?: ReadonlyMap<string, Pick<TaskDto, "title">>,
): ReleaseAnnouncement | undefined {
  if (message.kind !== "event" || !message.by_server) return undefined;
  const own = OWN.exec(message.content);
  const elsewhere = own ? null : ELSEWHERE.exec(message.content);
  const [version, total, list] = own ? [own[1], own[2], own[3]] : elsewhere ? [elsewhere[2], undefined, elsewhere[4]] : [];
  if (!version || !list || (own && !total)) return undefined;

  const tasks = [];
  for (const item of list.split(/, (?=T-)/)) {
    const pair = /^(T-[1-9]\d{0,14}) \((PRs? #\d+(?:, #\d+)*)\)$/.exec(item);
    if (!pair?.[1] || !pair[2]) return undefined;
    tasks.push({ ref: pair[1], prs: pair[2], title: tasksByRef?.get(pair[1])?.title });
  }
  return { version, ...(total === undefined ? {} : { total }), ...(elsewhere?.[1] && elsewhere[3] ? { repo: elsewhere[1], environment: elsewhere[3] } : {}), tasks };
}

/** Whether two releases belong under one heading: both the server's own, or of one repository in one environment. */
export function sameReleases(one: ReleaseAnnouncement, other: ReleaseAnnouncement): boolean {
  return one.repo === other.repo && one.environment === other.environment;
}

/**
 * The pull requests a release row counts: all the server's own build added, or, of another repository's deployment,
 * those of Tasks here (server `tasks/releaseWatch.ts`), each once though two Tasks share it.
 */
export function releaseCount(release: Pick<ReleaseAnnouncement, "total" | "tasks">): string {
  if (release.total !== undefined) return release.total === "1" ? "1 PR" : `${release.total} PRs`;
  const here = new Set(release.tasks.flatMap((task) => task.prs.match(/#\d+/g) ?? [])).size;
  return `${here} ${here === 1 ? "PR" : "PRs"} here`;
}
