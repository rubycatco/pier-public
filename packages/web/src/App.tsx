import { useCallback, useEffect, useState } from "react";

import type { MeResponse } from "@pier/shared/protocol";

import { ApiError, createApi, signIn, signOut } from "./api/client.ts";
import { clearPersistedDocCommentDrafts } from "./docs/docCommentDrafts.ts";
import { clearPersistedDocEditDrafts } from "./docs/docEditDrafts.ts";
import { emailLinkOf } from "./emailLink.ts";
import { clearPersistedDrafts } from "./messages/drafts.ts";
import { markBootStage } from "./pwa/bootTiming.ts";
import { isTransientServerError } from "./pwa/connectivity.ts";
import { pageReleaseTracker } from "./release.ts";
import {
  clearSessionKey,
  clearToken,
  loadSessionActor,
  loadSessionKey,
  loadToken,
  saveSessionActor,
  type SessionActorHint,
} from "./session.ts";
import { clearPersistedTaskFormDrafts } from "./tasks/taskFormDrafts.ts";
import { createLazyComponent, LazySlot } from "./ui/LazySlot.tsx";
import { Login } from "./ui/Login.tsx";
import { OfflineDraftShell } from "./ui/OfflineDraftShell.tsx";
import { Workspace } from "./ui/Workspace.tsx";

const LazyEmailLinkPage = createLazyComponent(async () => (await import("./ui/EmailLinkPage.tsx")).EmailLinkPage);

/** `refused`: the server stopped accepting the sign-in. */
export type SignOutReason = "asked" | "refused";

type Actor = MeResponse["actor"];

type BootState =
  | { readonly kind: "checking" }
  | { readonly kind: "signed_out"; readonly notice?: string | undefined }
  | { readonly kind: "offline_drafts"; readonly actor: SessionActorHint; readonly sessionKey: string }
  // `sessionExpiresAt`: when this sign-in ends, as the boot's `/api/me` said; later answers to `["me"]` keep it current.
  | { readonly kind: "signed_in"; readonly actor: Actor; readonly sessionKey: string | undefined; readonly sessionExpiresAt?: string | undefined };

/**
 * Resolves who the sign-in cookie says is here. A token an earlier version of
 * the page kept in this browser is traded for the cookie once, then forgotten.
 *
 * When `/api/me` fails with a transient network or gateway error while a bound
 * `SessionActorHint` exists, returns `offline_drafts` so the user can view and
 * edit local drafts without mounting the live workspace or assuming server access.
 */
async function resolveInitialBoot(): Promise<BootState> {
  const stored = loadToken();
  if (stored !== undefined) {
    clearToken();
    await signIn({ token: stored }).catch(() => undefined);
  }
  const previousHint = loadSessionActor();
  try {
    // As the hint's person: refused while another tab renews, it waits and asks again under the new key.
    const { actor, session_expires_at: sessionExpiresAt } = await createApi(undefined, { actorId: previousHint?.id }).me();
    if (previousHint !== undefined && previousHint.id !== actor.id) {
      clearPersistedDrafts(previousHint.id);
      clearPersistedTaskFormDrafts(previousHint.id);
      clearPersistedDocEditDrafts(previousHint.id);
      clearPersistedDocCommentDrafts(previousHint.id);
    }
    saveSessionActor(actor);
    return { kind: "signed_in", actor, sessionKey: loadSessionKey(), sessionExpiresAt };
  } catch (error) {
    if (error instanceof ApiError && error.code === "UNAUTHENTICATED") {
      if (previousHint !== undefined) {
        clearPersistedDrafts(previousHint.id);
        clearPersistedTaskFormDrafts(previousHint.id);
        clearPersistedDocEditDrafts(previousHint.id);
        clearPersistedDocCommentDrafts(previousHint.id);
      }
      clearSessionKey();
      return { kind: "signed_out" };
    }
    const sessionKey = loadSessionKey();
    if (isTransientServerError(error) && previousHint !== undefined && sessionKey !== undefined) {
      return { kind: "offline_drafts", actor: previousHint, sessionKey };
    }
    return {
      kind: "signed_out",
      notice: error instanceof Error ? error.message : String(error),
    };
  }
}

export function App() {
  const [state, setState] = useState<BootState>({ kind: "checking" });
  // A link from an email opens its own page, whoever is signed in here.
  const [emailLink, setEmailLink] = useState(() => emailLinkOf(window.location.hash));
  useEffect(() => {
    // The address the link opened, not the current one: the workspace may have rewritten an unknown route already.
    // A newer link replaces the one shown; any other change of route leaves it.
    const opened = (event: HashChangeEvent): void => setEmailLink((shown) => emailLinkOf(new URL(event.newURL).hash) ?? shown);
    window.addEventListener("hashchange", opened);
    return () => window.removeEventListener("hashchange", opened);
  }, []);

  useEffect(() => {
    markBootStage("shown");
    let cancelled = false;
    void resolveInitialBoot().then((resolved) => {
      if (resolved.kind === "signed_in") markBootStage("signedIn");
      if (cancelled) return;
      if (resolved.kind === "signed_out") {
        void createApi(undefined)
          .version()
          .then((info) => pageReleaseTracker.observe(info), () => undefined);
      }
      setState(resolved);
    });
    return () => {
      cancelled = true;
    };
  }, []);

  const signedIn = useCallback((who: Actor) => {
    saveSessionActor(who);
    setState({ kind: "signed_in", actor: who, sessionKey: loadSessionKey() });
  }, []);

  const signedOut = useCallback((reason: SignOutReason) => {
    void signOut();
    setState({
      kind: "signed_out",
      notice: reason === "refused" ? "You were signed out. Sign in again to continue." : undefined,
    });
  }, []);

  if (emailLink !== undefined) {
    return (
      <LazySlot resetKey={`email-link:${emailLink.token}`} label="this page">
        <LazyEmailLinkPage key={emailLink.token} link={emailLink} />
      </LazySlot>
    );
  }

  if (state.kind === "checking") {
    return (
      <div className="flex h-full items-center justify-center p-8 text-center text-sm text-ink-500">
        Loading…
      </div>
    );
  }

  if (state.kind === "signed_out") {
    return <Login notice={state.notice} onSignedIn={signedIn} />;
  }

  if (state.kind === "offline_drafts") {
    return (
      <OfflineDraftShell
        key={`offline:${state.actor.id}:${state.sessionKey}`}
        actor={state.actor}
        sessionKey={state.sessionKey}
        onOnlineVerified={signedIn}
        onActorSwitched={signedIn}
        onSignedOut={signedOut}
      />
    );
  }

  // Keyed by both actor and session key so another sign-in (even as the same actor) recreates session-bound stores.
  return (
    <Workspace
      key={`${state.actor.id}:${state.sessionKey ?? ""}`}
      initialActor={state.actor}
      sessionKey={state.sessionKey}
      sessionExpiresAt={state.sessionExpiresAt}
      onActorChanged={signedIn}
      onSignOut={signedOut}
    />
  );
}
