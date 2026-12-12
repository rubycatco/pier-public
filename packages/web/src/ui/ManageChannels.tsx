import {
  useCallback,
  useMemo,
  useRef,
  useState,
  type FormEvent,
  type KeyboardEvent,
} from "react";
import { HANDLE_PATTERN, type ManagedAgentDto } from "@pier/shared/protocol";
import { channelVisibilityCopy } from "../channels/channelDetails.ts";
import {
  buildChannelsSectionSummary,
  DEFAULT_CHANNEL_LIST_FILTER,
  filterManagedChannels,
  type ChannelListFilter,
  type ChannelVisibilityFilter,
  type ManagedChannelView,
} from "../manage/manageView.ts";
import { hashForDoc, hashForTarget } from "../routes.ts";
import {
  ALERT,
  ChannelIcon,
  CHIP,
  DANGER_BUTTON,
  FIELD,
  formatTime,
  Icon,
  OUTLINE_BUTTON,
  PRESSED_BUTTON,
  PRIMARY_BUTTON,
  QUIET_BUTTON,
  REF,
  TONE,
} from "./bits.tsx";
import {
  ChannelGuideControl,
  ChannelJoinedRoster,
  ChannelRename,
  useChannelSettingsActions,
} from "./ChannelRoster.tsx";
import { messageOf, useManagedChannels, useSession } from "./session.ts";
import { FilterSearchInput, FORM_CARD, LABEL, LIST, NAME_RULE, NOTE, useRefresh } from "./ManageShared.tsx";

