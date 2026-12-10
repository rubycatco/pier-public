import { useQueryClient, type QueryClient } from "@tanstack/react-query";
import { useMemo, useState } from "react";

import type { ChannelGuideDto, CredentialLimitDto } from "@pier/shared/protocol";

import { limitNote, runtimeName } from "../agents/agentDetails.ts";
import { ApiError } from "../api/client.ts";
import {
  partitionChannelMembers,
  ROSTER_RESTRICTED_NOTE,
  STANDBY_GROUP_NOTE,
  WATCHING_GROUP_NOTE,
  type ChannelAgentEntry,
} from "../channels/channelDetails.ts";
import { guideChoices } from "../docs/guideChoices.ts";
import { hashForDoc, hashForTarget } from "../routes.ts";
import {
  Avatar,
  CHIP,
  FIELD,
  formatTime,
  Icon,
  ICON_BUTTON,
  OUTLINE_BUTTON,
  RuntimeIcon,
  TONE,
  Working,
} from "./bits.tsx";
import { reportFailure, Select } from "./kit.tsx";
import {
  messageOf,
  useActors,
  useChannelMembers,
  useDocs,
  useNow,
  useRefreshWhenLimitsEnd,
  useRuns,
  useSession,
} from "./session.ts";

/** Invalidates every cached query affected by a channel's membership, watching, or guide change. */
export async function invalidateChannelQueries(queries: QueryClient, channelName?: string): Promise<void> {
  await Promise.all([
    queries.invalidateQueries({ queryKey: ["channels"] }),
    queries.invalidateQueries({
      queryKey: channelName === undefined ? ["manage", "members"] : ["manage", "members", channelName],
    }),
    queries.invalidateQueries({ queryKey: ["manage", "agents"] }),
    queries.invalidateQueries({ queryKey: ["actors", "in"] }),
  ]);
}

export interface ChannelSettingsActions {
  readonly busyHandles: ReadonlySet<string>;
  readonly busyGuide: boolean;
  readonly addingMember: boolean;
  setWatching(handle: string, on: boolean): Promise<void>;
  addMember(handle: string): Promise<boolean>;
  removeMember(handle: string): Promise<void>;
  setGuide(doc: string | null, currentGuide: ChannelGuideDto | null): Promise<void>;
}

/** Shared mutations for channel guide, membership, and agent watching toggles across Channel Details and Manage. */
export function useChannelSettingsActions(channelName: string): ChannelSettingsActions {
  const { api } = useSession();
  const queries = useQueryClient();
  const [busyHandles, setBusyHandles] = useState<ReadonlySet<string>>(() => new Set());
  const [busyGuide, setBusyGuide] = useState(false);
  const [addingMember, setAddingMember] = useState(false);

  const markHandle = (handle: string, active: boolean): void => {
    setBusyHandles((prev) => {
      const next = new Set(prev);
      if (active) next.add(handle);
      else next.delete(handle);
      return next;
    });
  };

  return {
    busyHandles,
    busyGuide,
    addingMember,
    async setWatching(handle, on) {
      markHandle(handle, true);
      try {
        await api.setConversationWatching(`#${channelName}`, { handle, on });
        await invalidateChannelQueries(queries, channelName);
      } catch (error) {
        reportFailure(
          on
            ? `@${handle} is still on standby in #${channelName}`
            : `@${handle} is still watching #${channelName}`,
          messageOf(error),
        );
      } finally {
        markHandle(handle, false);
      }
    },
    async addMember(handle) {
      setAddingMember(true);
      try {
        await api.addChannelMembers(channelName, [handle]);
        await invalidateChannelQueries(queries, channelName);
        return true;
      } catch (error) {
        reportFailure(`@${handle} was not added to #${channelName}`, messageOf(error));
        return false;
      } finally {
        setAddingMember(false);
      }
    },
    async removeMember(handle) {
      markHandle(handle, true);
      try {
        await api.removeChannelMember(channelName, handle);
        await invalidateChannelQueries(queries, channelName);
      } catch (error) {
        reportFailure(`@${handle} is still in #${channelName}`, messageOf(error));
      } finally {
        markHandle(handle, false);
      }
    },
    async setGuide(doc, currentGuide) {
      if (doc === (currentGuide?.doc ?? null)) return;
      setBusyGuide(true);
      try {
        await api.setChannelGuide(channelName, doc);
        await queries.invalidateQueries({ queryKey: ["channels"] });
      } catch (error) {
        reportFailure(
          doc === null
            ? `#${channelName} still has ${currentGuide?.doc ?? "its guide"} as its guide`
            : `${doc} was not made the guide of #${channelName}`,
          messageOf(error),
        );
      } finally {
        setBusyGuide(false);
      }
    },
  };
}

