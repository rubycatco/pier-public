import type { MeResponse } from "@pier/shared/protocol";

import type { Api } from "../api/client.ts";
import { clearPersistedDocCommentDrafts } from "../docs/docCommentDrafts.ts";
import { clearPersistedDocEditDrafts } from "../docs/docEditDrafts.ts";
import { clearPersistedDrafts } from "../messages/drafts.ts";
import { saveKeptChat } from "../messages/keptChat.ts";
import { isTransientServerError } from "../pwa/connectivity.ts";
import { loadSessionActor, loadSessionKey, saveSessionActor, SESSION_ACTOR_KEY, SESSION_KEY } from "../session.ts";
import { clearPersistedTaskFormDrafts } from "../tasks/taskFormDrafts.ts";

/** A signed-in page, as another tab's change to this device's sign-in affects it. */
export interface SignedInPage {
  readonly actor: MeResponse["actor"];
  /** The sign-in key the page runs under. */
  readonly key: string | undefined;
  readonly api: Pick<Api, "me">;
  /** Stops checking the connection. */
  stop(): void;
  refused(): void;
  /** The same person signed in again: the page stays under the new key. */
  signedInAgain(): void;
  /** Lets go of the page's stores, keeping what they saved. */
  detach(): void;
  /** Starts the page again for `actor` under the new key. */
  remount(actor: MeResponse["actor"]): void;
}

const clearSaved = (actorId: string): void => {
  clearPersistedDrafts(actorId);
  clearPersistedTaskFormDrafts(actorId);
  clearPersistedDocEditDrafts(actorId);
  clearPersistedDocCommentDrafts(actorId);
};

/**
 * Follows another tab signing out or in on this device; returns whether `event` was about the sign-in. Signed out:
 * the page is refused. Signed in again as the same person: it stays. Otherwise `/api/me` tells who is signed in.
 */
export function followSignInElsewhere(event: StorageEvent, page: SignedInPage): boolean {
  if (event.key !== null && event.key !== SESSION_KEY && event.key !== SESSION_ACTOR_KEY) return false;
  const current = loadSessionKey();
  if (current === undefined) {
    page.stop();
    page.refused();
    return true;
  }
  if (page.key === undefined || current === page.key) return true;
  if (loadSessionActor()?.id === page.actor.id) {
    page.signedInAgain();
    return true;
  }
  // Before the new sign-in's hint is saved: wait for it, or for the key itself.
  if (event.key === SESSION_ACTOR_KEY) return true;
  // Detach the old session's stores without deleting persisted drafts until `/api/me` reveals whether the actor changed.
  page.detach();
  page.stop();
  void page.api
    .me()
    .then(({ actor }) => {
      if (actor.id !== page.actor.id) {
        saveKeptChat(page.actor.id);
        clearSaved(page.actor.id);
      }
      saveSessionActor(actor);
      page.remount(actor);
    })
    .catch((error: unknown) => {
      if (isTransientServerError(error)) {
        // Remount under the new session key even while offline so fresh stores bind to it and verify on reconnect.
        page.remount(page.actor);
        return;
      }
      clearSaved(page.actor.id);
      page.refused();
    });
  return true;
}
