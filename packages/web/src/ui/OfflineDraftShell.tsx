import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";

import type { MeResponse } from "@pier/shared/protocol";

import { ApiError, createApi } from "../api/client.ts";
import { clearPersistedDocEditDrafts } from "../docs/docEditDrafts.ts";
import { clearPersistedDrafts, createDraftStore, draftStorageKey } from "../messages/drafts.ts";
import { isCoarsePointer } from "../pwa/viewport.ts";
import { hashForTarget, navigateHash, targetFromHash } from "../routes.ts";
import { loadSessionKey, SESSION_KEY, type SessionActorHint } from "../session.ts";
import { clearPersistedTaskFormDrafts } from "../tasks/taskFormDrafts.ts";
import { Icon, Avatar, FIELD, HEADER, OUTLINE_BUTTON, PRESSED_BUTTON, PRIMARY_BUTTON, QUIET_BUTTON, Wordmark } from "./bits.tsx";

type Actor = MeResponse["actor"];

export interface OfflineDraftShellProps {
  readonly actor: SessionActorHint;
  readonly sessionKey: string;
  onOnlineVerified(actor: Actor): void;
  onActorSwitched(actor: Actor): void;
  onSignedOut(reason: "asked" | "refused"): void;
}

/**
 * Isolated offline shell shown when a previously signed-in device cold-starts
 * without reaching the server. It reads and edits only local drafts for
 * `actor.id` — never starting workspace queries, event sockets, or read cursors
 * — and verifies `/api/me` before handing control back to `<Workspace>`.
 */
