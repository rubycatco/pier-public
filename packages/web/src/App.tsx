import { useCallback, useEffect, useState } from "react";

import type { LoginResponse, MeResponse } from "@pier/shared/protocol";
import { ALERT, PRIMARY_BUTTON } from "@pier/design/bits";

import { ApiError, createApi } from "./api/client.ts";
import { endSignIn, rememberSignIn, signIn } from "./api/signIn.ts";
import { emailLinkOf } from "./emailLink.ts";
import { deleteKept, openKept, type Kept } from "./kept/kept.ts";
import { loadPortraits } from "./pixel/portraitSheet.ts";
import { isTransientServerError } from "./pwa/connectivity.ts";
import { pageReleaseTracker } from "./release.ts";
import { serverClock } from "./serverClock.ts";
import {
  clearToken, loadSessionActor, loadSessionKey, loadToken, SESSION_KEY, type SessionActorHint,
} from "./session.ts";
import { KeptBoundary } from "./ui/KeptPart.tsx";
import { preloadPlace } from "./ui/LazyRoutes.tsx";
import { createLazyComponent, LazySlot } from "./ui/LazySlot.tsx";
import { OfflineDraftShell } from "./ui/OfflineDraftShell.tsx";
import { Workspace } from "./ui/Workspace.tsx";

// Who is signed in never sees it.
const LazyLogin = createLazyComponent(async () => (await import("./ui/Login.tsx")).Login);
const LazyEmailLinkPage = createLazyComponent(async () => (await import("./ui/EmailLinkPage.tsx")).EmailLinkPage);

export type SignOutReason = "asked" | "refused" | "changed";
export type LeavePage = (reason: SignOutReason, key: string, actorId: string) => void;

type BootState =
  /** `anew`: what this browser kept is not drawn, since the page has just broken on it. */
  | { readonly kind: "checking"; readonly cold?: boolean; readonly anew?: boolean }
  | { readonly kind: "leaving" }
  | { readonly kind: "failed"; readonly sessionKey: string | undefined }
  | { readonly kind: "signed_out"; readonly notice?: string | undefined }
  | { readonly kind: "offline_drafts"; readonly actor: SessionActorHint; readonly sessionKey: string }
  /** With `kept`, the page stands on what this browser kept, and asks for itself who is signed in. */
  | { readonly kind: "signed_in"; readonly me: MeResponse; readonly sessionKey: string; readonly kept?: Kept | undefined };

/** A different key always starts a fresh check. Only a cold start can fall back to this key's own offline drafts. */
async function checkSignIn(key: string | undefined, cold: boolean, asked: Promise<MeResponse>): Promise<BootState> {
  try {
    const me = await asked;
    if (key === undefined) return { kind: "signed_out" };
    if (!(await rememberSignIn(key, me))) return { kind: "checking" };
    return { kind: "signed_in", me, sessionKey: key };
  } catch (error) {
    if (loadSessionKey() !== key) return { kind: "checking" };
    const actor = loadSessionActor();
    const expired = actor?.expiresAt !== undefined && Date.parse(actor.expiresAt) <= serverClock.now();
    if (expired || (error instanceof ApiError && error.code === "UNAUTHENTICATED")) {
      if (key !== undefined) await endSignIn(key);
      return { kind: "signed_out" };
    }
    if (isTransientServerError(error)) {
      if (key === undefined) return { kind: "signed_out" };
      if (cold && actor !== undefined) return { kind: "offline_drafts", actor, sessionKey: key };
    }
    return { kind: "failed", sessionKey: key };
  }
}

