/** Who the visitor is on this page: a portrait picked in the first card, shown wherever a sample has a person. */
import { useSyncExternalStore } from "react";

import type { HUMAN_PORTRAITS } from "@pier/shared/protocol";

export type Face = (typeof HUMAN_PORTRAITS)[number];
let you: Face = "pier:blue-cap";
const listeners = new Set<() => void>();
export function setYou(next: Face): void {
  you = next;
  for (const each of listeners) each();
}
export const useYou = (): Face => useSyncExternalStore((notify) => { listeners.add(notify); return () => listeners.delete(notify); }, () => you);
