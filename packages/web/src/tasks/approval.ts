import type { TaskDto } from "@pier/shared/protocol";

/** Only an ordinary approval of this specific event can skip the note editor. */
export function approvesImmediately(
  task: Pick<TaskDto, "waiting_on" | "waiting_event_id" | "waiting_action" | "waiting_options">,
  note: string,
): boolean {
  return task.waiting_on === "approval" && Boolean(task.waiting_event_id) &&
    task.waiting_action === null && !task.waiting_options?.length && note === "";
}

type Press = Pick<MouseEvent, "detail" | "clientX" | "clientY" | "timeStamp">;

/** Two presses closer than this may both be meant for what was there at the first. */
const TOO_SOON_MS = 500;

/** Whether what came under the pointer at `at` is so new that a press now may be meant for what was there before. */
export const cameJustNow = (at: number | undefined, now: number): boolean => at !== undefined && now - at < TOO_SOON_MS;

/**
 * Keep this on the surface that survives a request change. Two taps can both have detail 1 on a touch
 * screen, as can two clicks on different DOM buttons when the next request replaces the first one.
 * Keyboard activation has detail 0 and no pointer location.
 */
export function createRequestClickGuard() {
  let last: { key: string; x: number; y: number; at: number } | undefined;
  return (key: string, { detail, clientX, clientY, timeStamp }: Press, sends: boolean): boolean => {
    if (detail === 0) return true;
    const near = sends && last && timeStamp - last.at < TOO_SOON_MS && Math.hypot(clientX - last.x, clientY - last.y) <= 24;
    if (last?.key !== key && (detail > 1 || near)) {
      if (last) last.at = timeStamp;
      return false;
    }
    last = { key, x: clientX, y: clientY, at: timeStamp };
    return true;
  };
}

/**
 * When each card in a list last changed its place. A request that is answered slowly, or ended elsewhere, takes its card
 * away long after the press, and the next one moves up under the finger: for a moment nothing there may be sent. A card
 * that stays where it is can always be answered, whatever comes in under it.
 */
export function createMovedCards<Card extends WeakKey>() {
  const places = new WeakMap<Card, number>();
  const movedAt = new WeakMap<Card, number>();
  const move = (card: Card, now: number): void => void movedAt.set(card, now);
  return {
    move,
    /** The card is at `top` now, which moves it if it was seen elsewhere. */
    see(card: Card, top: number, now: number): void {
      const before = places.get(card);
      if (before !== undefined && Math.abs(before - top) <= 1) return;
      places.set(card, top);
      if (before !== undefined) move(card, now);
    },
    justMoved: (card: Card, now: number): boolean => cameJustNow(movedAt.get(card), now),
  };
}
