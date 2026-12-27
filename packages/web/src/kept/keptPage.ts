/** A page that stands on what this browser kept (`kept.ts`). Loaded with `device.ts`, for the reason `parts.ts` gives. */

import { hashKey } from "@tanstack/react-query";

import type { MeResponse } from "@pier/shared/protocol";

import type { Place } from "../routes.ts";
import { createOpening, type Opening } from "./opening.ts";

export interface Kept {
  /** Who this browser says is signed in, until the server confirms it. */
  readonly me: MeResponse;
  /** What the server says to that, asked as the page began to open. */
  readonly asked: Promise<MeResponse>;
  readonly opening: Opening;
  /** What was kept for the query of this hash, to draw in place of the answer still to come. */
  draw(queryHash: string): unknown;
  /** The server's answer came: the kept one has served. */
  answered(queryHash: string): void;
  /** Whether something on the page may still come from here, and so may be why the page broke. */
  readonly drawing: boolean;
  /** Whether there is something to show at `place`; none is the list of conversations. */
  fills(place: Place | undefined): boolean;
}

export function createKept(me: MeResponse, asked: Promise<MeResponse>, lists: Map<string, unknown>): Kept {
  const drawn = new Set<string>();
  const has = (...key: readonly string[]): boolean => lists.has(hashKey(key));
  return {
    me,
    asked,
    opening: createOpening(),
    draw(queryHash) {
      const list = lists.get(queryHash);
      if (list !== undefined) drawn.add(queryHash);
      return list;
    },
    answered(queryHash) {
      lists.delete(queryHash);
      drawn.delete(queryHash);
    },
    get drawing() {
      return drawn.size > 0;
    },
    fills(place) {
      switch (place?.kind) {
        case undefined:
          return has("channels") && has("inbox");
        case "activity":
          if (place.taskRef !== undefined || place.allThreads === true) return false;
          return place.threads === true ? has("inbox", "threads") : has("inbox", "activity");
        case "board":
          return place.taskRef === undefined && place.outcome === undefined && has("tasks", "open") && has("tasks", "closed");
        case "conversation":
          return place.details !== true && has("timeline", place.target);
        default:
          return false;
      }
    },
  };
}