export function App() {
  const [state, setState] = useState<BootState>({ kind: "checking", cold: true });
  // A link from an email opens its own page, whoever is signed in here.
  const [emailLink, setEmailLink] = useState(() => emailLinkOf(window.location.hash));
  useEffect(() => {
    // The address the link opened, not the current one: the workspace may have rewritten an unknown route already.
    const opened = (event: HashChangeEvent): void => setEmailLink((shown) => emailLinkOf(new URL(event.newURL).hash) ?? shown);
    window.addEventListener("hashchange", opened);
    return () => window.removeEventListener("hashchange", opened);
  }, []);

  const recheck = useCallback(() => setState({ kind: "checking" }), []);

  useEffect(() => {
    if (state.kind !== "checking") return;
    let cancelled = false;
    const run = async (): Promise<void> => {
      // Trade the API token saved by older versions for the cookie once.
      const stored = loadToken();
      if (stored !== undefined) {
        clearToken();
        await signIn({ token: stored }).catch(() => undefined);
      }
      if (cancelled) return;
      const key = loadSessionKey();
      const asked = createApi(undefined).me();
      // Fetched while the server is asked who this is, so that neither waits for the other.
      if (key === undefined) {
        LazyLogin.preload();
        void deleteKept();
      } else {
        loadPortraits();
        preloadPlace(window.location.hash);
        const kept = state.cold === true && state.anew !== true ? await openKept(key, asked) : undefined;
        if (cancelled) return;
        if (kept !== undefined && loadSessionKey() === key) return setState({ kind: "signed_in", me: kept.me, sessionKey: key, kept });
      }
      const resolved = await checkSignIn(key, state.cold === true, asked);
      if (cancelled) return;
      if (resolved.kind === "signed_out") {
        void createApi(undefined).version().then(info => pageReleaseTracker.observe(info), () => undefined);
      }
      setState(resolved);
    };
    void run();
    return () => { cancelled = true; };
  }, [state]);

  useEffect(() => {
    // Workspace can keep uploads and editors alive across a verified renewal by the same person.
    if (state.kind === "signed_in" || state.kind === "leaving") return;
    const changed = (): void => {
      if (state.kind === "checking" || loadSessionKey() !== (state.kind === "signed_out" ? undefined : state.sessionKey)) recheck();
    };
    const onStorage = (event: StorageEvent): void => {
      if (event.key === null || event.key === SESSION_KEY) changed();
    };
    window.addEventListener("storage", onStorage);
    if (state.kind !== "checking") changed();
    if (state.kind === "failed") window.addEventListener("online", recheck);
    return () => {
      window.removeEventListener("storage", onStorage);
      window.removeEventListener("online", recheck);
    };
  }, [recheck, state]);

  const signedIn = useCallback(
    ({ actor, session_key: sessionKey, session_expires_at, two_factor_recovery_codes_left }: LoginResponse) => {
      if (sessionKey !== loadSessionKey()) return recheck();
      loadPortraits();
      setState({
        kind: "signed_in",
        me: {
          actor,
          session_expires_at,
          ...(two_factor_recovery_codes_left === undefined ? {} : { two_factor_recovery_codes_left }),
        },
        sessionKey,
      });
    },
    [recheck],
  );

  const leave = useCallback<LeavePage>((reason, key, actorId) => {
    if (reason === "changed") return recheck();
    setState({ kind: "leaving" });
    void endSignIn(key, reason === "asked" ? actorId : undefined).then(() => {
      if (loadSessionKey() !== undefined) return recheck();
      setState({
        kind: "signed_out",
        notice: reason === "refused" ? "You were signed out. Sign in again to continue." : undefined,
      });
    });
  }, [recheck]);

  const showDrafts = useCallback((sessionKey: string) => {
    const actor = loadSessionActor();
    if (actor === undefined || loadSessionKey() !== sessionKey) return recheck();
    setState({ kind: "offline_drafts", actor, sessionKey });
  }, [recheck]);
  const startAnew = useCallback(() => {
    void deleteKept();
    setState({ kind: "checking", cold: true, anew: true });
  }, []);

  if (emailLink !== undefined) {
    return (
      <LazySlot resetKey={`email-link:${emailLink.token}`} label="this page">
        <LazyEmailLinkPage key={emailLink.token} link={emailLink} />
      </LazySlot>
    );
  }

  if (state.kind === "checking" || state.kind === "leaving") {
    return <div className="flex h-full items-center justify-center p-8 text-center text-sm text-ink-500">Loading…</div>;
  }

  if (state.kind === "failed") {
    return (
      <div className="flex h-full flex-col items-center justify-center gap-3 p-4 text-center">
        <p role="alert" className={ALERT}>Could not check your sign-in. Please try again.</p>
        <button type="button" className={PRIMARY_BUTTON} onClick={recheck}>Try again</button>
      </div>
    );
  }

  if (state.kind === "signed_out") {
    return (
      <LazySlot resetKey="login" label="the sign-in form">
        <LazyLogin notice={state.notice} onSignedIn={signedIn} />
      </LazySlot>
    );
  }

  if (state.kind === "offline_drafts") {
    return (
      <OfflineDraftShell
        actor={state.actor}
        sessionKey={state.sessionKey}
        onReconnect={signedIn}
        onLeave={leave}
      />
    );
  }

  return (
    <KeptBoundary key={state.sessionKey} kept={state.kept} onBroken={startAnew}>
      <Workspace initialMe={state.me} sessionKey={state.sessionKey} kept={state.kept} onLeave={leave} onShowDrafts={showDrafts} />
    </KeptBoundary>
  );
}
