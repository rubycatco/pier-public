import { useEffect, useMemo, useState } from "react";

import type { ChannelsResponse, InboxResponse, TaskDto } from "@pier/shared/protocol";

import { answered } from "../kept/kept.ts";
import { landingHash } from "../landing.ts";
import { DECISIONS_HASH, isImplicitRootHash, landAt, placeFromHash, type Place } from "../routes.ts";
import { INITIAL_BOARD_VIEW, type BoardViewStore } from "../tasks/taskFormDrafts.ts";

interface ListState<T> {
  readonly data: T | undefined;
  readonly isPending: boolean;
  readonly isPlaceholderData: boolean;
}

/** What the reader does that says they are using the page that is there. */
const ACTS = ["pointerdown", "touchstart", "wheel", "keydown"] as const;

export interface LandingLists {
  readonly inbox: ListState<InboxResponse>;
  readonly waiting: ListState<{ readonly tasks: readonly TaskDto[] }>;
  readonly channels: ListState<ChannelsResponse>;
  waitingOnMe(tasks: readonly TaskDto[] | undefined): readonly TaskDto[] | undefined;
}

/**
 * Opened at no place, the page goes to one by itself once the server's lists say where (`landingHash`). Until then a
 * page that has kept lists draws the place they point to, with the address and the Board's filters left alone (T-2117).
 * The reader using that page settles it: it is theirs then, and the lists that come later move nothing.
 */
export function useLanding({ rawHash, place, desktop, boardView, lists }: {
  readonly rawHash: string;
  readonly place: Place | undefined;
  readonly desktop: boolean;
  readonly boardView: BoardViewStore;
  readonly lists: LandingLists;
}): { readonly place: Place | undefined; readonly hash: string; readonly resolving: boolean } {
  const { inbox, waiting, channels, waitingOnMe } = lists;
  const nowhere = place === undefined;
  const implicit = nowhere && isImplicitRootHash(rawHash);
  const landing = (read: <T>(list: ListState<T>) => T | undefined, settled: (list: ListState<unknown>) => boolean): string | undefined =>
    landingHash({
      implicit,
      desktop,
      inbox: read(inbox),
      requests: read(inbox)?.requests,
      inboxSettled: settled(inbox),
      waitingOnMe: waitingOnMe(read(waiting)?.tasks),
      waitingSettled: settled(waiting),
      channels: read(channels)?.channels,
      channelsSettled: settled(channels),
    });
  const hash = nowhere ? landing(answered, (list) => !list.isPending && !list.isPlaceholderData) : undefined;

  // What the kept lists said when the page was opened. They are not asked again: it would move with each answer.
  const [guess, setGuess] = useState(() => {
    if (!nowhere || (!implicit && !desktop)) return undefined;
    const kept = landing((list) => list.data, (list) => !list.isPending);
    return kept !== undefined && kept !== hash ? kept : undefined;
  });
  const guessing = nowhere && guess !== undefined && (implicit || desktop);
  const drawn = useMemo(() => (guess === undefined ? undefined : placeFromHash(guess)), [guess]);

  useEffect(() => {
    if (hash === undefined || location.hash !== rawHash) return;
    // Not when they went elsewhere meanwhile: this and `landAt` leave the address and the Board's filters alone.
    if (hash === DECISIONS_HASH) boardView.update(INITIAL_BOARD_VIEW);
    landAt(hash, rawHash);
    setGuess(undefined);
  }, [boardView, hash, rawHash]);

  useEffect(() => {
    if (!guessing) return;
    const settle = (): void => landAt(guess, rawHash);
    for (const type of ACTS) window.addEventListener(type, settle, { capture: true, passive: true });
    return () => {
      for (const type of ACTS) window.removeEventListener(type, settle, { capture: true });
    };
  }, [guessing, guess, rawHash]);

  return {
    place: guessing ? drawn : place,
    hash: guessing ? guess : rawHash,
    resolving: !guessing && implicit && !desktop && (hash === undefined || hash === DECISIONS_HASH),
  };
}
