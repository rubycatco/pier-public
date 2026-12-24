/** A day is 24 hours, even across a change of clocks. Timed Later choices stop at 365 days. */
const UNIT_SECONDS = { h: 3_600, d: 86_400, w: 604_800 };
export type LaterUnit = keyof typeof UNIT_SECONDS;
export type LaterChoice = `${number}${LaterUnit}` | "someday";

export const laterLimit = (unit: LaterUnit) => Math.floor(365 * UNIT_SECONDS.d / UNIT_SECONDS[unit]);

/** Validate the wire format before converting it to seconds. */
export function laterSeconds(value: string): number | undefined {
  const match = /^([1-9]\d{0,3})([hdw])$/.exec(value);
  if (!match) return undefined;
  const amount = Number(match[1]);
  const unit = match[2] as LaterUnit;
  return amount <= laterLimit(unit) ? amount * UNIT_SECONDS[unit] : undefined;
}

/**
 * A decision put off without a reminder. Reserve one ISO value far outside the allowed range so older clients
 * still exclude it from counts and sounds, and older servers can still read every timestamp as a Date.
 */
export const SOMEDAY = "9999-01-01T00:00:00.000Z";

/**
 * `PUT /api/inbox/later/:conversationId`: put off what waits on the caller there, as they saw it. `waiting_event_id`
 * is the question of the Task they saw (`TaskDto.waiting_event_id`), `seq` the newest message that needed them they
 * saw (`InboxEntry.needs_me_message.seq`). Anything newer refuses the request, so a card on screen never hides what
 * came after it.
 */
export interface SetLaterBody {
  readonly for: LaterChoice;
  readonly waiting_event_id?: string | null | undefined;
  readonly seq?: number | null | undefined;
}

/** What `PUT` and `DELETE /api/inbox/later/:conversationId` answer: a due time, SOMEDAY or null once back. */
export interface LaterResponse {
  readonly conversation_id: string;
  readonly later_until: string | null;
}
