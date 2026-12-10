import { Popover } from "@base-ui/react/popover";
import { useQueryClient } from "@tanstack/react-query";
import { useCallback, useContext, useEffect, useMemo, useState, type ButtonHTMLAttributes, type ReactNode } from "react";

import type { ActorDto, ActorKind } from "@pier/shared/protocol";

import { buildFingerCardViewModel, hasTimedFingerState, type FingerDuty } from "../agents/fingerCard.ts";
import { isPlainLeftClick } from "../routes.ts";
import {
  Avatar,
  CHIP,
  Icon,
  ICON_BUTTON_SM,
  OUTLINE_BUTTON,
  QUIET_BUTTON,
  RuntimeIcon,
  TONE,
  Working,
} from "./bits.tsx";
import { useEscapeLayer } from "./KeyboardShortcuts.tsx";
import { POP, reportFailure, SURFACE, toasts } from "./kit.tsx";
import {
  messageOf,
  SessionContext,
  useActors,
  useAgent,
  useNow,
  useRefreshWhenLimitsEnd,
  useRuns,
  useSession,
} from "./session.ts";
import { PlaceLink } from "./TaskLink.tsx";

function copyHandleToClipboard(handle: string): void {
  const value = `@${handle}`;
  if (navigator.clipboard?.writeText === undefined) {
    reportFailure("Could not copy handle", "Clipboard access is not available in this browser.");
    return;
  }
  void navigator.clipboard.writeText(value).then(
    () => {
      toasts.add({ title: `Copied ${value}`, timeout: 2500 });
    },
    (failure: unknown) => {
      reportFailure("Could not copy handle", messageOf(failure));
    },
  );
}

function DutyValue({ duty, onNavigate }: { readonly duty: FingerDuty; onNavigate(): void }) {
  return (
    <span data-finger-duty={duty.tone} className="inline-flex min-w-0 flex-wrap items-center gap-x-1.5 gap-y-0.5">
      {duty.tone === "working" ? (
        <Working label={duty.label} />
      ) : (
        <span
          aria-hidden="true"
          className={`size-1.5 shrink-0 rounded-full ${
            duty.tone === "waiting" ? "bg-amber-500" : "bg-emerald-500/80 dark:bg-emerald-400/80"
          }`}
        />
      )}
      {duty.target !== undefined && duty.targetHref !== undefined ? (
        <span className="min-w-0 break-words">
          {duty.prefix}
          <span
            onClickCapture={(event) => {
              if (isPlainLeftClick(event)) onNavigate();
            }}
          >
            <PlaceLink
              href={duty.targetHref}
              className="font-medium text-ink-900 underline decoration-signal-400 underline-offset-2 hover:decoration-2 dark:text-ink-50 dark:decoration-signal-500"
            >
              {duty.target}
            </PlaceLink>
          </span>
          {duty.suffix}
        </span>
      ) : (
        <span className="min-w-0 break-words">{duty.label}</span>
      )}
    </span>
  );
}

function useRefreshWhenWakePauseEnds(wakePausedUntil: string | null): void {
  const queries = useQueryClient();
  const untilMs = wakePausedUntil === null ? Number.NaN : Date.parse(wakePausedUntil);
  useEffect(() => {
    if (!Number.isFinite(untilMs)) return;
    const timer = setTimeout(
      () => void queries.invalidateQueries({ queryKey: ["runs"] }),
      Math.max(0, untilMs - Date.now()) + 1_000,
    );
    return () => clearTimeout(timer);
  }, [untilMs, queries]);
}