/** Shared owner selector for binding, changing, or clearing a channel's Guide Doc. */
export function ChannelGuideControl({
  channel,
  guide,
  actions,
  showOpenLink = false,
}: {
  readonly channel: { readonly id: string; readonly name: string };
  readonly guide: ChannelGuideDto | null;
  readonly actions: ChannelSettingsActions;
  readonly showOpenLink?: boolean;
}) {
  const docs = useDocs();
  const choices = guideChoices(docs.data?.docs ?? [], channel, guide);

  return (
    <div className="flex flex-wrap items-center gap-2 text-sm">
      <Select
        label={`Guide of #${channel.name}`}
        value={guide?.doc ?? null}
        options={choices}
        onChange={(to) => void actions.setGuide(to, guide)}
        disabled={actions.busyGuide}
        className={`${FIELD} w-64 max-w-full`}
      />
      {showOpenLink && guide !== null && (
        <a className="text-ink-500 hover:underline" href={hashForDoc(guide.doc)}>
          Open {guide.doc}
        </a>
      )}
    </div>
  );
}

/**
 * Joined roster of a channel: Watching agents, On standby agents, and People,
 * with live Working / Usage limit / Paused indicators and owner in-place controls.
 * When a non-member views a public channel, `/members` is restricted and only the
 * joined-agent attention counts are shown.
 */
