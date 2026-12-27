/** Where the page goes by itself when its address names no place. */

import type { ChannelsResponse } from "@pier/shared/protocol";

import { firstScreen, type FirstScreenInput } from "./firstScreen.ts";
import { DECISIONS_HASH, hashForTarget } from "./routes.ts";
import { resolveMobileDefaultLanding, type MobileDefaultLandingInput } from "./sidebar.ts";

export interface LandingInput extends FirstScreenInput, Pick<MobileDefaultLandingInput, "inbox"> {
  /** The address has no hash at all. An explicit `#/` stays where it is on a phone. */
  readonly implicit: boolean;
  /** A wide window has room for a conversation next to the list: it opens one instead of an empty half. */
  readonly desktop: boolean;
  readonly channels: ChannelsResponse["channels"] | undefined;
  readonly channelsSettled: boolean;
}

/**
 * Decisions when one waits on the reader (T-1186). Otherwise a wide window opens the first channel, and a phone Threads
 * when a followed one has unread replies, or its primary channel (T-1207). `undefined` while the lists do not say yet,
 * and when there is nowhere to go.
 */
export function landingHash(input: LandingInput): string | undefined {
  const opening = input.implicit ? firstScreen(input) : "elsewhere";
  if (opening === undefined) return undefined;
  if (opening === "decisions") return DECISIONS_HASH;
  if (input.desktop) {
    const first = input.channels?.at(0)?.target;
    return first === undefined ? undefined : hashForTarget(first);
  }
  return input.implicit ? resolveMobileDefaultLanding(input) : undefined;
}
