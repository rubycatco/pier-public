import { useMemo } from "react";

import type { ActorDto, DocBlockDto, DocDto } from "@pier/shared/protocol";
import { ChannelIcon, CHIP, TONE } from "@pier/design/bits";
import { Segmented } from "@pier/design/Segmented";

import { docContributors, formatDocContributorsLabel } from "../docs/docPage.ts";
import { hashForTarget } from "../routes.ts";
import { channelBareName } from "../sidebar.ts";
import { Avatar } from "./Avatar.tsx";
import { formatTime } from "../time.ts";
import { DocFolderBreadcrumb } from "./DocFolder.tsx";
import { ReferencesChip } from "./References.tsx";

const STATUS_TONE = { working: TONE.active, settled: TONE.emerald, archived: TONE.neutral } as const;

/** A Doc's page shows its text, or what changed in it since an earlier version (T-1270). */
export type DocView = "text" | "changes";
const VIEWS: readonly DocView[] = ["text", "changes"];
const VIEW_LABELS: Readonly<Record<DocView, string>> = { text: "Text", changes: "Changes" };

export interface DocMastheadMetaProps {
  readonly info: DocDto;
  readonly blocks: readonly DocBlockDto[];
  readonly actorsByHandle: ReadonlyMap<string, ActorDto>;
  /** Which view the page shows; none offers no choice, as for a Doc with one version or while it is edited. */
  readonly view: DocView | undefined;
  onView(view: DocView): void;
  /** The Doc is not made yet, and there is nothing to say of it. The line keeps its place, so that nothing moves when there is. */
  readonly unmade?: boolean | undefined;
}

/** The line above a Doc's text: its folder, state, Home and version, who wrote it, and where it is mentioned. */
export function DocMastheadMeta({ info, blocks, actorsByHandle, view, onView, unmade = false }: DocMastheadMetaProps) {
  const contributors = useMemo(() => docContributors(info.created_by, blocks), [blocks, info.created_by]);
  const contributorsLabel = useMemo(() => formatDocContributorsLabel(contributors), [contributors]);
  const shownAvatars = contributors.slice(0, 4);

  return (
    <div className={`flex flex-wrap items-center gap-x-2.5 gap-y-1 text-xs text-ink-500 dark:text-ink-400 ${unmade ? "invisible" : ""}`}>
      <DocFolderBreadcrumb
        folder={info.folder ?? null}
        status={info.status === "archived" ? "archived" : undefined}
        rootLabel="Docs"
      />
      <div className="flex min-w-0 flex-wrap items-center min-h-7 gap-x-1.5 gap-y-1 max-md:order-last max-md:basis-full md:gap-x-2 md:border-l md:border-hairline md:pl-3">
        <span className={`${CHIP} ${STATUS_TONE[info.status]}`}>{info.status}</span>
        {info.status === "working" && info.settled_version !== null && (
          <span className="font-mono text-[11px] text-ink-400 tabular-nums dark:text-ink-500">
            settled v{info.settled_version}
          </span>
        )}
        {info.home !== null ? (
          <a
            href={hashForTarget(info.home.target)}
            className="inline-flex max-w-48 min-w-0 items-center gap-0.5 font-medium text-ink-700 transition-colors hover:text-ink-950 dark:text-ink-300 dark:hover:text-white"
          >
            <ChannelIcon
              kind={info.home.kind === "private" ? "private" : "channel"}
              className="size-3 shrink-0 text-ink-400 dark:text-ink-500"
            />
            <span className="truncate">{channelBareName(info.home)}</span>
            {info.home.archived_at != null && (
              <span className="shrink-0 font-normal text-ink-400 dark:text-ink-500">(archived)</span>
            )}
            {info.home.kind === "private" && <span className="sr-only"> (private channel)</span>}
          </a>
        ) : (
          <span>Everyone</span>
        )}
        <span className="inline-flex items-center gap-1.5 font-mono text-[11px] tabular-nums">
          <span aria-hidden="true" className="font-sans text-ink-300 dark:text-ink-600">
            ·
          </span>
          <span>v{info.version}</span>
        </span>
        {view !== undefined && (
          <span className="max-md:order-last max-md:ml-auto print:hidden">
            <Segmented label={`Show ${info.ref}'s text or what changed in it`} options={VIEWS} labels={VIEW_LABELS} value={view} onChange={onView} />
          </span>
        )}
        <span className="inline-flex items-center gap-1.5">
          <span aria-hidden="true" className={`text-ink-300 dark:text-ink-600 ${view === undefined ? "max-md:hidden" : ""}`}>
            ·
          </span>
          {/* On a phone the switch is in this line too, and the time says enough beside the version. */}
          <span><span className={view === undefined ? undefined : "max-md:sr-only"}>Updated </span><time dateTime={info.updated_at}>{formatTime(info.updated_at)}</time></span>
        </span>
      </div>
      <div className="ml-auto flex min-w-0 items-center gap-2">
        {contributors.length > 0 && (
          <div
            title={contributorsLabel.title}
            className="flex min-w-0 items-center gap-2 text-xs text-ink-600 dark:text-ink-300"
          >
            <span className="flex shrink-0 items-center gap-0.5 [&>span]:size-5">
              {shownAvatars.map((handle) => {
                const actor = actorsByHandle.get(handle);
                return (
                  <Avatar
                    key={handle}
                    handle={handle}
                    agent={actor?.kind === "agent"}
                    size="tiny"
                    seed={actor?.avatar_seed}
                  />
                );
              })}
            </span>
            {/* With the view switch the line is full: the avatars and their tooltip name the contributors. */}
            <span className={view === undefined ? "min-w-0 max-w-36 truncate max-md:sr-only" : "sr-only"}>{contributorsLabel.text}</span>
          </div>
        )}
        <ReferencesChip refText={info.ref} variant="compact" enabled={!unmade} />
      </div>
    </div>
  );
}