export function OfflineDraftShell({
  actor,
  sessionKey,
  onOnlineVerified,
  onActorSwitched,
  onSignedOut,
}: OfflineDraftShellProps) {
  const [drafts] = useState(() => createDraftStore({ actorId: actor.id, sessionKey }));

  const subscribeTargets = useCallback((notify: () => void) => drafts.subscribeAll(notify), [drafts]);
  const getTargets = useCallback(() => drafts.targets(), [drafts]);
  const savedTargets = useSyncExternalStore(subscribeTargets, getTargets);

  const resolveFromHash = useCallback(
    (hash: string): string | undefined => {
      const fromUrl = targetFromHash(hash);
      return fromUrl === undefined ? undefined : (drafts.findByLabel(fromUrl) ?? fromUrl);
    },
    [drafts],
  );

  const [selectedTarget, setSelectedTarget] = useState<string>(
    () => resolveFromHash(location.hash) ?? drafts.targets()[0] ?? "#general",
  );

  useEffect(() => {
    const syncFromHash = (): void => {
      const resolved = resolveFromHash(location.hash);
      if (resolved !== undefined) setSelectedTarget(resolved);
    };
    window.addEventListener("hashchange", syncFromHash);
    window.addEventListener("popstate", syncFromHash);
    return () => {
      window.removeEventListener("hashchange", syncFromHash);
      window.removeEventListener("popstate", syncFromHash);
    };
  }, [resolveFromHash]);

  const subscribeDraft = useCallback(
    (notify: () => void) => drafts.subscribe(selectedTarget, notify),
    [drafts, selectedTarget],
  );
  const getDraft = useCallback(() => drafts.get(selectedTarget), [drafts, selectedTarget]);
  const draft = useSyncExternalStore(subscribeDraft, getDraft);

  const [checking, setChecking] = useState(false);
  const checkingRef = useRef(false);

  const wipeCurrentActorDrafts = useCallback(() => {
    drafts.dispose({ clearPersisted: true });
    clearPersistedDrafts(actor.id);
    clearPersistedTaskFormDrafts(actor.id);
    clearPersistedDocEditDrafts(actor.id);
  }, [actor.id, drafts]);

  const tryReconnect = useCallback(async () => {
    if (checkingRef.current) return;
    if (loadSessionKey() !== sessionKey) {
      if (loadSessionKey() === undefined) {
        wipeCurrentActorDrafts();
        onSignedOut("refused");
        return;
      }
    }
    checkingRef.current = true;
    setChecking(true);
    try {
      const fresh = (await createApi(undefined).me()).actor;
      if (fresh.id !== actor.id) {
        wipeCurrentActorDrafts();
        onActorSwitched(fresh);
        return;
      }
      onOnlineVerified(fresh);
    } catch (error) {
      if (error instanceof ApiError && error.code === "UNAUTHENTICATED") {
        wipeCurrentActorDrafts();
        onSignedOut("refused");
        return;
      }
    } finally {
      checkingRef.current = false;
      setChecking(false);
    }
  }, [actor.id, onActorSwitched, onOnlineVerified, onSignedOut, sessionKey, wipeCurrentActorDrafts]);

  useEffect(() => {
    const onOnline = (): void => void tryReconnect();
    const onVisibility = (): void => {
      if (document.visibilityState === "visible") void tryReconnect();
    };
    const onStorage = (event: StorageEvent): void => {
      if (event.key === null || event.key === SESSION_KEY) {
        const currentKey = loadSessionKey();
        if (currentKey === undefined) {
          wipeCurrentActorDrafts();
          onSignedOut("refused");
        } else if (currentKey !== sessionKey) {
          void tryReconnect();
        }
      } else if (event.key === draftStorageKey(actor.id)) {
        drafts.reloadFromStorage();
      }
    };

    window.addEventListener("online", onOnline);
    document.addEventListener("visibilitychange", onVisibility);
    window.addEventListener("storage", onStorage);
    return () => {
      window.removeEventListener("online", onOnline);
      document.removeEventListener("visibilitychange", onVisibility);
      window.removeEventListener("storage", onStorage);
    };
  }, [actor.id, drafts, onSignedOut, sessionKey, tryReconnect, wipeCurrentActorDrafts]);

  const pickTarget = (target: string): void => {
    setSelectedTarget(target);
    navigateHash(hashForTarget(drafts.labelOf(target)), "replace");
  };

  const askSignOut = (): void => {
    wipeCurrentActorDrafts();
    onSignedOut("asked");
  };

  const allTargets = savedTargets.includes(selectedTarget) ? savedTargets : [selectedTarget, ...savedTargets];
  const selectedLabel = drafts.labelOf(selectedTarget);

  return (
    <div className="flex h-full flex-col bg-ink-50 pt-[var(--safe-top)] pb-[var(--safe-bottom)] dark:bg-ink-900">
      <header className={`${HEADER} flex-nowrap`}>
        <Wordmark />
        <div className="ml-auto flex shrink-0 items-center gap-1.5">
          <Avatar handle={actor.handle} agent={actor.kind === "agent"} size="small" seed={actor.avatar_seed} />
          <span className="hidden max-w-28 truncate text-sm font-medium sm:inline">@{actor.handle}</span>
          <button type="button" className={OUTLINE_BUTTON} disabled={checking} onClick={() => void tryReconnect()}>
            {checking ? "Checking…" : "Reconnect"}
          </button>
          <button type="button" className={QUIET_BUTTON} onClick={askSignOut}>
            Sign out
          </button>
        </div>
      </header>
      <p
        role="status"
        className="bg-amber-100 px-4 py-2 text-center text-sm text-amber-900 dark:bg-amber-950 dark:text-amber-200"
      >
        Offline — the Pier server cannot be reached. Your unsent drafts stay saved on this device until you reconnect.
      </p>
      <div className="mx-auto flex min-h-0 w-full max-w-2xl flex-1 flex-col gap-3 overflow-y-auto p-4">
        <div className="flex flex-wrap items-center gap-1.5">
          <span className="mr-1 text-xs font-medium text-ink-500">Draft for</span>
          {allTargets.map((target) => (
            <button
              key={target}
              type="button"
              className={target === selectedTarget ? PRESSED_BUTTON : OUTLINE_BUTTON}
              onClick={() => pickTarget(target)}
            >
              {drafts.labelOf(target)}
            </button>
          ))}
        </div>
        {draft.files.length > 0 && (
          <ul aria-label="Attachments" className="flex gap-2 overflow-x-auto text-xs">
            {draft.files.map((file) => (
              <li key={file.id} className="flex shrink-0 items-center gap-2 rounded-md border border-ink-300 px-2 py-1 dark:border-ink-700">
                {file.name}
                <button type="button" className={QUIET_BUTTON} aria-label={`Remove ${file.name}`} onClick={() => drafts.removeFile(selectedTarget, file.id)}><Icon name="close" className="size-3.5" /></button>
              </li>
            ))}
          </ul>
        )}
        <textarea
          rows={6}
          autoFocus={!isCoarsePointer()}
          enterKeyHint="enter"
          value={draft.text}
          onChange={(event) => drafts.write(selectedTarget, event.target.value)}
          placeholder={`Write a draft for ${selectedLabel}…`}
          aria-label={`Message ${selectedLabel}`}
          className={`${FIELD} min-h-36 w-full flex-1 resize-y p-3`}
        />
        <div className="flex items-center justify-between gap-3">
          <p className="text-xs text-ink-500 dark:text-ink-400">
            Sending is disabled while offline. Reconnect to verify your session and send.
          </p>
          <button type="button" disabled className={PRIMARY_BUTTON}>
            Offline
          </button>
        </div>
      </div>
    </div>
  );
}