export function Channels({
  channelsQuery,
  managedAgents,
}: {
  readonly channelsQuery: ReturnType<typeof useManagedChannels>;
  readonly managedAgents: readonly ManagedAgentDto[];
}) {
  const [channelsOpen, setChannelsOpen] = useState(false);
  const [adding, setAdding] = useState(false);
  // Keyed by immutable `channel.id` so renaming, archiving, or unarchiving keeps its panel expanded.
  const [openId, setOpenId] = useState<string>();
  const [filter, setFilter] = useState<ChannelListFilter>(DEFAULT_CHANNEL_LIST_FILTER);
  const addButtonRef = useRef<HTMLButtonElement>(null);

  const closeAdd = useCallback(() => {
    setAdding(false);
    queueMicrotask(() => addButtonRef.current?.focus({ preventScroll: true }));
  }, []);

  const rawChannels = channelsQuery.data?.channels;
  const filtered = useMemo(() => filterManagedChannels(rawChannels ?? [], filter), [rawChannels, filter]);
  const sectionSummary = useMemo(() => buildChannelsSectionSummary(filtered.counts), [filtered.counts]);
  const totalAny = filtered.counts.totalOpen + filtered.counts.totalArchived;

  const visibilityTabs: readonly {
    readonly value: ChannelVisibilityFilter;
    readonly label: string;
    readonly count: number;
  }[] = [
    { value: "all", label: "All", count: filtered.counts.all },
    { value: "public", label: "Public", count: filtered.counts.public },
    ...(filtered.counts.totalPrivate > 0 || filter.visibility === "private"
      ? [{ value: "private" as const, label: "Private", count: filtered.counts.private }]
      : []),
    ...(filtered.counts.totalGuided > 0 || filter.visibility === "guided"
      ? [{ value: "guided" as const, label: "With guide", count: filtered.counts.guided }]
      : []),
    ...(filtered.counts.totalArchived > 0 || filter.visibility === "archived"
      ? [{ value: "archived" as const, label: "Archived", count: filtered.counts.archived }]
      : []),
  ];

  const archivedShortcutActive = channelsOpen && filter.visibility === "archived";

  return (
    <section
      id="manage-channels"
      aria-labelledby="manage-channels-heading"
      className="border-t border-ink-200 pt-4 pb-6 dark:border-ink-800"
    >
      <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-2">
        <button
          type="button"
          aria-expanded={channelsOpen}
          aria-controls="manage-channels-body"
          onClick={() => setChannelsOpen((open) => !open)}
          className="group -ml-1.5 flex min-w-0 items-center gap-2 rounded-md px-1.5 py-1 pointer-coarse:min-h-11 text-left transition-colors hover:bg-ink-100/80 dark:hover:bg-ink-800/60"
        >
          <Icon
            name="chevronDown"
            className={`size-4 shrink-0 text-ink-400 transition-transform group-hover:text-ink-600 dark:group-hover:text-ink-200 ${
              channelsOpen ? "" : "-rotate-90"
            }`}
          />
          <h2 id="manage-channels-heading" className="text-[15px] font-semibold">
            Channels
          </h2>
          {rawChannels !== undefined && (
            <span className={`${CHIP} font-mono tabular-nums ${TONE.neutral}`}>
              {sectionSummary.openCount}
            </span>
          )}
          {sectionSummary.detailNotes.length > 0 && (
            <span className="truncate text-xs text-ink-500 tabular-nums max-sm:hidden dark:text-ink-400">
              {sectionSummary.detailNotes.join(" · ")}
            </span>
          )}
        </button>

        <div className="flex shrink-0 flex-wrap items-center gap-1.5">
          {sectionSummary.archivedCount > 0 && (
            <button
              type="button"
              aria-pressed={archivedShortcutActive}
              onClick={() => {
                if (archivedShortcutActive && filter.query === "") {
                  setFilter(DEFAULT_CHANNEL_LIST_FILTER);
                } else {
                  setChannelsOpen(true);
                  setFilter({ ...DEFAULT_CHANNEL_LIST_FILTER, visibility: "archived" });
                }
              }}
              className={`${archivedShortcutActive ? PRESSED_BUTTON : QUIET_BUTTON} tabular-nums`}
            >
              {sectionSummary.archivedCount} archived
            </button>
          )}
          <button
            ref={addButtonRef}
            type="button"
            aria-expanded={adding}
            className={adding ? PRESSED_BUTTON : OUTLINE_BUTTON}
            onClick={() => setAdding((open) => !open)}
          >
            New channel
          </button>
        </div>
      </div>

      {adding && (
        <AddChannel
          agentHandles={managedAgents.map((agent) => agent.handle)}
          onDone={closeAdd}
        />
      )}

      {channelsOpen && (
        <div id="manage-channels-body" className="mt-2.5">
          <p className={NOTE}>
            Joined agents watch a channel for new top-level messages or stand by until @mentioned.
          </p>

          {rawChannels === undefined ? (
            <p className="mt-2.5 text-sm text-ink-500">
              {channelsQuery.error === null ? "Loading…" : messageOf(channelsQuery.error)}
            </p>
          ) : totalAny === 0 ? (
            <div className="mt-2.5 rounded-lg border border-dashed border-ink-200 px-4 py-6 text-center dark:border-ink-800">
              <p className="text-sm text-ink-500 dark:text-ink-400">
                No channels yet. Click New channel above to create one.
              </p>
            </div>
          ) : (
            <>
              {(totalAny > 1 || filtered.counts.totalArchived > 0 || filtered.hasActiveFilter) && (
                <div className="mt-2.5 space-y-2">
                  <div className="flex flex-wrap items-center gap-2">
                    <FilterSearchInput
                      label="Filter channels"
                      placeholder="Search #channel, former name, guide D-n…"
                      value={filter.query}
                      onChange={(query) => setFilter((current) => ({ ...current, query }))}
                    />
                  </div>

                  {(visibilityTabs.length > 2 || filtered.hasActiveFilter) && (
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div
                        role="group"
                        aria-label="Filter channels by visibility"
                        className="inline-flex max-w-full flex-wrap items-center gap-0.5 rounded-md bg-ink-200/65 p-0.5 ring-1 ring-ink-300/50 ring-inset dark:bg-ink-800/80 dark:ring-ink-700/60"
                      >
                        {visibilityTabs.map((tab) => {
                          const active = filter.visibility === tab.value;
                          return (
                            <button
                              key={tab.value}
                              type="button"
                              aria-pressed={active}
                              onClick={() => setFilter((current) => ({ ...current, visibility: tab.value }))}
                              className={`inline-flex h-5 items-center justify-center gap-1 rounded-sm px-2 sm:px-2.5 text-xs font-medium transition-colors ${
                                active
                                  ? "bg-white text-ink-900 shadow-xs ring-1 ring-ink-200/80 dark:bg-ink-700 dark:text-white dark:ring-ink-600/80"
                                  : "text-ink-600 hover:text-ink-900 dark:text-ink-400 dark:hover:text-ink-100"
                              }`}
                            >
                              <span>{tab.label}</span>
                              <span
                                className={`font-mono text-[11px] tabular-nums ${
                                  active ? "text-ink-500 dark:text-ink-300" : "text-ink-400 dark:text-ink-500"
                                }`}
                              >
                                {tab.count}
                              </span>
                            </button>
                          );
                        })}
                      </div>

                      {filtered.hasActiveFilter && (
                        <button
                          type="button"
                          className={`${QUIET_BUTTON} text-xs`}
                          onClick={() => setFilter(DEFAULT_CHANNEL_LIST_FILTER)}
                        >
                          Reset filters
                        </button>
                      )}
                    </div>
                  )}
                </div>
              )}

              {filtered.items.length === 0 ? (
                <div className="mt-2.5 rounded-lg border border-dashed border-ink-200 px-4 py-6 text-center dark:border-ink-800">
                  <p className="text-sm text-ink-500 dark:text-ink-400">
                    {filter.visibility === "archived" && filter.query.trim() === ""
                      ? "No archived channels."
                      : "No channels match this filter."}
                  </p>
                  {filtered.hasActiveFilter && (
                    <div className="mt-3 flex justify-center">
                      <button
                        type="button"
                        className={OUTLINE_BUTTON}
                        onClick={() => setFilter(DEFAULT_CHANNEL_LIST_FILTER)}
                      >
                        Reset filters
                      </button>
                    </div>
                  )}
                </div>
              ) : (
                <ul className={LIST}>
                  {filtered.items.map((row) => (
                    <ChannelManageRow
                      key={row.channel.id}
                      row={row}
                      expanded={openId === row.channel.id}
                      onToggle={() => setOpenId(openId === row.channel.id ? undefined : row.channel.id)}
                      onShowArchived={() => {
                        setChannelsOpen(true);
                        setFilter((current) => ({ ...current, visibility: "archived" }));
                        setOpenId(row.channel.id);
                      }}
                      onShowOpen={() => {
                        setChannelsOpen(true);
                        setFilter((current) =>
                          current.visibility === "archived" ? { ...current, visibility: "all" } : current,
                        );
                        setOpenId(row.channel.id);
                      }}
                    />
                  ))}
                </ul>
              )}
            </>
          )}
        </div>
      )}
    </section>
  );
}