export function ChannelJoinedRoster({
  channelId,
  channelName,
  mayReadRoster,
  attentionSummary,
  actions,
}: {
  readonly channelId: string | undefined;
  readonly channelName: string;
  readonly mayReadRoster: boolean;
  readonly attentionSummary: string | null;
  readonly actions: ChannelSettingsActions;
}) {
  const { me } = useSession();
  const isOwner = me.kind === "human" && me.role === "owner";
  const membersQuery = useChannelMembers(channelName, mayReadRoster);
  const actorList = useActors().data?.actors ?? [];
  const runs = useRuns().data?.runs ?? [];
  const [adding, setAdding] = useState<string | null>(null);

  const actorsByHandle = useMemo(() => new Map(actorList.map((actor) => [actor.handle, actor])), [actorList]);

  const rawMembers = membersQuery.data?.members ?? [];
  const hasTimedFlags = rawMembers.some(
    (member) => member.kind === "agent" && (member.usage_limit != null || member.wake_paused_until != null),
  );
  const nowMs = useNow(hasTimedFlags);

  const activeLimits = useMemo<readonly CredentialLimitDto[]>(
    () =>
      rawMembers.flatMap((member) =>
        member.kind === "agent" && member.usage_limit != null ? [member.usage_limit] : [],
      ),
    [rawMembers],
  );
  useRefreshWhenLimitsEnd(activeLimits);

  const isForbidden =
    !mayReadRoster || (membersQuery.error instanceof ApiError && membersQuery.error.status === 403);

  if (isForbidden) {
    return (
      <div>
        <div className="flex flex-wrap items-baseline justify-between gap-2">
          <h3 className="text-xs font-semibold tracking-wide text-ink-500 uppercase dark:text-ink-400">Joined</h3>
          {attentionSummary !== null && (
            <span className="text-xs text-ink-500 tabular-nums dark:text-ink-400">{attentionSummary}</span>
          )}
        </div>
        <p className="mt-1.5 text-xs text-ink-500 dark:text-ink-400">{ROSTER_RESTRICTED_NOTE}</p>
      </div>
    );
  }

  if (membersQuery.data === undefined) {
    return (
      <div>
        <h3 className="text-xs font-semibold tracking-wide text-ink-500 uppercase dark:text-ink-400">Joined</h3>
        <p className="mt-1.5 text-sm text-ink-500">
          {membersQuery.error === null ? "Loading…" : messageOf(membersQuery.error)}
        </p>
      </div>
    );
  }

  const { watchingAgents, standbyAgents, people } = partitionChannelMembers({
    members: rawMembers,
    actorsByHandle,
    runs,
    channelId,
    nowMs,
  });

  const joinedHandles = new Set(rawMembers.map((member) => member.handle));
  const outside = actorList.filter((actor) => !joinedHandles.has(actor.handle));
  const totalJoined = rawMembers.length;

  return (
    <div className="space-y-4">
      <div className="flex items-baseline justify-between gap-2">
        <h3 className="text-xs font-semibold tracking-wide text-ink-500 uppercase dark:text-ink-400">
          Joined <span className="font-normal tabular-nums">({totalJoined})</span>
        </h3>
      </div>

      {/* Watching agents */}
      <div>
        <div className="flex items-baseline gap-1.5">
          <h4 className="text-xs font-semibold text-ink-800 dark:text-ink-200">Watching</h4>
          <span className="text-xs text-ink-400 tabular-nums">{watchingAgents.length}</span>
        </div>
        <p className="mt-0.5 text-[11px] leading-relaxed text-ink-500 dark:text-ink-400">{WATCHING_GROUP_NOTE}</p>
        {watchingAgents.length === 0 ? (
          <p className="mt-1.5 text-xs text-ink-400 dark:text-ink-500">No agent is watching.</p>
        ) : (
          <ul className="mt-2 space-y-2">
            {watchingAgents.map((agent) => (
              <AgentMemberRow
                key={agent.handle}
                agent={agent}
                channelName={channelName}
                isOwner={isOwner}
                busy={actions.busyHandles.has(agent.handle)}
                actions={actions}
              />
            ))}
          </ul>
        )}
      </div>

      {/* On standby agents */}
      <div>
        <div className="flex items-baseline gap-1.5">
          <h4 className="text-xs font-semibold text-ink-800 dark:text-ink-200">On standby</h4>
          <span className="text-xs text-ink-400 tabular-nums">{standbyAgents.length}</span>
        </div>
        <p className="mt-0.5 text-[11px] leading-relaxed text-ink-500 dark:text-ink-400">{STANDBY_GROUP_NOTE}</p>
        {standbyAgents.length === 0 ? (
          <p className="mt-1.5 text-xs text-ink-400 dark:text-ink-500">None.</p>
        ) : (
          <ul className="mt-2 space-y-2">
            {standbyAgents.map((agent) => (
              <AgentMemberRow
                key={agent.handle}
                agent={agent}
                channelName={channelName}
                isOwner={isOwner}
                busy={actions.busyHandles.has(agent.handle)}
                actions={actions}
              />
            ))}
          </ul>
        )}
      </div>

      {/* People */}
      <div>
        <div className="flex items-baseline gap-1.5">
          <h4 className="text-xs font-semibold text-ink-800 dark:text-ink-200">People</h4>
          <span className="text-xs text-ink-400 tabular-nums">{people.length}</span>
        </div>
        {people.length === 0 ? (
          <p className="mt-1.5 text-xs text-ink-400 dark:text-ink-500">None.</p>
        ) : (
          <ul className="mt-1.5 space-y-1">
            {people.map((person) => {
              const busy = actions.busyHandles.has(person.handle);
              return (
                <li key={person.handle} className="group flex min-w-0 items-center gap-2 py-0.5 text-sm">
                  <Avatar handle={person.handle} agent={false} size="small" seed={person.avatarSeed} />
                  <span className="min-w-0 truncate">
                    <span className="font-medium">@{person.handle}</span>
                    {person.displayName !== person.handle && (
                      <span className="ml-1.5 text-ink-500">{person.displayName}</span>
                    )}
                  </span>
                  {person.role === "admin" && <span className={`${CHIP} shrink-0 ${TONE.neutral}`}>admin</span>}
                  {isOwner && (
                    <button
                      type="button"
                      disabled={busy}
                      className={`${ICON_BUTTON} ml-auto opacity-100 lg:opacity-0 lg:group-hover:opacity-100 lg:focus-visible:opacity-100 pointer-coarse:opacity-100`}
                      aria-label={`Take @${person.handle} out of #${channelName}`}
                      title={`Take @${person.handle} out of #${channelName}`}
                      onClick={() => void actions.removeMember(person.handle)}
                    >
                      <Icon name="close" className="size-3.5" />
                    </button>
                  )}
                </li>
              );
            })}
          </ul>
        )}
      </div>

      {/* Owner add-member bar */}
      {isOwner && outside.length > 0 && (
        <div className="flex flex-wrap items-center gap-2 pt-1">
          <Select
            label={`Someone to add to #${channelName}`}
            value={adding}
            options={[
              { value: null, label: "Add someone…" },
              ...outside.map((actor) => ({
                value: actor.handle as string | null,
                label: `@${actor.handle}${actor.kind === "agent" ? " (agent)" : ""}`,
              })),
            ]}
            onChange={setAdding}
            disabled={actions.addingMember}
            className={`${FIELD} min-w-0 flex-1 sm:w-52 sm:flex-none`}
          />
          <button
            type="button"
            className={OUTLINE_BUTTON}
            disabled={adding === null || actions.addingMember}
            onClick={() => {
              if (adding === null) return;
              const chosen = adding;
              void actions.addMember(chosen).then((ok) => {
                if (ok) setAdding(null);
              });
            }}
          >
            Add
          </button>
        </div>
      )}
    </div>
  );
}