function MemberFingerCardBody({
  handle,
  actorHint,
  fallbackDisplayName,
  fallbackKind,
  onCopyHandle,
  onClose,
}: {
  readonly handle: string;
  readonly actorHint?: ActorDto | undefined;
  readonly fallbackDisplayName?: string | undefined;
  readonly fallbackKind?: ActorKind | undefined;
  readonly onCopyHandle?: ((handle: string) => void) | undefined;
  onClose(): void;
}) {
  const { me } = useSession();
  const actors = useActors().data?.actors;
  const runsQuery = useRuns();

  const resolvedActor = useMemo(() => {
    if (actorHint !== undefined) return actorHint;
    const lower = handle.toLowerCase();
    return actors?.find((candidate) => candidate.handle.toLowerCase() === lower);
  }, [actorHint, actors, handle]);

  const canonicalHandle = resolvedActor?.handle ?? handle;
  const effectiveKind: ActorKind =
    resolvedActor?.kind ?? (canonicalHandle.toLowerCase() === me.handle.toLowerCase() ? me.kind : fallbackKind ?? "human");
  const isAgent = effectiveKind === "agent";

  // Lazy per-agent details fetch: disabled for humans and never mounted while the popover is closed.
  const agentQuery = useAgent(isAgent ? canonicalHandle : "");
  const agentDetails = agentQuery.data?.agent;
  useRefreshWhenLimitsEnd(agentDetails?.usage_limit == null ? [] : [agentDetails.usage_limit]);
  useRefreshWhenWakePauseEnds(agentDetails?.wake_paused_until ?? null);

  const runs = runsQuery.data?.runs;
  const queued = runsQuery.data?.queued;

  const hasTimedState = useMemo(
    () =>
      hasTimedFingerState({
        isAgent,
        handle: canonicalHandle,
        runs,
        queued,
        wakePausedUntil: agentDetails?.wake_paused_until ?? null,
        usageLimit: agentDetails?.usage_limit ?? null,
      }),
    [isAgent, canonicalHandle, runs, queued, agentDetails?.wake_paused_until, agentDetails?.usage_limit],
  );
  const nowMs = useNow(hasTimedState);

  const vm = useMemo(
    () =>
      buildFingerCardViewModel({
        handle: canonicalHandle,
        actor: resolvedActor,
        fallbackDisplayName,
        fallbackKind,
        me,
        runs,
        queued,
        agentDetails: agentQuery.data?.agent,
        loadingAgentDetails: isAgent && agentQuery.data === undefined && agentQuery.error === null,
        agentDetailsFailed: isAgent && agentQuery.data === undefined && agentQuery.error !== null,
        nowMs,
      }),
    [
      canonicalHandle,
      resolvedActor,
      fallbackDisplayName,
      fallbackKind,
      me,
      runs,
      queued,
      agentQuery.data,
      agentQuery.error,
      isAgent,
      nowMs,
    ],
  );

  const handleCopy = (): void => {
    if (onCopyHandle !== undefined) onCopyHandle(vm.handle);
    else copyHandleToClipboard(vm.handle);
    onClose();
  };

  return (
    <div data-finger-card={vm.handle} className="flex flex-col">
      <header className="flex items-center justify-between gap-2 border-b border-ink-200/80 bg-ink-50/90 px-3 py-1.5 dark:border-ink-700/80 dark:bg-ink-900/70">
        <span className="min-w-0 truncate font-mono text-[11px] text-ink-500 dark:text-ink-400">
          <span aria-hidden="true" className="text-ink-400 dark:text-ink-500">
            ${" "}
          </span>
          finger @{vm.handle}
        </span>
        <Popover.Close aria-label="Close member card" className={`${ICON_BUTTON_SM} -mr-1`}>
          <Icon name="close" className="size-3.5" />
        </Popover.Close>
      </header>

      <div className="flex items-center gap-3 px-3 py-2.5">
        <Avatar handle={vm.handle} agent={vm.isAgent} size="medium" seed={vm.avatarSeed} />
        <div className="min-w-0 flex-1">
          <Popover.Title className="truncate text-sm font-semibold text-ink-900 dark:text-ink-50">
            {vm.displayName}
          </Popover.Title>
          <p className="mt-0.5 flex flex-wrap items-center gap-1.5">
            <span className="truncate font-mono text-xs text-ink-500 dark:text-ink-400">@{vm.handle}</span>
            <span className={`${CHIP} ${vm.roleLabel === "owner" ? TONE.sea : TONE.neutral}`}>{vm.roleLabel}</span>
          </p>
        </div>
      </div>

      <dl className="space-y-1 border-t border-ink-200/70 px-3 py-2 font-mono text-xs dark:border-ink-700/70">
        <div className="grid grid-cols-[4.5rem_minmax(0,1fr)] items-baseline gap-x-2">
          <dt className="text-[11px] text-ink-400 select-none dark:text-ink-500">login</dt>
          <dd className="min-w-0 break-all text-ink-800 dark:text-ink-200">{vm.handle}</dd>
        </div>
        {!vm.isAgent && (
          <>
            <div className="grid grid-cols-[4.5rem_minmax(0,1fr)] items-baseline gap-x-2">
              <dt className="text-[11px] text-ink-400 select-none dark:text-ink-500">name</dt>
              <dd className="min-w-0 break-words text-ink-800 dark:text-ink-200">{vm.displayName}</dd>
            </div>
            <div className="grid grid-cols-[4.5rem_minmax(0,1fr)] items-baseline gap-x-2">
              <dt className="text-[11px] text-ink-400 select-none dark:text-ink-500">role</dt>
              <dd className="min-w-0 break-words text-ink-800 dark:text-ink-200">{vm.roleLabel}</dd>
            </div>
          </>
        )}
        {vm.isAgent && (
          <>
            <div className="grid grid-cols-[4.5rem_minmax(0,1fr)] items-baseline gap-x-2">
              <dt className="text-[11px] text-ink-400 select-none dark:text-ink-500">host</dt>
              <dd data-finger-host className="min-w-0 break-words text-ink-800 dark:text-ink-200">
                {vm.host !== null ? (
                  vm.host
                ) : (
                  <span className="text-ink-400 dark:text-ink-500">
                    {vm.hostPending ? "Loading…" : vm.hostUnavailable ? "Unavailable" : "Unassigned"}
                  </span>
                )}
              </dd>
            </div>
            <div className="grid grid-cols-[4.5rem_minmax(0,1fr)] items-baseline gap-x-2">
              <dt className="text-[11px] text-ink-400 select-none dark:text-ink-500">runtime</dt>
              <dd data-finger-runtime className="min-w-0 break-words text-ink-800 dark:text-ink-200">
                {vm.runtimeLabel !== null ? (
                  <span className="inline-flex min-w-0 items-center gap-1.5 align-bottom">
                    {vm.runtimeId !== null && <RuntimeIcon runtime={vm.runtimeId} className="size-3.5" />}
                    <span className="min-w-0 break-words">{vm.runtimeLabel}</span>
                  </span>
                ) : (
                  <span className="text-ink-400 dark:text-ink-500">
                    {vm.runtimePending ? "Loading…" : vm.runtimeUnavailable ? "Unavailable" : "Unassigned"}
                  </span>
                )}
              </dd>
            </div>
            {vm.duty !== null && (
              <div className="grid grid-cols-[4.5rem_minmax(0,1fr)] items-baseline gap-x-2">
                <dt className="text-[11px] text-ink-400 select-none dark:text-ink-500">duty</dt>
                <dd className="min-w-0 text-ink-800 dark:text-ink-200">
                  <DutyValue duty={vm.duty} onNavigate={onClose} />
                </dd>
              </div>
            )}
          </>
        )}
      </dl>

      {vm.isAgent && (
        <div className="border-t border-ink-200/70 px-3 py-2 dark:border-ink-700/70">
          <p className="font-mono text-[11px] text-ink-400 select-none dark:text-ink-500">.plan</p>
          {vm.plan != null ? (
            <p
              data-finger-plan
              className="mt-1 max-h-28 overflow-y-auto text-xs leading-relaxed break-words whitespace-pre-wrap text-ink-700 dark:text-ink-300"
            >
              {vm.plan}
            </p>
          ) : (
            <p data-finger-plan className="mt-1 font-mono text-xs text-ink-400 dark:text-ink-500">
              No plan.
            </p>
          )}
        </div>
      )}

      <footer className="flex flex-wrap items-center gap-1.5 border-t border-ink-200/80 bg-ink-50/55 px-3 py-2 dark:border-ink-700/80 dark:bg-ink-900/45">
        {vm.dmHref !== null && (
          <a
            href={vm.dmHref}
            data-finger-action="dm"
            title={vm.dmTitle ?? undefined}
            onClick={(event) => {
              if (isPlainLeftClick(event)) onClose();
            }}
            className={`${OUTLINE_BUTTON} no-underline`}
          >
            Direct message
          </a>
        )}
        {vm.agentDetailsHref !== null && (
          <a
            href={vm.agentDetailsHref}
            data-finger-action="details"
            onClick={(event) => {
              if (isPlainLeftClick(event)) onClose();
            }}
            className={`${OUTLINE_BUTTON} no-underline`}
          >
            Agent details
          </a>
        )}
        {vm.isSelf ? (
          <button type="button" data-finger-action="copy-handle" onClick={handleCopy} className={OUTLINE_BUTTON}>
            Copy @{vm.handle}
          </button>
        ) : !vm.isAgent ? (
          <button type="button" data-finger-action="copy-handle" onClick={handleCopy} className={QUIET_BUTTON}>
            Copy @{vm.handle}
          </button>
        ) : null}
      </footer>
    </div>
  );
}