function ChannelManageRow({
  row,
  expanded,
  onToggle,
  onShowArchived,
  onShowOpen,
}: {
  readonly row: ManagedChannelView;
  readonly expanded: boolean;
  onToggle(): void;
  onShowArchived(): void;
  onShowOpen(): void;
}) {
  const { channel, name, kind, archivedAt, attention } = row;
  const archived = archivedAt !== null;
  const openHref = archived ? hashForTarget(channel.id) : hashForTarget(`#${name}`);
  return (
    <li>
      <div className="flex min-w-0 items-center">
        <button
          type="button"
          className="flex min-w-0 flex-1 items-center gap-2 px-3.5 py-2 pointer-coarse:min-h-11 text-left text-sm transition-colors hover:bg-ink-50 dark:hover:bg-ink-900/60"
          aria-expanded={expanded}
          onClick={onToggle}
        >
          <ChannelIcon kind={kind} className="size-4 shrink-0 text-ink-400" />
          <span className={`min-w-0 truncate font-medium ${archived ? "text-ink-500 dark:text-ink-400" : ""}`}>
            {name}
          </span>
          {kind === "private" && <span className={`${CHIP} shrink-0 ${TONE.neutral}`}>private</span>}
          {archived && <span className={`${CHIP} shrink-0 ${TONE.neutral}`}>archived</span>}
          {!archived && channel.guide != null && (
            <span className={`${CHIP} shrink-0 ${TONE.neutral}`}>guide {channel.guide.doc}</span>
          )}
          {attention !== null && (
            <span className="ml-auto shrink-0 text-xs text-ink-500 tabular-nums max-sm:hidden">{attention}</span>
          )}
          <Icon
            name="chevronDown"
            className={`${attention === null ? "ml-auto" : "max-sm:ml-auto"} size-3.5 shrink-0 text-ink-400 transition-transform ${
              expanded ? "rotate-180" : ""
            }`}
          />
        </button>
        <a
          href={openHref}
          aria-label={archived ? `Open archived #${name}` : `Open #${name}`}
          className="mr-2 inline-flex h-6 shrink-0 items-center rounded-md px-2 text-xs font-medium text-ink-600 transition-colors hover:bg-ink-100 hover:text-ink-900 dark:text-ink-400 dark:hover:bg-ink-800 dark:hover:text-ink-100"
        >
          Open
        </a>
      </div>
      {expanded &&
        (archived ? (
          <ExpandedArchivedChannel row={row} onUnarchived={onShowOpen} />
        ) : (
          <ExpandedOpenChannel row={row} onArchived={onShowArchived} />
        ))}
    </li>
  );
}