function AgentMemberRow({
  agent,
  channelName,
  isOwner,
  busy,
  actions,
}: {
  readonly agent: ChannelAgentEntry;
  readonly channelName: string;
  readonly isOwner: boolean;
  readonly busy: boolean;
  readonly actions: ChannelSettingsActions;
}) {
  const { working, usageLimit, pausedUntil } = agent.status;
  return (
    <li className="group flex min-w-0 items-start gap-2.5 rounded-lg border border-ink-200/80 bg-white px-2.5 py-2 dark:border-ink-800 dark:bg-ink-950/60">
      <Avatar handle={agent.handle} agent size="small" />
      <div className="min-w-0 flex-1">
        <div className="flex min-w-0 flex-wrap items-center gap-x-1.5 gap-y-1 text-sm">
          <a href={hashForTarget(`@${agent.handle}`)} className="font-medium hover:underline">
            @{agent.handle}
          </a>
          {agent.displayName !== agent.handle && (
            <span className="truncate text-xs text-ink-500">{agent.displayName}</span>
          )}
          {agent.runtime !== null ? (
            <span
              title={agent.runtime}
              className="inline-flex items-center gap-1 rounded bg-ink-100 px-1.5 py-px text-[11px] font-medium text-ink-700 dark:bg-ink-800 dark:text-ink-200"
            >
              <RuntimeIcon runtime={agent.runtime} className="size-3.5" />
              <span>{runtimeName(agent.runtime)}</span>
            </span>
          ) : (
            <span className="text-xs text-ink-400">no runtime</span>
          )}
          {agent.role === "admin" && <span className={`${CHIP} ${TONE.neutral}`}>admin</span>}
        </div>

        {(working !== null || usageLimit !== null || pausedUntil !== null) && (
          <div className="mt-1 flex flex-wrap items-center gap-1.5">
            {working !== null && (
              <span className="inline-flex items-center gap-1.5 text-xs font-medium text-ink-700 dark:text-ink-200">
                <Working label={`@${agent.handle} is working`} />
                {working.label}
              </span>
            )}
            {usageLimit !== null && (
              <span
                className="inline-flex flex-wrap items-center gap-1.5 text-xs"
                title={limitNote(usageLimit, (iso) => formatTime(iso))}
              >
                <span className={`${CHIP} shrink-0 ${TONE.amber}`}>Usage limit</span>
                <span className="text-ink-500 dark:text-ink-400">until {formatTime(usageLimit.until)}</span>
              </span>
            )}
            {pausedUntil !== null && (
              <span
                className="inline-flex flex-wrap items-center gap-1.5 text-xs"
                title={`Its Runs kept failing. Not woken before ${formatTime(pausedUntil)}.`}
              >
                <span className={`${CHIP} shrink-0 ${TONE.amber}`}>Paused</span>
                <span className="text-ink-500 dark:text-ink-400">until {formatTime(pausedUntil)}</span>
              </span>
            )}
          </div>
        )}

        {agent.description !== null && agent.description.trim() !== "" && (
          <p
            className="mt-1 line-clamp-2 text-xs leading-relaxed break-words text-ink-500 dark:text-ink-400"
            title={agent.description}
          >
            {agent.description}
          </p>
        )}
      </div>

      {isOwner && (
        <div className="flex shrink-0 items-center gap-1">
          <button
            type="button"
            disabled={busy}
            aria-label={
              agent.watching
                ? `Put @${agent.handle} on standby in #${channelName}`
                : `Have @${agent.handle} watch #${channelName}`
            }
            onClick={() => void actions.setWatching(agent.handle, !agent.watching)}
            className={`${OUTLINE_BUTTON} px-2 py-0.5 text-xs`}
          >
            {agent.watching ? "Standby" : "Watch"}
          </button>
          <button
            type="button"
            disabled={busy}
            className={`${ICON_BUTTON} opacity-100 lg:opacity-0 lg:group-hover:opacity-100 lg:focus-visible:opacity-100 pointer-coarse:opacity-100`}
            aria-label={`Take @${agent.handle} out of #${channelName}`}
            title={`Take @${agent.handle} out of #${channelName}`}
            onClick={() => void actions.removeMember(agent.handle)}
          >
            <Icon name="close" className="size-3.5" />
          </button>
        </div>
      )}
    </li>
  );
}

