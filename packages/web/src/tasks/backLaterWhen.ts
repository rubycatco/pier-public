/**
 * How a Task under Back later (D-166 ②) says when it comes back. Apart from `backLater.ts` so the words for a wake's
 * rule load with the Board's fold, not with the first screen.
 */

import { parseEvery, type WakeDto } from "@pier/shared/protocol";

import { ruleWords } from "../runs/repeatingWakes.ts";
import { returnLabel } from "./liveLabels.ts";

/**
 * When a folded Task comes back, in a few words: `Every day at 09:00` for a wake at a time of day, `Back Dec 21 09:00 ·
 * every 7 days` for one every so long, `Back Dec 26 09:00` for a one-off return. `wake` is the card's first wake.
 */
export function backLaterWhen(wake: WakeDto, now: number, timeZone: string): string {
  const back = returnLabel(wake, now, timeZone);
  const every = wake.every ?? null;
  if (every === null) return back;
  const parsed = parseEvery(every);
  const words = ruleWords(every, wake.due_at, timeZone).text;
  if ("rule" in parsed && parsed.rule.kind !== "interval") return words;
  return `${back} · ${words.charAt(0).toLowerCase()}${words.slice(1)}`;
}