function ExpandedOpenChannel({
  row,
  onArchived,
}: {
  readonly row: ManagedChannelView;
  onArchived(): void;
}) {
  const { api } = useSession();
  const refresh = useRefresh();
  const { channel, name, kind, formerNames } = row;
  const actions = useChannelSettingsActions(name);
  const visibility = channelVisibilityCopy(kind);
  const [renaming, setRenaming] = useState(false);
  const [confirmingArchive, setConfirmingArchive] = useState(false);
  const [archiving, setArchiving] = useState(false);
  const [archiveProblem, setArchiveProblem] = useState<string>();
  const guide = channel.guide ?? null;

  const archive = (event: FormEvent): void => {
    event.preventDefault();
    if (archiving) return;
    setArchiving(true);
    setArchiveProblem(undefined);
    api.archiveChannel(channel.id).then(
      () => {
        setArchiving(false);
        setConfirmingArchive(false);
        refresh();
        onArchived();
      },
      (error: unknown) => {
        setArchiving(false);
        setArchiveProblem(messageOf(error));
      },
    );
  };

  return (
    <div className="space-y-4 border-t border-ink-100 bg-ink-50/35 pt-3.5 pr-3.5 pb-4 pl-4 sm:pl-9 dark:border-ink-800/80 dark:bg-ink-900/25">
      {renaming ? (
        <ChannelRename channelName={name} onDone={() => setRenaming(false)} />
      ) : (
        <div className="flex flex-wrap items-start justify-between gap-2">
          <div className="min-w-0 flex-1 basis-52 space-y-1">
            <p className={NOTE}>{visibility.note}</p>
            {formerNames.length > 0 && (
              <p className={NOTE}>
                Formerly {formerNames.map((old) => `#${old}`).join(", ")} — old links still resolve while open.
              </p>
            )}
          </div>
          <div className="flex shrink-0 flex-wrap items-center gap-1.5">
            <button
              type="button"
              onClick={() => {
                setConfirmingArchive(false);
                setRenaming(true);
              }}
              className={`${OUTLINE_BUTTON} px-2.5 py-1 text-xs`}
            >
              Rename
            </button>
            <button
              type="button"
              aria-expanded={confirmingArchive}
              onClick={() => {
                setArchiveProblem(undefined);
                setConfirmingArchive((open) => !open);
              }}
              className={`${confirmingArchive ? PRESSED_BUTTON : QUIET_BUTTON} px-2.5 py-1 text-xs`}
            >
              Archive
            </button>
            <a href={hashForTarget(`#${name}`)} className={`${OUTLINE_BUTTON} px-2.5 py-1 text-xs`}>
              Open #{name}
            </a>
          </div>
        </div>
      )}

      {confirmingArchive && !renaming && (
        <form
          onSubmit={archive}
          onKeyDown={(event) => {
            if (event.key === "Escape" && !archiving) {
              event.preventDefault();
              setConfirmingArchive(false);
            }
          }}
          className="space-y-2.5 rounded-lg bg-white p-3 ring-1 ring-ink-200 ring-inset dark:bg-ink-950/70 dark:ring-ink-800"
        >
          <p className="text-xs leading-relaxed text-ink-700 dark:text-ink-300">
            Archive <span className="font-semibold">#{name}</span>? It becomes read-only and leaves the channel list,
            active Runs in it and its threads stop, pending wakes are canceled, and the name #{name} is freed. History
            stays readable and can be unarchived later.
          </p>
          <div className="flex flex-wrap items-center gap-2">
            <button type="submit" className={DANGER_BUTTON} disabled={archiving}>
              {archiving ? "Archiving…" : "Archive channel"}
            </button>
            <button
              type="button"
              className={QUIET_BUTTON}
              disabled={archiving}
              onClick={() => setConfirmingArchive(false)}
            >
              Cancel
            </button>
          </div>
          {archiveProblem !== undefined && (
            <p role="alert" className={ALERT}>
              {archiveProblem}
            </p>
          )}
        </form>
      )}

      <div className="space-y-1.5 text-sm">
        <span className={LABEL}>Guide</span>
        {guide !== null && (
          <a
            href={hashForDoc(guide.doc)}
            className="flex max-w-md min-w-0 items-center gap-2 rounded-md border border-ink-200 bg-white px-2.5 py-1.5 text-xs transition-colors hover:border-ink-300 dark:border-ink-800 dark:bg-ink-950/70"
          >
            <span className={REF}>{guide.doc}</span>
            <span className="min-w-0 flex-1 truncate font-medium text-ink-900 dark:text-ink-100">{guide.title}</span>
            <span className="shrink-0 text-ink-400 tabular-nums">v{guide.version}</span>
          </a>
        )}
        <ChannelGuideControl channel={{ id: channel.id, name }} guide={guide} actions={actions} showOpenLink={false} />
        <p className={NOTE}>An agent's new session here is shown the guide, and later what changed in it.</p>
      </div>

      <ChannelJoinedRoster
        channelId={channel.id}
        channelName={name}
        actions={actions}
      />
    </div>
  );
}