/**
 * An owner renames the channel. The page then lists it, and shows it, by its new name, and moves the drafts kept
 * under the old one (Workspace). Its old name still names it, so links and bookmarks keep working.
 */
export function ChannelRename({ channelName, onDone }: { readonly channelName: string; onDone(): void }) {
  const { api } = useSession();
  const queries = useQueryClient();
  const [name, setName] = useState(channelName);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | undefined>(undefined);
  const wanted = name.trim().replace(/^#/, "");

  const save = async (): Promise<void> => {
    if (wanted === channelName) return onDone();
    setBusy(true);
    setProblem(undefined);
    try {
      await api.renameChannel(channelName, wanted);
      await invalidateChannelQueries(queries);
      onDone();
    } catch (error) {
      setProblem(messageOf(error));
    } finally {
      setBusy(false);
    }
  };

  return (
    <form
      onSubmit={(event) => {
        event.preventDefault();
        void save();
      }}
      className="space-y-2"
    >
      <label className="block text-xs font-semibold tracking-wide text-ink-500 uppercase dark:text-ink-400" htmlFor="channel-rename">
        New name
      </label>
      <div className="flex items-center gap-2">
        <span className="text-ink-400">#</span>
        <input
          id="channel-rename"
          className={`${FIELD} min-w-0 flex-1`}
          value={name}
          maxLength={33}
          autoFocus
          autoComplete="off"
          spellCheck={false}
          disabled={busy}
          onChange={(event) => setName(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === "Escape") onDone();
          }}
        />
      </div>
      {problem !== undefined && (
        <p role="alert" className="text-xs text-red-700 dark:text-red-400">
          {problem}
        </p>
      )}
      <p className="text-[11px] leading-relaxed text-ink-500 dark:text-ink-400">
        #{channelName} keeps working as a name for it, in links and for agents, while the channel is open.
      </p>
      <div className="flex gap-2">
        <button type="submit" disabled={busy || wanted === ""} className={`${OUTLINE_BUTTON} px-2.5 py-1 text-xs`}>
          {busy ? "Renaming…" : "Rename"}
        </button>
        <button type="button" disabled={busy} onClick={onDone} className={`${OUTLINE_BUTTON} px-2.5 py-1 text-xs`}>
          Cancel
        </button>
      </div>
    </form>
  );
}