export type MemberFingerTriggerProps = Omit<ButtonHTMLAttributes<HTMLButtonElement>, "type" | "children"> & {
  readonly "data-pier-ref"?: string | undefined;
  readonly "data-pier-mention"?: "self" | "other" | undefined;
  readonly "data-finger-trigger"?: string | undefined;
  readonly "data-finger-avatar-trigger"?: string | undefined;
};

/**
 * Interactive button trigger paired with a compact UNIX `finger` / `.plan` popover card.
 * Degrades cleanly to a plain `<button>` outside a signed-in `SessionContext` (such as SSR tests).
 */
export function MemberFingerPopover({
  handle,
  actor,
  fallbackDisplayName,
  fallbackKind,
  onCopyHandle,
  triggerProps,
  children,
}: {
  readonly handle: string;
  readonly actor?: ActorDto | undefined;
  readonly fallbackDisplayName?: string | undefined;
  readonly fallbackKind?: ActorKind | undefined;
  readonly onCopyHandle?: ((handle: string) => void) | undefined;
  readonly triggerProps?: MemberFingerTriggerProps | undefined;
  readonly children: ReactNode;
}) {
  const session = useContext(SessionContext);
  const [open, setOpen] = useState(false);
  const close = useCallback(() => setOpen(false), []);

  useEscapeLayer(open, close, "overlay");

  if (session === undefined) {
    return (
      <button type="button" {...triggerProps}>
        {children}
      </button>
    );
  }

  return (
    <Popover.Root
      open={open}
      onOpenChange={(nextOpen, details) => {
        if (!nextOpen && details.reason === "escape-key") {
          details.event.stopPropagation();
        }
        setOpen(nextOpen);
      }}
    >
      <Popover.Trigger type="button" {...triggerProps}>
        {children}
      </Popover.Trigger>
      <Popover.Portal>
        <Popover.Positioner
          side="bottom"
          align="start"
          sideOffset={6}
          collisionPadding={8}
          className="z-50 outline-none"
        >
          <Popover.Popup
            aria-label={`Member card for @${handle}`}
            className={`${SURFACE} ${POP} w-[min(20rem,calc(100vw-1rem))] max-w-[calc(100vw-1rem)] max-h-[min(28rem,var(--available-height,calc(100dvh-2rem)))] overflow-x-hidden overflow-y-auto`}
          >
            <MemberFingerCardBody
              handle={handle}
              actorHint={actor}
              fallbackDisplayName={fallbackDisplayName}
              fallbackKind={fallbackKind}
              onCopyHandle={onCopyHandle}
              onClose={close}
            />
          </Popover.Popup>
        </Popover.Positioner>
      </Popover.Portal>
    </Popover.Root>
  );
}