function ExpandedArchivedChannel({
  row,
  onUnarchived,
}: {
  readonly row: ManagedChannelView;
  onUnarchived(): void;
}) {
  const { api } = useSession();
  const refresh = useRefresh();
  const { channel, name, kind, archivedAt, formerNames } = row;
  const guide = channel.guide ?? null;
  const [busy, setBusy] = useState(false);
  const [renamingRestore, setRenamingRestore] = useState(false);
  const [newName, setNewName] = useState("");
  const [problem, setProblem] = useState<string>();

  const runUnarchive = (chosenName?: string): void => {
    if (busy) return;
    setBusy(true);
    setProblem(undefined);
    api.unarchiveChannel(channel.id, chosenName === undefined ? undefined : { name: chosenName }).then(
      () => {
        setBusy(false);
        setRenamingRestore(false);
        setNewName("");
        refresh();
        onUnarchived();
      },
      (error: unknown) => {
        setBusy(false);
        const text = messageOf(error);
        setProblem(text);
        if (chosenName === undefined) {
          setRenamingRestore(true);
        }
      },
    );
  };

  const submitRenameRestore = (event: FormEvent): void => {
    event.preventDefault();
    const cleaned = newName.trim().replace(/^#/, "");
    if (cleaned === "") return;
    runUnarchive(cleaned);
  };

  return (
    <div className="space-y-3.5 border-t border-ink-100 bg-ink-50/35 pt-3.5 pr-3.5 pb-4 pl-4 sm:pl-9 dark:border-ink-800/80 dark:bg-ink-900/25">
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="min-w-0 flex-1 basis-52 space-y-1">
          <p className={NOTE}>
            Archived {archivedAt === null ? "" : formatTime(archivedAt)}.{" "}
            {kind === "private"
              ? "Only existing channel members can read its history."
              : "Everyone in the workspace can still read its history."}
          </p>
          {formerNames.length > 0 && (
            <p className={NOTE}>Formerly {formerNames.map((old) => `#${old}`).join(", ")}.</p>
          )}
          <p className={NOTE}>
            Unarchiving restores its membership, watching settings, and guide. Unhandled mentions from before archiving
            may wake agents again.
          </p>
        </div>
        <div className="flex shrink-0 flex-wrap items-center gap-1.5">
          <button
            type="button"
            disabled={busy}
            onClick={() => runUnarchive()}
            className={`${OUTLINE_BUTTON} px-2.5 py-1 text-xs`}
          >
            {busy && !renamingRestore ? "Unarchiving…" : "Unarchive"}
          </button>
          <a href={hashForTarget(channel.id)} className={`${OUTLINE_BUTTON} px-2.5 py-1 text-xs`}>
            Open history
          </a>
        </div>
      </div>

      {renamingRestore && (
        <form
          onSubmit={submitRenameRestore}
          onKeyDown={(event) => {
            if (event.key === "Escape" && !busy) {
              event.preventDefault();
              setRenamingRestore(false);
              setProblem(undefined);
            }
          }}
          className="space-y-2 rounded-lg bg-white p-3 ring-1 ring-ink-200 ring-inset dark:bg-ink-950/70 dark:ring-ink-800"
        >
          <p className="text-xs text-ink-700 dark:text-ink-300">
            Choose a different name to unarchive <span className="font-semibold">#{name}</span> without moving the open
            channel using that name.
          </p>
          <div className="flex flex-wrap items-end gap-2">
            <label className="flex max-w-full min-w-0 flex-col gap-1">
              <span className={LABEL}>New channel name</span>
              <input
                className={`${FIELD} w-48 max-w-full`}
                value={newName}
                onChange={(event) => setNewName(event.target.value)}
                placeholder={`${name}-archive`}
                pattern={HANDLE_PATTERN.source}
                title={NAME_RULE}
                autoFocus
                required
                disabled={busy}
              />
            </label>
            <button type="submit" className={PRIMARY_BUTTON} disabled={busy || newName.trim() === ""}>
              {busy ? "Unarchiving…" : "Unarchive with new name"}
            </button>
            <button
              type="button"
              className={QUIET_BUTTON}
              disabled={busy}
              onClick={() => {
                setRenamingRestore(false);
                setProblem(undefined);
              }}
            >
              Cancel
            </button>
          </div>
          {problem !== undefined && (
            <p role="alert" className={ALERT}>
              {problem}
            </p>
          )}
        </form>
      )}

      {!renamingRestore && problem !== undefined && (
        <p role="alert" className={ALERT}>
          {problem}
        </p>
      )}

      {guide !== null && (
        <div className="space-y-1.5 text-sm">
          <span className={LABEL}>Guide (kept for unarchive)</span>
          <a
            href={hashForDoc(guide.doc)}
            className="flex max-w-md min-w-0 items-center gap-2 rounded-md border border-ink-200 bg-white px-2.5 py-1.5 text-xs transition-colors hover:border-ink-300 dark:border-ink-800 dark:bg-ink-950/70"
          >
            <span className={REF}>{guide.doc}</span>
            <span className="min-w-0 flex-1 truncate font-medium text-ink-900 dark:text-ink-100">{guide.title}</span>
            <span className="shrink-0 text-ink-400 tabular-nums">v{guide.version}</span>
          </a>
        </div>
      )}
    </div>
  );
}

function AddChannel({
  agentHandles,
  onDone,
}: {
  readonly agentHandles: readonly string[];
  onDone(): void;
}) {
  const { api } = useSession();
  const refresh = useRefresh();
  const [name, setName] = useState("");
  const [isPrivate, setPrivate] = useState(false);
  const [selectedAgents, setSelectedAgents] = useState<ReadonlySet<string>>(() => new Set());
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string>();

  const toggleAgent = (handle: string): void => {
    setSelectedAgents((prev) => {
      const next = new Set(prev);
      if (next.has(handle)) next.delete(handle);
      else next.add(handle);
      return next;
    });
  };

  const onFormKeyDown = (event: KeyboardEvent<HTMLFormElement>): void => {
    if (event.key === "Escape" && !busy) {
      event.preventDefault();
      onDone();
    }
  };

  const add = (event: FormEvent): void => {
    event.preventDefault();
    setBusy(true);
    setProblem(undefined);
    api
      .createChannel({
        name,
        private: isPrivate,
        ...(selectedAgents.size > 0 ? { members: [...selectedAgents] } : {}),
      })
      .then(
        () => {
          refresh();
          onDone();
        },
        (error: unknown) => {
          setBusy(false);
          setProblem(messageOf(error));
        },
      );
  };

  return (
    <form className={FORM_CARD} onSubmit={add} onKeyDown={onFormKeyDown} aria-label="New channel">
      <div className="flex flex-wrap items-end gap-3">
        <label className="flex max-w-full min-w-0 flex-col gap-1">
          <span className={LABEL}>Name</span>
          <input
            className={`${FIELD} w-48 max-w-full`}
            value={name}
            onChange={(event) => setName(event.target.value)}
            placeholder="design"
            pattern={HANDLE_PATTERN.source}
            title={NAME_RULE}
            required
            autoFocus
          />
        </label>
        <label className="flex items-center gap-2 pb-1 text-sm">
          <input
            type="checkbox"
            className="size-4 shrink-0 accent-ink-900 dark:accent-ink-100"
            checked={isPrivate}
            onChange={(event) => setPrivate(event.target.checked)}
          />
          Private: seen only by its members
        </label>
      </div>

      {agentHandles.length > 0 && (
        <div>
          <span className={LABEL}>Add agents now (optional)</span>
          <div className="mt-1.5 flex flex-wrap gap-1.5">
            {agentHandles.map((handle) => {
              const chosen = selectedAgents.has(handle);
              return (
                <button
                  key={handle}
                  type="button"
                  aria-pressed={chosen}
                  onClick={() => toggleAgent(handle)}
                  className={`inline-flex h-6 items-center gap-1 rounded-md px-2 text-xs font-medium transition-colors ${
                    chosen
                      ? "bg-ink-900 text-white dark:bg-ink-100 dark:text-ink-900"
                      : "bg-white text-ink-600 ring-1 ring-ink-200 ring-inset hover:bg-ink-100 hover:text-ink-900 dark:bg-ink-950 dark:text-ink-300 dark:ring-ink-700 dark:hover:bg-ink-800"
                  }`}
                >
                  <span>@{handle}</span>
                </button>
              );
            })}
          </div>
        </div>
      )}

      <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5">
        <button type="submit" className={PRIMARY_BUTTON} disabled={busy}>
          {busy ? "Creating…" : "Create channel"}
        </button>
        <button type="button" className={QUIET_BUTTON} disabled={busy} onClick={onDone}>
          Cancel
        </button>
        <p className={NOTE}>You join it as its admin; add or configure watching agents below anytime.</p>
      </div>

      {problem !== undefined && (
        <p role="alert" className={ALERT}>
          {problem}
        </p>
      )}
    </form>
  );
}
