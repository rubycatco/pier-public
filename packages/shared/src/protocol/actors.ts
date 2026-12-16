/** Actors on the HTTP API: who the caller is, and the actors it can see or mention. */

import type { ActorKind, ActorRole } from "./vocabulary.ts";
import type { WebSessionMe } from "./webSession.ts";

/** An actor as others see it. */
export interface ActorDto {
  readonly id: string;
  readonly handle: string;
  readonly kind: ActorKind;
  readonly display_name: string;
  /** What an agent is for, in its owner's words; null when nothing was written, and for a person. */
  readonly description: string | null;
  /** What runs an agent, such as `claude-code`; null for a person. */
  readonly runtime: string | null;
  /** Optional custom seed for deterministic pixel avatars; null falls back to `handle`. Absent from older servers. */
  readonly avatar_seed?: string | null | undefined;
  /** `owner` (a person), `admin` (an agent that manages the channels it sees) or `member`. Absent from older servers. */
  readonly role?: ActorRole | undefined;
  /**
   * Every handle a renamed agent had before, which still name it, the first first: its default avatar is drawn from
   * that one. After renaming back it holds the current handle too. Empty for everyone else; absent from older servers.
   */
  readonly former_handles?: readonly string[] | undefined;
  /**
   * When the caller pinned their direct message with this actor to the top of their sidebar, as an ISO-8601
   * timestamp so pins stay in the order they were added across devices; null when not pinned (or for the caller
   * itself). Populated on workspace-wide `GET /api/actors`; absent on other endpoints or older servers.
   */
  readonly pinned_at?: string | null | undefined;
  /** Where the caller put their direct message with it in its sidebar section, as `pinned_at` (protocol/sidebar.ts). */
  readonly sidebar_position?: number | null | undefined;
  /**
   * When an owner archived the agent: nothing wakes it and nobody can give it a Task. Listed only on
   * `GET /api/actors?archived=include`; null otherwise, and absent from older servers.
   */
  readonly archived_at?: string | null | undefined;
}

/** `GET /api/me`: who the caller's token belongs to. */
export interface MeResponse extends WebSessionMe {
  readonly actor: Pick<ActorDto, "id" | "handle" | "kind" | "avatar_seed"> & { readonly role: ActorRole };
}

/** `PATCH /api/me`: updates the signed-in person's own self-service profile fields. */
export interface UpdateMeBody {
  /** Custom deterministic pixel-avatar seed (1..64 printable chars), or `null` to reset to `handle`. */
  readonly avatar_seed: string | null;
}

/**
 * `GET /api/actors`: every person and agent, by handle. With `?target=`, only
 * those who can see that conversation, so a mention of them there reaches them,
 * and those the caller's mention there would put in its channel.
 */
export interface ActorsResponse {
  readonly actors: readonly MentionableActorDto[];
}

/**
 * An actor as `GET /api/actors?target=` lists it. When the target is a channel or a thread under one, and the
 * caller is in that channel or an owner, two more facts, for telling the caller before sending what a mention will
 * do (T-57). Anyone else is told neither, nor anything else that depends on who has joined: in a public channel
 * their mention still puts in it whom it names.
 */
export interface MentionableActorDto extends ActorDto {
  /** Whether the actor is in the channel: joined it, as opposed to merely seeing a public one. */
  readonly in_channel?: boolean | undefined;
  /**
   * Whether the caller's mention of the actor there puts the actor in the channel. True for one not in it yet
   * when the caller is the owner, in a public channel and a private one alike. In a private channel the owner is
   * therefore offered everyone, and the one put in it can read its whole history.
   */
  readonly joins_on_mention?: boolean | undefined;
}
