/**
 * The page's half of its sign-in, kept in this origin's storage: the cookie,
 * which the browser also sends to other ports of this host, holds the other.
 *
 * Alongside `pier.sessionKey` we keep a non-secret `SessionActorHint` bound to
 * that exact session key so an offline cold start can locate the signed-in
 * person's local unsent drafts without mounting the live workspace or assuming
 * server access before `/api/me` verifies the session again.
 *
 * Earlier versions of the page kept the API token in this browser; a token
 * still found here is traded for a sign-in once and removed (see `App.tsx`).
 */

import type { ActorKind, ActorRole, MeResponse } from "@pier/shared/protocol";

export const TOKEN_KEY = "pier.token";
export const SESSION_KEY = "pier.sessionKey";
export const SESSION_ACTOR_KEY = "pier.sessionActor";

export type TokenStorage = Pick<Storage, "getItem" | "setItem" | "removeItem">;

export interface SessionActorHint {
  readonly id: string;
  readonly handle: string;
  readonly kind: ActorKind;
  readonly role: ActorRole;
  readonly avatar_seed?: string | null | undefined;
}

interface StoredSessionActor {
  readonly sessionKey: string;
  readonly actor: SessionActorHint;
}

const safeGet = (storage: TokenStorage, key: string): string | undefined => {
  try {
    return storage.getItem(key) ?? undefined;
  } catch {
    return undefined;
  }
};

const safeSet = (storage: TokenStorage, key: string, value: string): void => {
  try {
    storage.setItem(key, value);
  } catch {
    // Storage unavailable or full.
  }
};

const safeRemove = (storage: TokenStorage, key: string): void => {
  try {
    storage.removeItem(key);
  } catch {
    // Storage unavailable.
  }
};

const isActorKind = (value: unknown): value is ActorKind => value === "human" || value === "agent";
const isActorRole = (value: unknown): value is ActorRole => value === "owner" || value === "admin" || value === "member";

function parseStoredSessionActor(raw: string | undefined): StoredSessionActor | undefined {
  if (raw === undefined) return undefined;
  try {
    const parsed = JSON.parse(raw) as Partial<StoredSessionActor>;
    if (typeof parsed !== "object" || parsed === null || typeof parsed.sessionKey !== "string" || parsed.sessionKey === "") {
      return undefined;
    }
    const actor = parsed.actor as Partial<SessionActorHint> | undefined;
    if (
      typeof actor !== "object" ||
      actor === null ||
      typeof actor.id !== "string" ||
      actor.id === "" ||
      typeof actor.handle !== "string" ||
      actor.handle === "" ||
      !isActorKind(actor.kind) ||
      !isActorRole(actor.role)
    ) {
      return undefined;
    }
    return {
      sessionKey: parsed.sessionKey,
      actor: {
        id: actor.id,
        handle: actor.handle,
        kind: actor.kind,
        role: actor.role,
        ...(actor.avatar_seed === null || typeof actor.avatar_seed === "string"
          ? { avatar_seed: actor.avatar_seed }
          : {}),
      },
    };
  } catch {
    return undefined;
  }
}

export const loadToken = (storage: TokenStorage = localStorage): string | undefined => safeGet(storage, TOKEN_KEY);

export const clearToken = (storage: TokenStorage = localStorage): void => safeRemove(storage, TOKEN_KEY);

export const loadSessionKey = (storage: TokenStorage = localStorage): string | undefined => safeGet(storage, SESSION_KEY);

export function saveSessionKey(key: string, storage: TokenStorage = localStorage): void {
  const existing = parseStoredSessionActor(safeGet(storage, SESSION_ACTOR_KEY));
  if (existing !== undefined && existing.sessionKey !== key) {
    safeRemove(storage, SESSION_ACTOR_KEY);
  }
  safeSet(storage, SESSION_KEY, key);
}

export function clearSessionKey(storage: TokenStorage = localStorage): void {
  safeRemove(storage, SESSION_KEY);
  safeRemove(storage, SESSION_ACTOR_KEY);
}

/**
 * Records the minimal identity fields of a verified `/api/me` or `/auth/login`
 * response, strictly bound to the active `pier.sessionKey`.
 */
export function saveSessionActor(actor: MeResponse["actor"], storage: TokenStorage = localStorage): void {
  const sessionKey = loadSessionKey(storage);
  if (sessionKey === undefined || sessionKey === "") {
    safeRemove(storage, SESSION_ACTOR_KEY);
    return;
  }
  const payload: StoredSessionActor = {
    sessionKey,
    actor: {
      id: actor.id,
      handle: actor.handle,
      kind: actor.kind,
      role: actor.role,
      ...(actor.avatar_seed !== undefined ? { avatar_seed: actor.avatar_seed } : {}),
    },
  };
  safeSet(storage, SESSION_ACTOR_KEY, JSON.stringify(payload));
}

/**
 * Returns the cached actor hint only when `pier.sessionKey` is still present
 * and matches the session key under which the hint was stored.
 */
export function loadSessionActor(storage: TokenStorage = localStorage): SessionActorHint | undefined {
  const sessionKey = loadSessionKey(storage);
  if (sessionKey === undefined || sessionKey === "") return undefined;
  const stored = parseStoredSessionActor(safeGet(storage, SESSION_ACTOR_KEY));
  if (stored === undefined || stored.sessionKey !== sessionKey) return undefined;
  return stored.actor;
}
